import type { Id } from "../_generated/dataModel";
import { externalPieceRole } from "./externalPieceRoles";

/**
 * Restricted roles. Both keep their client assignments (QA Visual needs them) but must not
 * use the brief chat, the tasks or the control panel:
 * - internal `delivery` (platformRole): works only in QA Visual, on its clients' campaigns;
 * - external with a piece role (workRole pieceReview / pieceApproval): only the pieces portal.
 * Every other user (no role, `user`, `admin`, `super_admin`, externals without a piece role)
 * keeps the usual workspace, so these checks only ever deny the two restricted roles.
 */

export async function isDeliveryUser(ctx: any, userId: Id<"users">) {
  const profile = await ctx.db
    .query("userAccessProfiles")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .first();
  return profile?.platformRole === "delivery";
}

export async function isExternalPieceReviewer(ctx: any, userId: Id<"users">) {
  const external = await ctx.db
    .query("approvedExternalUsers")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .first();
  return Boolean(external && externalPieceRole(external.workRole));
}

/** Brief chat, tasks and control panel: everyone except the two restricted roles. */
export async function canUseTaskWorkspace(ctx: any, userId: Id<"users">) {
  return (
    !(await isDeliveryUser(ctx, userId)) &&
    !(await isExternalPieceReviewer(ctx, userId))
  );
}
