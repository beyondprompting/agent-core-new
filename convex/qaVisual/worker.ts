"use node";

import { APICallError, generateText, NoObjectGeneratedError, Output } from "ai";
import { v, type Infer } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import { internalAction, type ActionCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { qaGemini, qaModel } from "./qaModels";
import { attempt, finding, provider } from "./validators";
import {
  reviewControlOutputSchema,
  completeCommentLocations,
  hasValidCommentRegion,
  imageBoxToRegion,
} from "./commentLocations";
import {
  ANALYSIS_POLICY_VERSION,
  structuredRequirements,
  sourceLabel,
} from "./model/contracts";
import {
  canEvaluate,
  matchesExpectedFormat,
  resolveSpellingControl,
  resolveVisualControl,
} from "./model/controls";
import {
  changeRequestsPrompt,
  instructionsPrompt,
  SPELLING_RULE_ID,
  spellingControl,
  spellingPrompt,
  visualReviewPrompt,
} from "./model/prompt";
import { requestCommentLocations } from "./commentLocalization";

const responseSchema = z.object({
  controls: z.array(
    reviewControlOutputSchema.extend({
      visibleText: z.string().nullable(),
      evidenceStatus: z.enum(["readable", "absent", "unreadable", "ambiguous"]),
      missingElements: z.array(z.string()),
      waivedByInstructions: z.boolean(),
    }),
  ),
});

export type AnalysisResult =
  | {
      kind: "success";
      findings: Infer<typeof finding>[];
      attempt: Infer<typeof attempt>;
    }
  | { kind: "input"; message: string }
  | {
      kind: "provider";
      retryable: boolean;
      attempt: Infer<typeof attempt>;
      retryAfterMs?: number;
    };
type Result = AnalysisResult;

export const analyze = internalAction({
  args: { reviewId: v.id("qaVisualReviews"), provider },
  handler: (ctx, { reviewId, provider }): Promise<Result> =>
    analyzeReview(ctx, reviewId, provider),
});

/** One analysis attempt of a review with a prepared image. Expected errors are returned, never thrown. */
export async function analyzeReview(
  ctx: ActionCtx,
  reviewId: Id<"qaVisualReviews">,
  provider: "gemini" | "openai",
): Promise<Result> {
    const work = await ctx.runQuery(internal.qaVisual.runs.getWork, {
      reviewId,
    });
    if (!work)
      return {
        kind: "input",
        message: "La pieza no tiene una imagen preparada.",
      };
    const blob = await ctx.storage.get(work.asset.storageId);
    if (!blob)
      return {
        kind: "input",
        message: "La imagen preparada ya no está disponible.",
      };

    const { input, snapshot } = work.asset;
    if (input.policyVersion !== ANALYSIS_POLICY_VERSION)
      return {
        kind: "input",
        message:
          "Actualizá desde Drive para aplicar los criterios nuevos antes de analizar.",
      };
    const requirements = structuredRequirements(input);
    const changeRequests = work.changeRequests ?? [];
    const instructions = work.instructions?.trim() ?? "";
    const results: Infer<typeof finding>[] = [];
    const visual = [];
    for (const rule of work.rules) {
      const requirement = requirements.find((item) => item.ruleId === rule.id);
      if (!requirement) continue;
      const base = {
        ruleId: rule.id,
        severity: rule.severity,
        expected: requirement.expected ?? "Sin referencia verificable",
        source: sourceLabel(requirement.sources),
        sources: requirement.sources,
        basis: requirement.basis,
        ...(requirement.expectedAlternatives
          ? { expectedAlternatives: requirement.expectedAlternatives }
          : {}),
      };
      if (requirement.status === "notRequested" || !canEvaluate(requirement)) {
        results.push({
          ...base,
          method: "deterministic",
          outcome:
            requirement.status === "notRequested"
              ? "notApplicable"
              : "unverifiable",
          observed:
            requirement.status === "notRequested"
              ? "El pedido vinculado no exige este control."
              : "No hay una referencia suficiente para evaluar este control.",
          ...(requirement.issueIds[0]
            ? { causeIssueId: requirement.issueIds[0] }
            : {}),
        });
      } else if (rule.id === "dimensions" || rule.id === "format") {
        const observed =
          rule.id === "dimensions"
            ? `${snapshot.width} × ${snapshot.height}`
            : snapshot.format.toUpperCase();
        const matches =
          rule.id === "dimensions"
            ? requirement.expected === observed
            : matchesExpectedFormat(requirement.expected!, observed);
        results.push({
          ...base,
          method: "deterministic",
          observed,
          outcome: matches ? "pass" : "fail",
        });
      } else visual.push({ ...rule, ...base, requirement });
    }
    // Every piece is checked for spelling, whatever the order asks.
    const { ruleId: _spelling, ...spelling } = spellingControl;
    visual.push({
      ...spelling,
      ruleId: SPELLING_RULE_ID,
      sources: [],
      basis: undefined,
      expectedAlternatives: undefined,
      requirement: undefined,
    });

    const config = qaModel(provider);
    const started = Date.now();
    try {
      if (!visual.length) {
        return {
          kind: "success",
          findings: results,
          attempt: {
            provider,
            model: config.modelId,
            code: "technical_controls_only",
            elapsedMs: 0,
          },
        };
      }
      const image = new Uint8Array(await blob.arrayBuffer());
      const abortSignal = AbortSignal.timeout(75_000);
      const result = await generateText({
        model: config.model,
        output: Output.object({ schema: responseSchema }),
        ...(provider === "gemini" ? { temperature: 0.2 } : {}),
        maxRetries: 0,
        providerOptions:
          provider === "openai"
            ? { openai: { store: false } }
            : qaGemini.providerOptions,
        abortSignal,
        system: [
          visualReviewPrompt,
          spellingPrompt,
          ...(changeRequests.length ? [changeRequestsPrompt] : []),
          ...(instructions ? [instructionsPrompt(instructions)] : []),
        ].join("\n\n"),
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  visual.map(({ requirement: _, ...control }) => control),
                ),
              },
              ...(changeRequests.length
                ? [{ type: "text" as const, text: JSON.stringify({ changeRequests }) }]
                : []),
              {
                type: "image",
                image,
                mediaType: "image/jpeg",
              },
            ],
          },
        ],
      });
      const options = {
        changeRequests: changeRequests.length > 0,
        instructions: Boolean(instructions),
      };
      const reviewed = result.output.controls.map(({ box_2d, ...control }) => {
        if (control.ruleId === SPELLING_RULE_ID)
          return {
            ...control,
            ...resolveSpellingControl(control, options),
            region: imageBoxToRegion(box_2d),
          };
        const requirement = requirements.find(
          (r) => r.ruleId === control.ruleId,
        );
        if (!requirement) throw new Error("invalid_controls");
        return {
          ...control,
          ...resolveVisualControl(requirement, control, options),
          region: imageBoxToRegion(box_2d),
        };
      });
      const ruleIds = new Set(reviewed.map((control) => control.ruleId));
      if (
        ruleIds.size !== visual.length ||
        reviewed.length !== visual.length ||
        visual.some((rule) => !ruleIds.has(rule.id))
      )
        throw new Error("invalid_controls");
      const usage = {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      };
      const controls = await completeCommentLocations(
        reviewed,
        async (targets) => {
          const located = await requestCommentLocations(
            image,
            targets,
            provider,
            abortSignal,
          );
          for (const key of ["inputTokens", "outputTokens"] as const) {
            if (located.usage[key] !== undefined)
              usage[key] = (usage[key] ?? 0) + located.usage[key]!;
          }
          return located.locations;
        },
      );
      const byId = new Map(
        controls.map((control) => [control.ruleId, control]),
      );
      for (const rule of visual) {
        const control = byId.get(rule.id)!;
        const assessment = reviewed.find((item) => item.ruleId === rule.id)!;
        const box = control.region;
        const validBox = hasValidCommentRegion(control);
        results.push({
          ruleId: rule.id,
          source: rule.source,
          sources: rule.sources,
          ...(rule.basis ? { basis: rule.basis } : {}),
          method: assessment.method,
          modelRead: true,
          evidenceStatus: assessment.evidenceStatus,
          missingElements: assessment.missingElements,
          ...(rule.expectedAlternatives
            ? { expectedAlternatives: rule.expectedAlternatives }
            : {}),
          ...(assessment.visibleText
            ? {
                observedValue: assessment.visibleText,
              }
            : {}),
          severity: rule.severity,
          expected: rule.expected,
          outcome: control.outcome,
          observed: control.observed.slice(0, 1200),
          ...(validBox
            ? { region: box!, visibleAnchor: control.visibleAnchor!.trim() }
            : {}),
          ...(control.locationStatus
            ? { locationStatus: control.locationStatus }
            : {}),
        });
      }
      return {
        kind: "success",
        findings: results,
        attempt: {
          provider,
          model: config.modelId,
          elapsedMs: Date.now() - started,
          code: "ok",
          ...(usage.inputTokens === undefined
            ? {}
            : { inputTokens: usage.inputTokens }),
          ...(usage.outputTokens === undefined
            ? {}
            : { outputTokens: usage.outputTokens }),
        },
      };
    } catch (error) {
      console.error("QA Visual: error al analizar pieza", {
        provider,
        model: config.modelId,
        piece: input.name,
        error,
      });
      const apiError = APICallError.isInstance(error);
      const invalid =
        NoObjectGeneratedError.isInstance(error) ||
        (error instanceof Error &&
          (error.message === "invalid_controls" ||
            error.message.startsWith("invalid_locations")));
      const timeout =
        error instanceof Error &&
        ["TimeoutError", "AbortError"].includes(error.name);
      const retryAfter = apiError
        ? Number(error.responseHeaders?.["retry-after"])
        : NaN;
      return {
        kind: "provider",
        retryable: timeout || invalid || (apiError && error.isRetryable),
        ...(Number.isFinite(retryAfter) && retryAfter > 0
          ? { retryAfterMs: Math.min(retryAfter * 1000, 120_000) }
          : {}),
        attempt: {
          provider,
          model: config.modelId,
          elapsedMs: Date.now() - started,
          code: invalid
            ? "invalid_output"
            : timeout
              ? "timeout"
              : apiError
                ? `http_${error.statusCode ?? "unknown"}`
                : "provider_error",
        },
      };
    }
}
