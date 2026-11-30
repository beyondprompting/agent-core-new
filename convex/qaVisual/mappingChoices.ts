import { ConvexError, v } from "convex/values";
import { mutation, query, type QueryCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { requireCampaign } from "./access";

/**
 * §5.5: the rows and orders chosen in the mapping panel are saved as they are chosen, so
 * closing the dialog (or losing the connection) does not lose them. They are only proposals:
 * nothing is written in Drive until the user verifies and authorizes the changes.
 */
const MAX = 1000;
const choice = v.object({
  piece: v.string(),
  csvLine: v.optional(v.number()),
  order: v.optional(v.string()),
  mode: v.optional(v.union(v.literal("csv"), v.literal("same"))),
  scope: v.optional(v.union(v.literal("campaign"), v.literal("client"))),
});

function saved(
  ctx: QueryCtx,
  campaignId: Id<"qaVisualCampaigns">,
  csvFileId: string,
  csvVersion: string,
) {
  return ctx.db
    .query("qaVisualMappingChoices")
    .withIndex("by_csv", (q) =>
      q
        .eq("campaignId", campaignId)
        .eq("csvFileId", csvFileId)
        .eq("csvVersion", csvVersion),
    )
    .unique();
}

/**
 * Choices of another version of the same CSV (the newest), when the file changed in Drive.
 * Only real choices: a dismissed automatic choice belonged to the answers of that version.
 */
async function previous(
  ctx: QueryCtx,
  campaignId: Id<"qaVisualCampaigns">,
  csvFileId: string,
) {
  const rows = await ctx.db
    .query("qaVisualMappingChoices")
    .withIndex("by_csv", (q) =>
      q.eq("campaignId", campaignId).eq("csvFileId", csvFileId),
    )
    .collect();
  const last = rows.sort((a, b) => b._creationTime - a._creationTime)[0];
  return (last?.choices ?? []).filter(
    (c) => c.csvLine !== undefined || c.order !== undefined,
  );
}

/**
 * The saved choices of the CSV version the panel shows or, if that version has none yet, the
 * last ones of the same file: the panel keeps those that still fit the pieces.
 */
export const get = query({
  args: {
    campaignId: v.id("qaVisualCampaigns"),
    csvFileId: v.string(),
    csvVersion: v.string(),
  },
  handler: async (ctx, { campaignId, csvFileId, csvVersion }) => {
    await requireCampaign(ctx, campaignId, { draft: true });
    const row = await saved(ctx, campaignId, csvFileId, csvVersion);
    return row ? row.choices : await previous(ctx, campaignId, csvFileId);
  },
});

export const save = mutation({
  args: {
    campaignId: v.id("qaVisualCampaigns"),
    csvFileId: v.string(),
    csvVersion: v.string(),
    choices: v.array(choice),
    merge: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    { campaignId, csvFileId, csvVersion, choices, merge },
  ) => {
    const { user } = await requireCampaign(ctx, campaignId, { draft: true });
    if (
      choices.length > MAX ||
      choices.some((c) => c.piece.length > 500 || (c.order?.length ?? 0) > 200)
    )
      throw new ConvexError("Demasiadas elecciones para guardar.");
    const row = await saved(ctx, campaignId, csvFileId, csvVersion);
    const base =
      row?.choices ?? (merge ? await previous(ctx, campaignId, csvFileId) : []);
    if (merge && base.length) {
      const next = new Map(base.map((c) => [c.piece, c]));
      for (const c of choices) next.set(c.piece, c);
      choices = [...next.values()];
      if (choices.length > MAX)
        throw new ConvexError("Demasiadas elecciones para guardar.");
    }
    if (!choices.length) {
      if (row) await ctx.db.delete(row._id);
      return;
    }
    const value = { csvFileId, csvVersion, choices, updatedBy: user };
    if (row) await ctx.db.patch(row._id, value);
    else {
      // One version per file is enough: the new one already carries what still applies.
      for (const old of await ctx.db
        .query("qaVisualMappingChoices")
        .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
        .collect())
        await ctx.db.delete(old._id);
      await ctx.db.insert("qaVisualMappingChoices", { campaignId, ...value });
    }
  },
});
