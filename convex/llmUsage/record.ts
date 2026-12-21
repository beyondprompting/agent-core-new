import { v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { analyticsDay } from "../analytics/calendar";
import { computeLlmCost } from "./pricing";
import { llmProviderValidator, llmUsageOriginValidator } from "./tables";

export const llmUsageEventInput = v.object({
  occurredAt: v.number(),
  origin: llmUsageOriginValidator,
  sourceKey: v.optional(v.string()),
  provider: llmProviderValidator,
  model: v.string(),
  responseModel: v.optional(v.string()),
  agentName: v.string(),
  threadId: v.optional(v.string()),
  userId: v.optional(v.string()),
  inputTokens: v.number(),
  cachedInputTokens: v.number(),
  outputTokens: v.number(),
  reasoningTokens: v.number(),
});
export type LlmUsageEventInput = Infer<typeof llmUsageEventInput>;
type LlmUsageEvent = Omit<Doc<"llmUsageEvents">, "_id" | "_creationTime">;

export function priceEvent(input: LlmUsageEventInput): LlmUsageEvent {
  return { ...input, ...computeLlmCost(input.model, input.occurredAt, input) };
}

const metricKeys = [
  "calls", "unpricedCalls", "inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens",
  "inputCostUsd", "cachedCostUsd", "outputCostUsd", "costUsd",
] as const;
type Metrics = Record<(typeof metricKeys)[number], number>;
type RollupKey = Pick<Doc<"llmUsageRollups">, "periodType" | "periodKey" | "dimension" | "entityId">;

function eventMetrics(event: LlmUsageEvent, sign: 1 | -1): Metrics {
  return {
    calls: sign,
    unpricedCalls: event.priced ? 0 : sign,
    inputTokens: sign * event.inputTokens,
    cachedInputTokens: sign * event.cachedInputTokens,
    outputTokens: sign * event.outputTokens,
    reasoningTokens: sign * event.reasoningTokens,
    inputCostUsd: sign * event.inputCostUsd,
    cachedCostUsd: sign * event.cachedCostUsd,
    outputCostUsd: sign * event.outputCostUsd,
    costUsd: sign * event.costUsd,
  };
}

function rollupKeys(event: LlmUsageEvent): RollupKey[] {
  const day = analyticsDay(event.occurredAt);
  const periods = [
    { periodType: "day" as const, periodKey: day },
    { periodType: "month" as const, periodKey: `${day.slice(0, 7)}-01` },
  ];
  const entities = [
    { dimension: "total" as const, entityId: "all" },
    { dimension: "model" as const, entityId: event.model },
    { dimension: "agent" as const, entityId: event.agentName },
    { dimension: "provider" as const, entityId: event.provider },
    ...(event.userId ? [{ dimension: "user" as const, entityId: event.userId }] : []),
  ];
  return periods.flatMap((period) => entities.map((entity) => ({ ...period, ...entity })));
}

/** Suma (o resta) eventos en los rollups, agrupando primero para escribir cada fila una vez. */
export async function applyToRollups(ctx: MutationCtx, events: LlmUsageEvent[], sign: 1 | -1 = 1) {
  const deltas = new Map<string, { key: RollupKey; metrics: Metrics }>();
  for (const event of events) {
    const metrics = eventMetrics(event, sign);
    for (const key of rollupKeys(event)) {
      const id = `${key.periodType}|${key.periodKey}|${key.dimension}|${key.entityId}`;
      const existing = deltas.get(id);
      if (!existing) {
        deltas.set(id, { key, metrics: { ...metrics } });
        continue;
      }
      for (const metric of metricKeys) existing.metrics[metric] += metrics[metric];
    }
  }
  for (const { key, metrics } of deltas.values()) {
    const row = await ctx.db.query("llmUsageRollups").withIndex("by_period_dimension", (q) =>
      q.eq("periodType", key.periodType).eq("dimension", key.dimension)
        .eq("periodKey", key.periodKey).eq("entityId", key.entityId)).unique();
    if (!row) {
      if (metrics.calls > 0) await ctx.db.insert("llmUsageRollups", { ...key, ...metrics });
      continue;
    }
    const next = Object.fromEntries(
      metricKeys.map((metric) => [metric, row[metric] + metrics[metric]]),
    ) as Metrics;
    if (next.calls <= 0) await ctx.db.delete(row._id);
    else await ctx.db.patch(row._id, next);
  }
}

export async function insertEvents(ctx: MutationCtx, inputs: LlmUsageEventInput[]) {
  const events: LlmUsageEvent[] = [];
  let skipped = 0;
  for (const input of inputs) {
    if (input.sourceKey) {
      const duplicate = await ctx.db.query("llmUsageEvents")
        .withIndex("by_source_key", (q) => q.eq("sourceKey", input.sourceKey)).first();
      if (duplicate) {
        skipped++;
        continue;
      }
    }
    const event = priceEvent(input);
    await ctx.db.insert("llmUsageEvents", event);
    events.push(event);
  }
  await applyToRollups(ctx, events);
  return { inserted: events.length, skipped };
}

export const recordLive = internalMutation({
  args: { events: v.array(llmUsageEventInput) },
  handler: async (ctx, { events }) => {
    if (events.length === 0) return;
    const liveSince = await ctx.db.query("llmUsageState")
      .withIndex("by_key", (q) => q.eq("key", "liveSince")).unique();
    if (!liveSince) {
      const at = Math.min(...events.map((event) => event.occurredAt));
      await ctx.db.insert("llmUsageState", { key: "liveSince", at });
    }
    await insertEvents(ctx, events);
  },
});
