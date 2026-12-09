import { publishedId, readImport } from "./importRead";
import { importId } from "./model/importContracts";
import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "../_generated/server";
import { queueSync, syncIsRunning } from "./campaignSnapshots";
import { requireCampaign, requireQaAdmin } from "./access";
import { isCurrentReview } from "./model/verdict";
import { pieceClientStatus } from "./clientReview";
import { clearCampaignReviews } from "./mappingReviews";
import { beginCampaignPurge } from "./campaignLifecycle";
import { deleteFolderChecks } from "./folderChecks";
import { deleteCampaignSources } from "./sourceFiles";
import { mappingLocked } from "./model/mappingStatus";

const sourceSelection = v.object({
  excelFileId: v.optional(v.string()),
  csvFileId: v.optional(v.string()),
  resourcesFolderId: v.optional(v.string()),
  editablesFolderId: v.optional(v.string()),
  deploymentFolderId: v.optional(v.string()),
});
const campaignStatus = v.union(
  v.literal("active"),
  v.literal("archived"),
  v.literal("trashed"),
);

/** Lightweight, paginated cards. Piece totals have independent subscriptions. */
export const list = query({
  args: { status: campaignStatus, paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    await requireQaAdmin(ctx);
    const result = await ctx.db
      .query("qaVisualCampaigns")
      .withIndex("by_status", (q) => q.eq("status", args.status))
      .order("desc")
      .paginate(args.paginationOpts);
    return {
      ...result,
      page: await Promise.all(
        result.page.map(async (campaign) => {
          const syncing =
            campaign.status === "active" &&
            (Boolean(campaign.activeImportId) ||
              (await syncIsRunning(ctx, campaign.sync)));
          const syncError =
            campaign.syncError ??
            (campaign.sync && !syncing && campaign.status === "active"
              ? "Se interrumpió la importación de Drive. Intentá actualizar de nuevo."
              : undefined);
          const currentId = publishedId(campaign);
          const snapshot = currentId ? await readImport(ctx, currentId) : null;
          const importing = campaign.activeImportId
            ? await ctx.db.get(campaign.activeImportId)
            : null;
          const activeRuns =
            campaign.status === "active"
              ? await Promise.all(
                  (["preparing", "running"] as const).map((state) =>
                    ctx.db
                      .query("qaVisualRuns")
                      .withIndex("by_campaign_state", (q) =>
                        q.eq("campaign", campaign.reviewKey).eq("state", state),
                      )
                      .first(),
                  ),
                )
              : [];
          return {
            _id: campaign._id,
            name: campaign.name,
            status: campaign.status,
            createdAt: campaign._creationTime,
            lastSyncedAt: campaign.lastSyncedAt,
            trashedAt: campaign.trashedAt,
            previousStatus: campaign.previousStatus,
            imported: Boolean(currentId),
            syncing,
            syncError,
            snapshotId: currentId,
            needsSources:
              campaign.syncNeedsSources ??
              Boolean(syncError?.includes("Elegir fuentes")),
            importStage: syncing
              ? importing?.stage === "parsing"
                ? "reading"
                : importing?.stage === "writing"
                  ? "publishing"
                  : (importing?.stage ?? campaign.sync?.stage ?? "listing")
              : null,
            importImages: syncing
              ? (importing?.counts.images ?? campaign.sync?.images)
              : undefined,
            sourceSelection: campaign.sourceSelection ?? {},
            folderUrl: `https://drive.google.com/drive/folders/${campaign.driveFolderId}`,
            noticeKeys: (snapshot?.notices ?? []).map(
              (message) => `campaign:${message}`,
            ),
            analyzing: activeRuns.some(Boolean),
            mapping: {
              unmapped: campaign.mappingCheck?.unmapped ?? 0,
              excluded: campaign.mappingCheck?.excluded ?? 0,
              locked: mappingLocked(campaign),
            },
          };
        }),
      ),
    };
  },
});

export const counts = query({
  args: {},
  handler: async (ctx) => {
    await requireQaAdmin(ctx);
    const count = async (status: "active" | "archived" | "trashed") => {
      const rows = await ctx.db
        .query("qaVisualCampaigns")
        .withIndex("by_status", (q) => q.eq("status", status))
        .take(1001);
      return { value: Math.min(rows.length, 1000), more: rows.length > 1000 };
    };
    return {
      active: await count("active"),
      archived: await count("archived"),
      trashed: await count("trashed"),
    };
  },
});

