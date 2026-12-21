/**
 * Recalcula costos y rollups desde llmUsageEvents con la tabla de precios vigente en pricing.ts.
 * Usar después de corregir o agregar un precio: dashboard de Convex → llmUsage/maintenance:rebuild
 * con `{ "confirm": "REBUILD_LLM_USAGE" }`. Ver el avance con llmUsage/backfill:status.
 */
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation } from "../_generated/server";
import { applyToRollups, priceEvent } from "./record";
import { startJob, updateJob } from "./backfill";

export const rebuild = internalMutation({
  args: { confirm: v.string() },
  handler: async (ctx, { confirm }) => {
    if (confirm !== "REBUILD_LLM_USAGE") {
      throw new Error('Confirmación inválida. Usa { "confirm": "REBUILD_LLM_USAGE" }.');
    }
    await startJob(ctx, "job:rebuild");
    await ctx.scheduler.runAfter(0, internal.llmUsage.maintenance.clearRollups, {});
  },
});

export const clearRollups = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("llmUsageRollups").take(500);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === 500) {
      await ctx.scheduler.runAfter(0, internal.llmUsage.maintenance.clearRollups, {});
    } else {
      await ctx.scheduler.runAfter(0, internal.llmUsage.maintenance.replayEvents, { cursor: null });
    }
  },
});

export const replayEvents = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db.query("llmUsageEvents").paginate({ cursor, numItems: 200 });
    let repriced = 0;
    const events = [];
    for (const { _id, _creationTime, priced, inputCostUsd, cachedCostUsd, outputCostUsd, costUsd, ...input } of page.page) {
      const event = priceEvent(input);
      if (event.costUsd !== costUsd || event.priced !== priced) {
        await ctx.db.patch(_id, event);
        repriced++;
      }
      events.push(event);
    }
    await applyToRollups(ctx, events);
    await updateJob(ctx, "job:rebuild", { processed: page.page.length, inserted: repriced },
      page.isDone ? { status: "done" } : undefined);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.llmUsage.maintenance.replayEvents, {
        cursor: page.continueCursor,
      });
    }
  },
});
