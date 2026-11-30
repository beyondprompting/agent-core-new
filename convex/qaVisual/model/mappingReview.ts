import { v, type Infer } from "convex/values";

export const REVIEW_BATCH = 5;
export const mappingSources = v.object({
  excelFileId: v.optional(v.string()),
  csvFileId: v.optional(v.string()),
  resourcesFolderId: v.optional(v.string()),
  editablesFolderId: v.optional(v.string()),
  deploymentFolderId: v.optional(v.string()),
});

export const mappingProposal = v.object({
  piece: v.string(),
  source: v.union(v.literal("ai"), v.literal("code")),
  explanation: v.string(),
  csvLine: v.optional(v.number()),
  order: v.optional(v.string()),
  hasEdits: v.boolean(),
  rejected: v.optional(v.string()),
});

export type Proposal = Infer<typeof mappingProposal>;