/** Small pages keep full review/input documents out of the campaign-list response. */
export const pieceSummaries = query({
  args: {
    campaignId: v.id("qaVisualCampaigns"),
    snapshotId: v.optional(importId),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, { campaignId, paginationOpts }) => {
    await requireQaAdmin(ctx);
    const campaign = await ctx.db.get(campaignId);
    if (!campaign) throw new ConvexError("La campaña ya no está disponible.");
    const result = await ctx.db
      .query("qaVisualPieces")
      .withIndex("by_campaign", (q) =>
        q.eq("campaignId", campaignId).eq("status", "active"),
      )
      .paginate({
        ...paginationOpts,
        numItems: Math.min(paginationOpts.numItems, 50),
      });
    return {
      ...result,
      page: await Promise.all(
        result.page.map(async (piece) => {
          const version = piece.currentVersionId
            ? await ctx.db.get(piece.currentVersionId)
            : null;
          const input = piece.currentImportPieceId
            ? await ctx.db.get(piece.currentImportPieceId)
            : null;
          const decision = version?.currentDecisionId
            ? await ctx.db.get(version.currentDecisionId)
            : null;
          const review = version
            ? await ctx.db
                .query("qaVisualReviews")
                .withIndex("by_version", (q) =>
                  q.eq("pieceVersionId", version._id),
                )
                .order("desc")
                .first()
            : null;
          const current =
            review &&
            version &&
            isCurrentReview(review.input, version.currentInputHash);
          // Only the fields needed for the stage: the client approval is the final one.
          const client = await pieceClientStatus(ctx, piece);
          return {
            id: piece._id,
            client: client
              ? { state: client.state, internalAhead: client.internalAhead }
              : null,
            approved:
              decision?.decision === "approved" &&
              decision.aiSeen.inputHash === version?.currentInputHash,
            verdict:
              current && review.status === "completed"
                ? (review.verdict ?? null)
                : null,
            failed: Boolean(current && review.status === "failed"),
            issueKeys: (input?.input.issues ?? []).map((issue) =>
              issue.scope === "campaign"
                ? `campaign:${issue.message}`
                : `${piece._id}:${issue.id}`,
            ),
          };
        }),
      ),
    };
  },
});

/** The service account e-mail is not secret: people need it to share the folder. */
export const serviceAccount = query({
  args: {},
  handler: async (ctx) => {
    await requireQaAdmin(ctx);
    try {
      const account = JSON.parse(
        process.env.QA_VISUAL_GOOGLE_SERVICE_ACCOUNT_JSON ?? "",
      ) as { client_email?: unknown };
      return typeof account.client_email === "string"
        ? account.client_email
        : null;
    } catch {
      return null;
    }
  },
});

export const getActive = internalQuery({
  args: { campaignId: v.string() },
  handler: async (ctx, { campaignId }) => {
    await requireQaAdmin(ctx);
    const id = ctx.db.normalizeId("qaVisualCampaigns", campaignId);
    if (!id) return null;
    const campaign = await ctx.db.get(id);
    return campaign?.status === "active" ? campaign : null;
  },
});

/** A campaign that is active or still a draft: the mapping panel works on both. */
export const getEditable = internalQuery({
  args: { campaignId: v.string() },
  handler: async (ctx, { campaignId }) => {
    await requireQaAdmin(ctx);
    const id = ctx.db.normalizeId("qaVisualCampaigns", campaignId);
    if (!id) return null;
    const campaign = await ctx.db.get(id);
    return campaign && campaign.status !== "archived" ? campaign : null;
  },
});

/**
 * Saves the folder and its sources as a draft when the user goes to the pieces, so links,
 * exclusions and choices have a campaign from the start. The draft of the same folder is
 * resumed; nothing is imported until `activate`.
 */
export const saveDraft = internalMutation({
  args: {
    name: v.string(),
    driveFolderId: v.string(),
    reviewKey: v.string(),
    sourceSelection: v.optional(sourceSelection),
    replaceTrashed: v.optional(v.boolean()),
  },
  handler: async (ctx, { replaceTrashed, ...args }) => {
    const createdBy = await requireQaAdmin(ctx);
    const existing = await ctx.db
      .query("qaVisualCampaigns")
      .withIndex("by_drive_folder", (q) =>
        q.eq("driveFolderId", args.driveFolderId),
      )
      .unique();
    if (existing?.status === "draft") {
      await ctx.db.patch(existing._id, {
        name: args.name,
        sourceSelection: args.sourceSelection,
      });
      return { status: "draft" as const, campaignId: existing._id };
    }
    if (existing?.status === "trashed" && replaceTrashed) {
      await beginCampaignPurge(ctx, existing._id);
    } else if (existing) {
      return {
        status:
          existing.status === "active"
            ? ("existing" as const)
            : existing.status === "trashed"
              ? ("trashed" as const)
              : ("archived" as const),
        campaignId: existing._id,
        name: existing.name,
        trashedAt: existing.trashedAt,
      };
    }
    // Ensure reviewKey is unique even if a previous campaign for this folder is still purging.
    let reviewKey = args.reviewKey;
    const keyConflict = await ctx.db
      .query("qaVisualCampaigns")
      .withIndex("by_review_key", (q) => q.eq("reviewKey", reviewKey))
      .first();
    if (keyConflict) {
      reviewKey = `${args.reviewKey}:${Date.now()}`;
    }
    const campaignId = await ctx.db.insert("qaVisualCampaigns", {
      ...args,
      reviewKey,
      status: "draft",
      createdBy,
    });
    return { status: "draft" as const, campaignId };
  },
});

