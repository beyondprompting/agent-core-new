/**
 * Backfill del gasto de LLM anterior al registro en vivo.
 *
 * Correr desde el dashboard de Convex → Functions → llmUsage/backfill:start con `{}`.
 * Es idempotente (cada mensaje/intento se registra una sola vez por `sourceKey`), así que se
 * puede volver a correr sin duplicar. Ver el avance con llmUsage/backfill:status.
 *
 * Fuentes:
 * 1. Mensajes del componente agent con `usage` (chats, evaluador, reviewer, orquestador).
 *    Incluye los pasos con tool calls, que también son llamadas facturadas.
 * 2. Intentos de QA Visual (`qaVisualReviews.attempts`), que guardan tokens de entrada y salida
 *    pero no los cacheados: se cobran como input normal (estimación conservadora).
 *
 * Solo se toma lo anterior a `liveSince` (primer evento registrado en vivo) para no duplicar.
 */
import { v } from "convex/values";
import { components, internal } from "../_generated/api";
import {
  internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx,
} from "../_generated/server";
import type { LlmUsageEventInput } from "./record";
import { insertEvents, llmUsageEventInput } from "./record";
import {
  historicalOpenAIFallbackModel, providerFromMetadata, providerFromModel,
} from "./pricing";
import { llmUsageAgentNames } from "./labels";
import { llmUsageJobValidator } from "./tables";

const ACTION_BUDGET_MS = 4 * 60_000;
const EVENT_BATCH = 100;

type JobKey = "job:backfill_agent" | "job:backfill_qa_visual" | "job:rebuild";

export function jobState(ctx: QueryCtx, key: JobKey) {
  return ctx.db.query("llmUsageState").withIndex("by_key", (q) => q.eq("key", key)).unique();
}

export async function startJob(ctx: MutationCtx, key: JobKey, cutoff?: number) {
  const existing = await jobState(ctx, key);
  if (existing?.key === key && existing.status === "running" && Date.now() - existing.updatedAt < 15 * 60_000) {
    throw new Error(`El proceso ${key} ya está corriendo. Revisa llmUsage/backfill:status.`);
  }
  const now = Date.now();
  const state = {
    key, status: "running" as const, startedAt: now, updatedAt: now,
    processed: 0, inserted: 0, skipped: 0, ...(cutoff !== undefined ? { cutoff } : {}),
  };
  if (existing) await ctx.db.replace(existing._id, state);
  else await ctx.db.insert("llmUsageState", state);
}

export async function updateJob(
  ctx: MutationCtx,
  key: JobKey,
  delta: { processed?: number; inserted?: number; skipped?: number },
  finish?: { status: "done" | "failed"; detail?: string },
) {
  const job = await jobState(ctx, key);
  if (!job || job.key === "liveSince") return;
  await ctx.db.patch(job._id, {
    processed: job.processed + (delta.processed ?? 0),
    inserted: job.inserted + (delta.inserted ?? 0),
    skipped: job.skipped + (delta.skipped ?? 0),
    updatedAt: Date.now(),
    ...(finish ?? {}),
  });
}

export const start = internalMutation({
  args: {},
  handler: async (ctx) => {
    const liveSince = await ctx.db.query("llmUsageState")
      .withIndex("by_key", (q) => q.eq("key", "liveSince")).unique();
    const cutoff = liveSince?.key === "liveSince" ? liveSince.at : Date.now();
    await startJob(ctx, "job:backfill_agent", cutoff);
    await startJob(ctx, "job:backfill_qa_visual", cutoff);
    await ctx.scheduler.runAfter(0, internal.llmUsage.backfill.agentMessagesBatch, {
      cutoff, phase: "users", cursor: null,
    });
    await ctx.scheduler.runAfter(0, internal.llmUsage.backfill.qaVisualBatch, { cutoff, cursor: null });
    return { cutoff: new Date(cutoff).toISOString() };
  },
});

export const status = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("llmUsageState").collect();
    return rows.map(({ _id, _creationTime, ...row }) => ({
      ...row,
      ...("at" in row ? { atIso: new Date(row.at).toISOString() } : {}),
      ...("cutoff" in row && row.cutoff ? { cutoffIso: new Date(row.cutoff).toISOString() } : {}),
    }));
  },
});

export const insertBatch = internalMutation({
  args: { job: llmUsageJobValidator, events: v.array(llmUsageEventInput), processed: v.number() },
  handler: async (ctx, { job, events, processed }) => {
    const { inserted, skipped } = await insertEvents(ctx, events);
    await updateJob(ctx, job, { processed, inserted, skipped });
  },
});

export const finishJob = internalMutation({
  args: { job: llmUsageJobValidator, status: v.union(v.literal("done"), v.literal("failed")), detail: v.optional(v.string()) },
  handler: async (ctx, { job, status, detail }) => {
    await updateJob(ctx, job, {}, { status, ...(detail ? { detail } : {}) });
  },
});

// ==================== Mensajes del componente agent ====================

type AgentMessage = {
  _id: string;
  _creationTime: number;
  userId?: string;
  threadId: string;
  agentName?: string;
  model?: string;
  provider?: string;
  providerMetadata?: Record<string, unknown>;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    reasoningTokens?: number;
    cachedInputTokens?: number;
  };
};

