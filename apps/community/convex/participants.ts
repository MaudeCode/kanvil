import { v } from "convex/values";
import { internalQuery, mutation, query } from "./_generated/server";
import { enforceWriteRateLimit, ensureParticipantRecord, requireAuthenticatedActor } from "./authz";
import {
  convexId,
  looksLikeEmail,
  publicParticipantValidator,
  toPublicParticipant,
} from "./participantsHelpers";
import { COMMUNITY_INPUT_LIMITS, communityError, validateBoundedText } from "./policy";

export const getByAuthUserId = internalQuery({
  args: { authUserId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      handle: v.string(),
      displayName: v.string(),
      avatarUrl: v.optional(v.string()),
      emailLinkEnabled: v.boolean(),
      suspended: v.boolean(),
      createdAt: v.number(),
      updatedAt: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("participants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", args.authUserId))
      .unique();
    if (!existing) return null;
    return {
      handle: existing.handle,
      displayName: existing.displayName,
      ...(existing.avatarUrl ? { avatarUrl: existing.avatarUrl } : {}),
      emailLinkEnabled: existing.emailLinkEnabled,
      suspended: existing.suspendedAt !== undefined,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    };
  },
});

// Public projection: exposes only handle, displayName, and optional avatarUrl.
// Never returns email, authUserId, provider identifiers, or session state.
export const publicProfile = query({
  args: { handle: v.string() },
  returns: v.union(v.null(), publicParticipantValidator),
  handler: async (ctx, args) => {
    const participant = await ctx.db
      .query("participants")
      .withIndex("by_handle", (q) => q.eq("handle", args.handle))
      .unique();
    return participant ? toPublicParticipant(participant) : null;
  },
});

export const updateDisplayName = mutation({
  args: { displayName: v.string() },
  returns: publicParticipantValidator,
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });

    let trimmed: string;
    try {
      trimmed = validateBoundedText(args.displayName, {
        field: "displayName",
        min: COMMUNITY_INPUT_LIMITS.displayNameMin,
        max: COMMUNITY_INPUT_LIMITS.displayNameMax,
        collapseSpaces: true,
      });
    } catch {
      throw communityError("invalid_display_name", "Invalid display name.");
    }
    if (looksLikeEmail(trimmed)) {
      throw communityError("invalid_display_name", "Display name cannot look like an email.");
    }

    const participant = await ensureParticipantRecord(ctx, actor, now);
    await ctx.db.patch(convexId(participant), {
      displayName: trimmed,
      updatedAt: now,
    });
    return toPublicParticipant({
      handle: participant.handle,
      displayName: trimmed,
      ...(participant.avatarUrl ? { avatarUrl: participant.avatarUrl } : {}),
    });
  },
});
