import { v } from "convex/values";
import { internalMutation, internalQuery, mutation } from "../_generated/server";
import { requireQaAdmin } from "./access";
import { queueOrDeferSync } from "./campaignSnapshots";

/** Generates a short-lived Convex Storage upload URL for uploading a corrected piece image. */
export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await requireQaAdmin(ctx);
    return ctx.storage.generateUploadUrl();
  },
});

/** Reads the active Drive target for a piece so the Node action can upload a new revision. */
export const uploadTarget = internalQuery({
  args: { pieceId: v.id("qaVisualPieces") },
  handler: async (ctx, { pieceId }) => {
    await requireQaAdmin(ctx);
    const piece = await ctx.db.get(pieceId);
    if (!piece || piece.status === "staged" || !piece.currentVersionId) {
      return null;
    }
    const version = await ctx.db.get(piece.currentVersionId);
    if (!version || version.status === "staged") return null;
    const campaign = await ctx.db.get(piece.campaignId);
    if (!campaign || campaign.status !== "active") return null;
    return {
      campaignId: campaign._id,
      driveFileId: version.driveFileId,
      driveVersion: version.driveVersion,
      fileName: version.fileName,
    };
  },
});

/** Triggers (or defers) a Drive sync right after a new piece revision is uploaded. */
export const triggerSyncAfterUpload = internalMutation({
  args: { campaignId: v.id("qaVisualCampaigns") },
  handler: async (ctx, { campaignId }) => {
    await queueOrDeferSync(ctx, campaignId, false);
  },
});