export function eventFromAgentMessage(message: AgentMessage): LlmUsageEventInput | null {
  const { usage, model } = message;
  if (!usage || !model) return null;
  if (usage.promptTokens === 0 && usage.completionTokens === 0) return null;
  const configuredProvider = providerFromModel(model);
  const provider = providerFromMetadata(message.providerMetadata, configuredProvider);
  // Respuestas del fallback de OpenAI quedaron guardadas con el modelo Gemini del agente.
  const billedModel = provider === "openai" && configuredProvider !== "openai"
    ? historicalOpenAIFallbackModel(message._creationTime)
    : model;
  return {
    occurredAt: Math.floor(message._creationTime),
    origin: "backfill_agent",
    sourceKey: `agent:${message._id}`,
    provider,
    model: billedModel,
    agentName: message.agentName ?? "Sin agente",
    threadId: message.threadId,
    ...(message.userId ? { userId: message.userId } : {}),
    inputTokens: usage.promptTokens,
    cachedInputTokens: usage.cachedInputTokens ?? 0,
    outputTokens: usage.completionTokens,
    reasoningTokens: usage.reasoningTokens ?? 0,
  };
}

export const agentMessagesBatch = internalAction({
  args: {
    cutoff: v.number(),
    phase: v.union(v.literal("users"), v.literal("anonymous")),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const started = Date.now();
    let { phase, cursor } = args;
    const job = "job:backfill_agent" as const;
    try {
      const pending: LlmUsageEventInput[] = [];
      let processed = 0;
      const send = async (events: LlmUsageEventInput[]) => {
        await ctx.runMutation(internal.llmUsage.backfill.insertBatch, { job, events, processed });
        processed = 0;
      };
      const flush = async (force: boolean) => {
        while (pending.length >= EVENT_BATCH) await send(pending.splice(0, EVENT_BATCH));
        if (force && (pending.length || processed)) await send(pending.splice(0));
      };
      const processThread = async (threadId: string) => {
        let messageCursor: string | null = null;
        do {
          const page: { page: AgentMessage[]; isDone: boolean; continueCursor: string } =
            await ctx.runQuery(components.agent.messages.listMessagesByThreadId, {
              threadId,
              order: "asc",
              excludeToolMessages: false,
              paginationOpts: { cursor: messageCursor, numItems: 100 },
            });
          for (const message of page.page) {
            processed++;
            if (message._creationTime >= args.cutoff) continue;
            const event = eventFromAgentMessage(message);
            if (event) pending.push(event);
          }
          await flush(false);
          messageCursor = page.isDone ? null : page.continueCursor;
        } while (messageCursor);
      };
      const processThreadsOf = async (userId: string | undefined, startCursor: string | null, onePage: boolean) => {
        let threadCursor = startCursor;
        do {
          const threads: { page: Array<{ _id: string }>; isDone: boolean; continueCursor: string } =
            await ctx.runQuery(components.agent.threads.listThreadsByUserId, {
              ...(userId ? { userId } : {}),
              order: "asc",
              paginationOpts: { cursor: threadCursor, numItems: 25 },
            });
          for (const thread of threads.page) await processThread(thread._id);
          threadCursor = threads.isDone ? null : threads.continueCursor;
        } while (threadCursor && !onePage);
        return threadCursor;
      };

      while (Date.now() - started < ACTION_BUDGET_MS) {
        if (phase === "users") {
          const users: { page: string[]; isDone: boolean; continueCursor: string } =
            await ctx.runQuery(components.agent.users.listUsersWithThreads, {
              paginationOpts: { cursor, numItems: 5 },
            });
          for (const userId of users.page) await processThreadsOf(userId, null, false);
          if (users.isDone) {
            phase = "anonymous";
            cursor = null;
          } else {
            cursor = users.continueCursor;
          }
        } else {
          // Threads sin userId (p. ej. reviewer interno y QA Visual).
          cursor = await processThreadsOf(undefined, cursor, true);
          if (!cursor) {
            await flush(true);
            await ctx.runMutation(internal.llmUsage.backfill.finishJob, { job, status: "done" });
            return;
          }
        }
      }
      await flush(true);
      await ctx.scheduler.runAfter(0, internal.llmUsage.backfill.agentMessagesBatch, {
        cutoff: args.cutoff, phase, cursor,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await ctx.runMutation(internal.llmUsage.backfill.finishJob, { job, status: "failed", detail });
      throw error;
    }
  },
});

// ==================== QA Visual ====================

export const qaVisualBatch = internalMutation({
  args: { cutoff: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cutoff, cursor }) => {
    const job = "job:backfill_qa_visual" as const;
    const page = await ctx.db.query("qaVisualReviews").paginate({ cursor, numItems: 50 });
    const events: LlmUsageEventInput[] = [];
    for (const review of page.page) {
      const occurredAt = Math.floor(review.startedAt ?? review._creationTime);
      if (occurredAt >= cutoff) continue;
      review.attempts.forEach((attempt, index) => {
        const inputTokens = attempt.inputTokens ?? 0;
        const outputTokens = attempt.outputTokens ?? 0;
        if (inputTokens === 0 && outputTokens === 0) return;
        events.push({
          occurredAt,
          origin: "backfill_qa_visual",
          sourceKey: `qa:${review._id}:${index}`,
          provider: attempt.provider === "openai" ? "openai" : "google",
          model: attempt.model,
          agentName: llmUsageAgentNames.qaVisualReview,
          inputTokens,
          cachedInputTokens: 0,
          outputTokens,
          reasoningTokens: 0,
        });
      });
    }
    const { inserted, skipped } = await insertEvents(ctx, events);
    await updateJob(ctx, job, { processed: page.page.length, inserted, skipped },
      page.isDone ? { status: "done" } : undefined);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.llmUsage.backfill.qaVisualBatch, {
        cutoff, cursor: page.continueCursor,
      });
    }
  },
});