/** «Crear campaña»: the draft becomes active with its verified sources and is imported. */
export const activate = internalMutation({
  args: {
    campaignId: v.id("qaVisualCampaigns"),
    name: v.string(),
    sourceSelection,
  },
  handler: async (ctx, { campaignId, name, sourceSelection }) => {
    await requireQaAdmin(ctx);
    const campaign = await ctx.db.get(campaignId);
    if (campaign?.status !== "draft")
      return {
        status:
          campaign?.status === "active"
            ? ("existing" as const)
            : ("missing" as const),
      };
    await clearCampaignReviews(ctx, campaignId);
    // The choices and the answers of Gemini stay for «Resolver mapeo» of the campaign.
    await ctx.db.patch(campaignId, { status: "active", name, sourceSelection });
    await queueSync(ctx, campaignId);
    return { status: "created" as const };
  },
});

/** Campaigns whose registration was not finished, to continue or discard them. */
export const drafts = query({
  args: {},
  handler: async (ctx) => {
    await requireQaAdmin(ctx);
    const rows = await ctx.db
      .query("qaVisualCampaigns")
      .withIndex("by_status", (q) => q.eq("status", "draft"))
      .order("desc")
      .take(50);
    return rows.map((campaign) => ({
      _id: campaign._id,
      name: campaign.name,
      createdAt: campaign._creationTime,
      folderUrl: `https://drive.google.com/drive/folders/${campaign.driveFolderId}`,
      sourceSelection: campaign.sourceSelection ?? {},
    }));
  },
});

/**
 * Deletes a draft with what was saved for it: exclusions, equivalences, choices, Gemini's
 * answers, the last folder check and the copies of its CSV and matrix. The CSV
 * corrections already written in Drive stay, and so does their audit (without the draft).
 */
export const discardDraft = mutation({
  args: { campaignId: v.id("qaVisualCampaigns") },
  handler: async (ctx, { campaignId }) => {
    await requireQaAdmin(ctx);
    const campaign = await ctx.db.get(campaignId);
    if (campaign?.status !== "draft")
      throw new ConvexError(
        "Solo se puede descartar una campaña sin terminar.",
      );
    await clearCampaignReviews(ctx, campaignId, { answers: true });
    await deleteFolderChecks(ctx, campaignId);
    await deleteCampaignSources(ctx, campaignId);
    for (const table of [
      "qaVisualLinkOverrides",
      "qaVisualEquivalences",
      "qaVisualMappingChoices",
    ] as const)
      for (const row of await ctx.db
        .query(table)
        .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
        .collect())
        await ctx.db.delete(row._id);
    for (const row of await ctx.db
      .query("qaVisualCsvEdits")
      .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
      .collect())
      await ctx.db.patch(row._id, { campaignId: undefined });
    await ctx.db.delete(campaignId);
  },
});

export const setSources = internalMutation({
  args: { campaignId: v.id("qaVisualCampaigns"), sourceSelection },
  handler: async (ctx, { campaignId, sourceSelection }) => {
    const { campaign } = await requireCampaign(ctx, campaignId);
    if (campaign.activeImportId || (await syncIsRunning(ctx, campaign.sync)))
      throw new ConvexError(
        "Esperá a que termine la importación antes de cambiar las fuentes.",
      );
    await ctx.db.patch(campaignId, { sourceSelection });
    await queueSync(ctx, campaignId);
  },
});

export const MAX_ANALYSIS_INSTRUCTIONS = 2000;

/** Instructions of the QA team for the AI review of this campaign. */
export const analysisInstructions = query({
  args: { campaignId: v.id("qaVisualCampaigns") },
  handler: async (ctx, { campaignId }) => {
    const { campaign } = await requireCampaign(ctx, campaignId);
    return {
      instructions: campaign.analysisInstructions ?? "",
      updatedAt: campaign.analysisInstructionsUpdatedAt,
    };
  },
});

export const setAnalysisInstructions = mutation({
  args: { campaignId: v.id("qaVisualCampaigns"), instructions: v.string() },
  handler: async (ctx, { campaignId, instructions }) => {
    const { user } = await requireCampaign(ctx, campaignId);
    const text = instructions.trim();
    if (text.length > MAX_ANALYSIS_INSTRUCTIONS)
      throw new ConvexError(
        `Las instrucciones no pueden superar los ${MAX_ANALYSIS_INSTRUCTIONS} caracteres.`,
      );
    await ctx.db.patch(campaignId, {
      analysisInstructions: text || undefined,
      analysisInstructionsUpdatedAt: Date.now(),
      analysisInstructionsUpdatedBy: user,
    });
  },
});
