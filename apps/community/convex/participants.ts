import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { authComponent } from "./authComponent";
import {
  convexId,
  generatePublicHandle,
  looksLikeEmail,
  publicParticipantValidator,
  sanitizeAvatarUrl,
  sanitizePublicDisplayName,
  toPublicParticipant,
} from "./participantsHelpers";

export const getByAuthUserId = internalQuery({
  args: { authUserId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      handle: v.string(),
      displayName: v.string(),
      avatarUrl: v.optional(v.string()),
      emailCodeEnabled: v.boolean(),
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
      emailCodeEnabled: existing.emailCodeEnabled,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    };
  },
});

export const ensureForAuthUser = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.optional(v.union(v.null(), v.string())),
    avatarUrl: v.optional(v.union(v.null(), v.string())),
    emailCodeEnabled: v.optional(v.boolean()),
    nowMs: v.optional(v.number()),
  },
  returns: publicParticipantValidator,
  handler: async (ctx, args) => {
    const now = args.nowMs ?? Date.now();
    const existing = await ctx.db
      .query("participants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", args.authUserId))
      .unique();
    if (existing) {
      if (args.emailCodeEnabled && !existing.emailCodeEnabled) {
        await ctx.db.patch(convexId(existing), {
          emailCodeEnabled: true,
          updatedAt: now,
        });
      }
      return toPublicParticipant(existing);
    }
    const displayName = sanitizePublicDisplayName(args.name);
    const avatarUrl = sanitizeAvatarUrl(args.avatarUrl);
    const handle = generatePublicHandle();
    await ctx.db.insert("participants", {
      authUserId: args.authUserId,
      handle,
      displayName,
      ...(avatarUrl ? { avatarUrl } : {}),
      emailCodeEnabled: args.emailCodeEnabled ?? false,
      createdAt: now,
      updatedAt: now,
    });
    return {
      handle,
      displayName,
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  },
});

export const markEmailCodeEnabled = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.optional(v.union(v.null(), v.string())),
    avatarUrl: v.optional(v.union(v.null(), v.string())),
    nowMs: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = args.nowMs ?? Date.now();
    const existing = await ctx.db
      .query("participants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", args.authUserId))
      .unique();
    if (existing) {
      if (!existing.emailCodeEnabled) {
        await ctx.db.patch(convexId(existing), { emailCodeEnabled: true, updatedAt: now });
      }
      return null;
    }
    const avatarUrl = sanitizeAvatarUrl(args.avatarUrl);
    await ctx.db.insert("participants", {
      authUserId: args.authUserId,
      handle: generatePublicHandle(),
      displayName: sanitizePublicDisplayName(args.name),
      ...(avatarUrl ? { avatarUrl } : {}),
      emailCodeEnabled: true,
      createdAt: now,
      updatedAt: now,
    });
    return null;
  },
});

export const consumeRateLimit = internalMutation({
  args: {
    bucketKey: v.string(),
    maxRequests: v.number(),
    windowMs: v.number(),
    nowMs: v.number(),
  },
  returns: v.object({
    allowed: v.boolean(),
    retryAfterMs: v.number(),
  }),
  handler: async (ctx, args) => {
    const cutoff = args.nowMs - args.windowMs;
    const existing = await ctx.db
      .query("authRateLimits")
      .withIndex("by_bucket_key", (q) => q.eq("bucketKey", args.bucketKey))
      .unique();
    const active = (existing?.timestamps ?? []).filter((timestamp) => timestamp > cutoff);
    if (active.length >= args.maxRequests) {
      const oldest = active[0] ?? args.nowMs;
      const retryAfterMs = Math.max(1000, oldest + args.windowMs - args.nowMs);
      if (existing) {
        await ctx.db.patch(convexId(existing), { timestamps: active, updatedAt: args.nowMs });
      }
      return { allowed: false, retryAfterMs };
    }
    const next = [...active, args.nowMs];
    if (existing) {
      await ctx.db.patch(convexId(existing), { timestamps: next, updatedAt: args.nowMs });
    } else {
      await ctx.db.insert("authRateLimits", {
        bucketKey: args.bucketKey,
        timestamps: next,
        updatedAt: args.nowMs,
      });
    }
    return { allowed: true, retryAfterMs: 0 };
  },
});

export const releaseRateLimit = internalMutation({
  args: {
    bucketKey: v.string(),
    timestampMs: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("authRateLimits")
      .withIndex("by_bucket_key", (q) => q.eq("bucketKey", args.bucketKey))
      .unique();
    if (!existing) return null;
    const index = existing.timestamps.lastIndexOf(args.timestampMs);
    if (index === -1) return null;
    const next = [...existing.timestamps.slice(0, index), ...existing.timestamps.slice(index + 1)];
    if (next.length === 0) {
      await ctx.db.delete(convexId(existing));
    } else {
      await ctx.db.patch(convexId(existing), { timestamps: next, updatedAt: Date.now() });
    }
    return null;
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
    const authUser = await authComponent.safeGetAuthUser(ctx);
    if (!authUser) {
      throw new ConvexError("unauthenticated");
    }
    const trimmed = args.displayName.trim().replace(/\s+/g, " ");
    if (trimmed.length < 1 || trimmed.length > 60 || looksLikeEmail(trimmed)) {
      throw new ConvexError("invalid_display_name");
    }
    const authUserId = convexId(authUser);
    const now = Date.now();
    const existing = await ctx.db
      .query("participants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
      .unique();
    if (existing) {
      await ctx.db.patch(convexId(existing), {
        displayName: trimmed,
        updatedAt: now,
      });
      return toPublicParticipant({
        handle: existing.handle,
        displayName: trimmed,
        ...(existing.avatarUrl ? { avatarUrl: existing.avatarUrl } : {}),
      });
    }
    const avatarUrl = sanitizeAvatarUrl(authUser.image);
    const handle = generatePublicHandle();
    await ctx.db.insert("participants", {
      authUserId,
      handle,
      displayName: trimmed,
      ...(avatarUrl ? { avatarUrl } : {}),
      emailCodeEnabled: false,
      createdAt: now,
      updatedAt: now,
    });
    return {
      handle,
      displayName: trimmed,
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  },
});
