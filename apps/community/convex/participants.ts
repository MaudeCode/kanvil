import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { enforceWriteRateLimit, ensureParticipantRecord, requireAuthenticatedActor } from "./authz";
import {
  convexId,
  generatePublicHandle,
  looksLikeEmail,
  publicParticipantValidator,
  sanitizeAvatarUrl,
  sanitizePublicDisplayName,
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

const rateLimitBucketValidator = v.object({
  bucketKey: v.string(),
  maxRequests: v.number(),
  windowMs: v.number(),
});

const RATE_LIMIT_PRUNE_BATCH = 32;
const OTP_CHALLENGE_PRUNE_BATCH = 32;

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

export const createOtpChallenge = internalMutation({
  args: {
    challengeHash: v.string(),
    emailHash: v.string(),
    purpose: v.literal("sign-in"),
    otpHash: v.optional(v.string()),
    maxAttempts: v.number(),
    nowMs: v.number(),
    expiresAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const expiredRows = await ctx.db
      .query("authOtpChallenges")
      .withIndex("by_expires_at", (q) => q.lte("expiresAt", args.nowMs))
      .take(OTP_CHALLENGE_PRUNE_BATCH);
    for (const row of expiredRows) {
      await ctx.db.delete(convexId(row));
    }

    await ctx.db.insert("authOtpChallenges", {
      challengeHash: args.challengeHash,
      emailHash: args.emailHash,
      purpose: args.purpose,
      ...(args.otpHash !== undefined ? { otpHash: args.otpHash } : {}),
      attempts: 0,
      maxAttempts: args.maxAttempts,
      createdAt: args.nowMs,
      expiresAt: args.expiresAt,
    });
    return null;
  },
});

export const verifyOtpChallenge = internalMutation({
  args: {
    challengeHash: v.string(),
    emailHash: v.string(),
    purpose: v.literal("sign-in"),
    otpHash: v.string(),
    nowMs: v.number(),
  },
  returns: v.object({
    status: v.union(
      v.literal("verified"),
      v.literal("invalid"),
      v.literal("expired"),
      v.literal("locked"),
    ),
  }),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("authOtpChallenges")
      .withIndex("by_challenge_hash", (q) => q.eq("challengeHash", args.challengeHash))
      .unique();

    const expiredRows = await ctx.db
      .query("authOtpChallenges")
      .withIndex("by_expires_at", (q) => q.lte("expiresAt", args.nowMs))
      .take(OTP_CHALLENGE_PRUNE_BATCH);
    for (const row of expiredRows) {
      if (!existing || convexId(row) !== convexId(existing)) {
        await ctx.db.delete(convexId(row));
      }
    }

    if (!existing || existing.purpose !== args.purpose || existing.emailHash !== args.emailHash) {
      return { status: "invalid" as const };
    }
    if (existing.expiresAt <= args.nowMs) {
      await ctx.db.delete(convexId(existing));
      return { status: "expired" as const };
    }
    if (existing.attempts >= existing.maxAttempts) {
      return { status: "locked" as const };
    }
    if (!existing.otpHash || !constantTimeEqual(existing.otpHash, args.otpHash)) {
      await ctx.db.patch(convexId(existing), { attempts: existing.attempts + 1 });
      return { status: "invalid" as const };
    }

    await ctx.db.delete(convexId(existing));
    return { status: "verified" as const };
  },
});

export const consumeRateLimit = internalMutation({
  args: {
    buckets: v.array(rateLimitBucketValidator),
    nowMs: v.number(),
  },
  returns: v.object({
    allowed: v.boolean(),
    retryAfterMs: v.number(),
  }),
  handler: async (ctx, args) => {
    const expiredRows = await ctx.db
      .query("authRateLimits")
      .withIndex("by_expires_at", (q) => q.lte("expiresAt", args.nowMs))
      .take(RATE_LIMIT_PRUNE_BATCH);
    for (const row of expiredRows) {
      await ctx.db.delete(convexId(row));
    }

    const loaded = await Promise.all(
      args.buckets.map(async (bucket) => {
        const existing = await ctx.db
          .query("authRateLimits")
          .withIndex("by_bucket_key", (q) => q.eq("bucketKey", bucket.bucketKey))
          .unique();
        const cutoff = args.nowMs - bucket.windowMs;
        const active = (existing?.timestamps ?? []).filter((timestamp) => timestamp > cutoff);
        return { bucket, existing, active };
      }),
    );

    let maxRetryAfterMs = 0;
    for (const { bucket, active } of loaded) {
      if (active.length >= bucket.maxRequests) {
        const oldest = active[0] ?? args.nowMs;
        const retryAfterMs = Math.max(1000, oldest + bucket.windowMs - args.nowMs);
        if (retryAfterMs > maxRetryAfterMs) {
          maxRetryAfterMs = retryAfterMs;
        }
      }
    }

    if (maxRetryAfterMs > 0) {
      for (const { existing, active } of loaded) {
        if (!existing) continue;
        if (active.length === 0) {
          await ctx.db.delete(convexId(existing));
        } else if (active.length !== existing.timestamps.length) {
          await ctx.db.patch(convexId(existing), { timestamps: active, updatedAt: args.nowMs });
        }
      }
      return { allowed: false, retryAfterMs: maxRetryAfterMs };
    }

    for (const { bucket, existing, active } of loaded) {
      const next = [...active, args.nowMs];
      const expiresAt = args.nowMs + bucket.windowMs;
      if (existing) {
        await ctx.db.patch(convexId(existing), {
          timestamps: next,
          updatedAt: args.nowMs,
          expiresAt,
        });
      } else {
        await ctx.db.insert("authRateLimits", {
          bucketKey: bucket.bucketKey,
          timestamps: next,
          updatedAt: args.nowMs,
          expiresAt,
        });
      }
    }
    return { allowed: true, retryAfterMs: 0 };
  },
});

export const releaseRateLimit = internalMutation({
  args: {
    bucketKeys: v.array(v.string()),
    timestampMs: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    for (const bucketKey of args.bucketKeys) {
      const existing = await ctx.db
        .query("authRateLimits")
        .withIndex("by_bucket_key", (q) => q.eq("bucketKey", bucketKey))
        .unique();
      if (!existing) continue;
      const index = existing.timestamps.lastIndexOf(args.timestampMs);
      if (index === -1) continue;
      const next = [
        ...existing.timestamps.slice(0, index),
        ...existing.timestamps.slice(index + 1),
      ];
      if (next.length === 0) {
        await ctx.db.delete(convexId(existing));
      } else {
        await ctx.db.patch(convexId(existing), { timestamps: next, updatedAt: Date.now() });
      }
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
