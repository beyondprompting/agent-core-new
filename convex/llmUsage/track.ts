import type { LanguageModel, LanguageModelUsage, ProviderMetadata } from "ai";
import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { providerFromModel, type LlmProvider } from "./pricing";
import type { LlmUsageEventInput } from "./record";

type UsageStep = {
  usage?: LanguageModelUsage;
  providerMetadata?: ProviderMetadata;
  response?: { modelId?: string };
};

export type RecordLlmUsageArgs = {
  /** Modelo al que se le hizo el pedido (el que se factura). */
  model: LanguageModel;
  agentName: string;
  threadId?: string;
  userId?: string;
  /** Resultado de generateText (usa `steps`) o de generateObject (usa `usage`). */
  result: UsageStep & { steps?: UsageStep[] };
};

function modelIdentity(model: LanguageModel): { modelId: string; provider: LlmProvider } {
  if (typeof model === "string") {
    const modelId = model.includes("/") ? model.split("/").slice(1).join("/") : model;
    return { modelId, provider: providerFromModel(modelId) };
  }
  return {
    modelId: model.modelId,
    provider: model.provider.startsWith("openai") ? "openai" : "google",
  };
}

export function usageEventsFromResult(args: RecordLlmUsageArgs, occurredAt = Date.now()) {
  const { modelId, provider } = modelIdentity(args.model);
  const steps = args.result.steps?.length ? args.result.steps : [args.result];
  return steps.flatMap((step): LlmUsageEventInput[] => {
    const usage = step.usage;
    if (!usage) return [];
    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    if (inputTokens === 0 && outputTokens === 0) return [];
    const responseModel = step.response?.modelId;
    return [{
      occurredAt,
      origin: "live",
      provider,
      model: modelId,
      ...(responseModel && responseModel !== modelId ? { responseModel } : {}),
      agentName: args.agentName,
      ...(args.threadId ? { threadId: args.threadId } : {}),
      ...(args.userId ? { userId: args.userId } : {}),
      inputTokens,
      cachedInputTokens: usage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens ?? 0,
      outputTokens,
      reasoningTokens: usage.outputTokenDetails?.reasoningTokens ?? usage.reasoningTokens ?? 0,
    }];
  });
}

/**
 * Registra el consumo de una llamada al LLM. Nunca lanza: si el registro falla, la respuesta al
 * usuario no se ve afectada. Llamarlo después de cada generateText/generateObject exitoso.
 */
export async function recordLlmUsage(ctx: Pick<ActionCtx, "runMutation">, args: RecordLlmUsageArgs) {
  try {
    const events = usageEventsFromResult(args);
    if (events.length) await ctx.runMutation(internal.llmUsage.record.recordLive, { events });
  } catch (error) {
    console.error("[LlmUsage] No se pudo registrar el consumo", { agentName: args.agentName, error });
  }
}

/** Callback para registrar consumo desde helpers que no reciben `ctx` (p. ej. QA Visual). */
export type LlmUsageSink = (model: LanguageModel, result: RecordLlmUsageArgs["result"]) => Promise<void>;

export function llmUsageSink(
  ctx: Pick<ActionCtx, "runMutation">,
  meta: Omit<RecordLlmUsageArgs, "model" | "result">,
): LlmUsageSink {
  return (model, result) => recordLlmUsage(ctx, { ...meta, model, result });
}
