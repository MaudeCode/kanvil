import { getAuthUserId } from "@convex-dev/auth/server";
import { components } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { readCommunityAuthConfig } from "./authEnv";
import {
  convexId,
  generatePublicHandle,
  sanitizeAvatarUrl,
  sanitizePublicDisplayName,
} from "./participantsHelpers";
import {
  COMMUNITY_RATE_LIMIT_DEFAULTS,
  canManageBoard,
  communityError,
  isActorSuspendedOnBoard,
  isParticipationEnabled,
  type CommunityAuditAction,
  type CommunityRateLimitScope,
  type ParticipationKind,
} from "./policy";
import { redactSensitiveText } from "./redaction";

export type CommunityDbCtx = QueryCtx | MutationCtx;

export interface GuestActor {
  readonly authenticated: false;
  readonly suspended: false;
  readonly emailVerified: false;
  readonly isOwner: false;
  readonly rawIsOwner: false;
  readonly maintainerBoardIds: ReadonlySet<string>;
  readonly rawMaintainerBoardIds: ReadonlySet<string>;
  readonly suspendedBoardIds: ReadonlySet<string>;
  readonly participant: null;
}

export interface AuthenticatedActor {
  readonly authenticated: true;
  readonly authUserId: string;
  readonly emailVerified: boolean;
  readonly authName: string | null;
  readonly authImage: string | null;
  readonly suspended: boolean;
  readonly isOwner: boolean;
  readonly rawIsOwner: boolean;
  readonly maintainerBoardIds: ReadonlySet<string>;
  readonly rawMaintainerBoardIds: ReadonlySet<string>;
  readonly suspendedBoardIds: ReadonlySet<string>;
  readonly participant: Doc<"participants"> | null;
}

export type ResolvedActor = GuestActor | AuthenticatedActor;

export interface EffectiveWriteLimits {
  readonly accountWriteLimitMax: number;
  readonly accountWriteLimitWindowMs: number;
  readonly boardWriteLimitMax: number;
  readonly boardWriteLimitWindowMs: number;
  readonly bootstrappedAt?: number;
}

const WRITE_RATE_LIMIT_PRUNE_BATCH = 32;

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function getInstallationConfig(
  ctx: CommunityDbCtx,
): Promise<Doc<"installationConfig"> | null> {
  return await ctx.db
    .query("installationConfig")
    .withIndex("by_key", (q) => q.eq("key", "singleton"))
    .unique();
}

export async function getEffectiveWriteLimits(ctx: CommunityDbCtx): Promise<EffectiveWriteLimits> {
  const config = await getInstallationConfig(ctx);
  return {
    accountWriteLimitMax:
      config?.accountWriteLimitMax ?? COMMUNITY_RATE_LIMIT_DEFAULTS.accountWriteLimitMax,
    accountWriteLimitWindowMs:
      config?.accountWriteLimitWindowMs ?? COMMUNITY_RATE_LIMIT_DEFAULTS.accountWriteLimitWindowMs,
    boardWriteLimitMax:
      config?.boardWriteLimitMax ?? COMMUNITY_RATE_LIMIT_DEFAULTS.boardWriteLimitMax,
    boardWriteLimitWindowMs:
      config?.boardWriteLimitWindowMs ?? COMMUNITY_RATE_LIMIT_DEFAULTS.boardWriteLimitWindowMs,
    ...(config?.bootstrappedAt !== undefined ? { bootstrappedAt: config.bootstrappedAt } : {}),
  };
}

export async function getBootstrapAvailability(
  ctx: CommunityDbCtx,
  nowMs = Date.now(),
): Promise<{
  readonly hasOwner: boolean;
  readonly bootstrappedAt?: number;
  readonly bootstrapArmed: boolean;
  readonly hasActiveToken: boolean;
  readonly tokenExpiresAt?: number;
}> {
  const [owners, config] = await Promise.all([
    ctx.db
      .query("installationRoles")
      .withIndex("by_role", (q) => q.eq("role", "owner"))
      .take(1),
    getInstallationConfig(ctx),
  ]);
  const hasOwner = owners.length > 0 || config?.bootstrappedAt !== undefined;
  if (hasOwner) {
    return {
      hasOwner: true,
      ...(config?.bootstrappedAt !== undefined ? { bootstrappedAt: config.bootstrappedAt } : {}),
      bootstrapArmed: false,
      hasActiveToken: false,
    };
  }
  const hasActiveToken =
    typeof config?.bootstrapTokenHash === "string" &&
    config.bootstrapTokenHash.length > 0 &&
    config.bootstrapTokenUsedAt === undefined &&
    (config.bootstrapTokenExpiresAt === undefined || config.bootstrapTokenExpiresAt > nowMs);
  const envConfigured = readCommunityAuthConfig().bootstrapToken !== null;
  return {
    hasOwner: false,
    bootstrapArmed: hasActiveToken || envConfigured,
    hasActiveToken,
    ...(hasActiveToken && config?.bootstrapTokenExpiresAt !== undefined
      ? { tokenExpiresAt: config.bootstrapTokenExpiresAt }
      : {}),
  };
}

function guestActor(): GuestActor {
  return {
    authenticated: false,
    suspended: false,
    emailVerified: false,
    isOwner: false,
    rawIsOwner: false,
    maintainerBoardIds: new Set<string>(),
    rawMaintainerBoardIds: new Set<string>(),
    suspendedBoardIds: new Set<string>(),
    participant: null,
  };
}

async function loadAuthenticatedActorState(
  ctx: CommunityDbCtx,
  authUserId: string,
  meta: {
    readonly emailVerified: boolean;
    readonly authName: string | null;
    readonly authImage: string | null;
  },
): Promise<AuthenticatedActor> {
  const [participant, ownerRoles, grants, boardSuspensions] = await Promise.all([
    ctx.db
      .query("participants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
      .unique(),
    ctx.db
      .query("installationRoles")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
      .collect(),
    ctx.db
      .query("boardGrants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
      .collect(),
    ctx.db
      .query("boardSuspensions")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
      .collect(),
  ]);

  const suspended = participant?.suspendedAt !== undefined;
  const rawIsOwner = ownerRoles.some((entry) => entry.role === "owner");
  const isOwner = suspended ? false : rawIsOwner;
  const suspendedBoardIds = isOwner
    ? new Set<string>()
    : new Set<string>(boardSuspensions.map((entry) => entry.boardId));
  const rawMaintainerBoardIds = new Set<string>(
    grants.filter((entry) => entry.role === "maintainer").map((entry) => entry.boardId),
  );
  const maintainerBoardIds = suspended
    ? new Set<string>()
    : new Set<string>(
        [...rawMaintainerBoardIds].filter((boardId) => !suspendedBoardIds.has(boardId)),
      );

  return {
    authenticated: true,
    authUserId,
    emailVerified: meta.emailVerified,
    authName: meta.authName ?? participant?.displayName ?? null,
    authImage: meta.authImage ?? participant?.avatarUrl ?? null,
    suspended,
    isOwner,
    rawIsOwner,
    maintainerBoardIds,
    rawMaintainerBoardIds,
    suspendedBoardIds,
    participant,
  };
}

// Single authoritative actor resolver. Always reads live Convex Auth session, participant
// suspension, board-scoped suspensions, installation owner roles, and board-scoped grants.
export async function resolveActor(ctx: CommunityDbCtx): Promise<ResolvedActor> {
  const authUserId = await getAuthUserId(ctx, components.auth);
  if (!authUserId) {
    return guestActor();
  }
  const participantId = ctx.db.normalizeId("participants", authUserId);
  const participant = participantId
    ? await ctx.db.get(participantId)
    : await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
        .unique();
  return await loadAuthenticatedActorState(ctx, authUserId, {
    emailVerified: participant?.emailVerified ?? false,
    authName: participant?.displayName ?? null,
    authImage: participant?.avatarUrl ?? null,
  });
}

// Shared resolver for HTTP actions that already verified the session user ID.
export async function resolveActorByAuthUserId(
  ctx: CommunityDbCtx,
  authUserId: string | null | undefined,
): Promise<ResolvedActor> {
  if (!authUserId) {
    return guestActor();
  }
  return await loadAuthenticatedActorState(ctx, authUserId, {
    emailVerified: true,
    authName: null,
    authImage: null,
  });
}

export async function requireAuthenticatedActor(ctx: CommunityDbCtx): Promise<AuthenticatedActor> {
  const actor = await resolveActor(ctx);
  if (!actor.authenticated) {
    throw communityError("unauthenticated", "Sign in to perform this action.");
  }
  if (actor.suspended) {
    throw communityError("account_suspended", "This account is suspended.");
  }
  return actor;
}

export async function requireVerifiedActor(ctx: CommunityDbCtx): Promise<AuthenticatedActor> {
  const actor = await requireAuthenticatedActor(ctx);
  if (!actor.emailVerified) {
    throw communityError("email_not_verified", "A verified email address is required.");
  }
  return actor;
}

export async function requireOwner(ctx: CommunityDbCtx): Promise<AuthenticatedActor> {
  const actor = await requireAuthenticatedActor(ctx);
  if (!actor.isOwner) {
    throw communityError("forbidden", "Owner access is required.");
  }
  return actor;
}

export async function requireRestrictedViewer(ctx: CommunityDbCtx): Promise<AuthenticatedActor> {
  const actor = await requireAuthenticatedActor(ctx);
  if (!actor.isOwner && actor.maintainerBoardIds.size === 0) {
    throw communityError("forbidden", "Management access is required.");
  }
  return actor;
}

export async function resolveExistingBoard(
  ctx: CommunityDbCtx,
  rawBoardId: string,
): Promise<Doc<"boards">> {
  const boardId = ctx.db.normalizeId("boards", rawBoardId);
  if (!boardId) {
    throw communityError("not_found", "Board not found.");
  }
  const board = await ctx.db.get(boardId);
  if (!board) {
    throw communityError("not_found", "Board not found.");
  }
  return board;
}

export async function requireBoardManager(
  ctx: CommunityDbCtx,
  rawBoardId: string,
): Promise<{ readonly actor: AuthenticatedActor; readonly board: Doc<"boards"> }> {
  const actor = await requireAuthenticatedActor(ctx);
  const board = await resolveExistingBoard(ctx, rawBoardId);
  if (!canManageBoard(actor, convexId(board))) {
    throw communityError("forbidden", "Board maintainer or owner access is required.");
  }
  return { actor, board };
}

export function assertNotSuspendedOnBoard(actor: AuthenticatedActor, boardId: string): void {
  if (isActorSuspendedOnBoard(actor, boardId)) {
    throw communityError("account_suspended", "This account is suspended on this board.");
  }
}

export async function requireBoardParticipation(
  ctx: CommunityDbCtx,
  rawBoardId: string,
  kind: ParticipationKind,
): Promise<{ readonly actor: AuthenticatedActor; readonly board: Doc<"boards"> }> {
  const actor = await requireAuthenticatedActor(ctx);
  const board = await resolveExistingBoard(ctx, rawBoardId);
  const boardId = convexId(board);
  assertNotSuspendedOnBoard(actor, boardId);
  if (board.published === false || board.archived === true) {
    if (!canManageBoard(actor, boardId)) {
      throw communityError("not_found", "Board not found.");
    }
    throw communityError("participation_disabled", "Participation is closed on this board.");
  }
  if (!isParticipationEnabled(board, kind)) {
    throw communityError("participation_disabled", "Participation is disabled on this board.");
  }
  return { actor, board };
}

export async function ensureParticipantRecord(
  ctx: MutationCtx,
  actor: AuthenticatedActor,
  nowMs = Date.now(),
): Promise<Doc<"participants">> {
  if (actor.participant) return actor.participant;
  const avatarUrl = sanitizeAvatarUrl(actor.authImage);
  const id = await ctx.db.insert("participants", {
    authUserId: actor.authUserId,
    handle: generatePublicHandle(),
    displayName: sanitizePublicDisplayName(actor.authName),
    ...(avatarUrl ? { avatarUrl } : {}),
    emailLinkEnabled: false,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  const created = await ctx.db.get(id);
  if (!created) {
    throw communityError("not_found", "Participant profile could not be created.");
  }
  return created;
}

export async function countActiveOwnersExcluding(
  ctx: CommunityDbCtx,
  excludedAuthUserId: string,
): Promise<number> {
  const owners = await ctx.db
    .query("installationRoles")
    .withIndex("by_role", (q) => q.eq("role", "owner"))
    .collect();
  let remaining = 0;
  for (const owner of owners) {
    if (owner.authUserId === excludedAuthUserId) continue;
    const participant = await ctx.db
      .query("participants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", owner.authUserId))
      .unique();
    if (participant?.suspendedAt === undefined) {
      remaining += 1;
    }
  }
  return remaining;
}

export interface WriteRateLimitBucket {
  readonly scope: CommunityRateLimitScope;
  readonly bucketKey: string;
  readonly maxRequests: number;
  readonly windowMs: number;
}

// Single atomic sliding-window rate limiter shared by general writes, abuse reporting, and submission/comment bursts.
export async function enforceSlidingRateLimits(
  ctx: MutationCtx,
  buckets: readonly WriteRateLimitBucket[],
  options: { readonly nowMs?: number; readonly message?: string } = {},
): Promise<readonly number[]> {
  const nowMs = options.nowMs ?? Date.now();
  const expiredRows = await ctx.db
    .query("writeRateLimits")
    .withIndex("by_expires_at", (q) => q.lte("expiresAt", nowMs))
    .take(WRITE_RATE_LIMIT_PRUNE_BATCH);
  for (const row of expiredRows) {
    await ctx.db.delete(convexId(row));
  }

  const loaded = await Promise.all(
    buckets.map(async (bucket) => {
      const existing = await ctx.db
        .query("writeRateLimits")
        .withIndex("by_bucket_key", (q) => q.eq("bucketKey", bucket.bucketKey))
        .unique();
      const cutoff = nowMs - bucket.windowMs;
      const active = (existing?.timestamps ?? []).filter((timestamp) => timestamp > cutoff);
      return { bucket, existing, active };
    }),
  );

  let maxRetryAfterMs = 0;
  let limitingScope: CommunityRateLimitScope = "account";
  for (const { bucket, active } of loaded) {
    if (active.length >= bucket.maxRequests) {
      const oldest = active[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, oldest + bucket.windowMs - nowMs);
      if (retryAfterMs > maxRetryAfterMs) {
        maxRetryAfterMs = retryAfterMs;
        limitingScope = bucket.scope;
      }
    }
  }

  if (maxRetryAfterMs > 0) {
    throw communityError(
      "rate_limited",
      options.message ?? "Write limit reached. Wait before retrying.",
      {
        retryAfterMs: maxRetryAfterMs,
        scope: limitingScope,
      },
    );
  }

  const nextCounts: number[] = [];
  for (const { bucket, existing, active } of loaded) {
    const next = [...active, nowMs];
    nextCounts.push(next.length);
    const expiresAt = nowMs + bucket.windowMs;
    if (existing) {
      await ctx.db.patch(convexId(existing), {
        timestamps: next,
        updatedAt: nowMs,
        expiresAt,
      });
    } else {
      await ctx.db.insert("writeRateLimits", {
        bucketKey: bucket.bucketKey,
        timestamps: next,
        updatedAt: nowMs,
        expiresAt,
      });
    }
  }
  return nextCounts;
}

// Single atomic sliding-window per-account and per-board write rate limiter.
// Runs inside the mutation transaction and throws structured retry timing when exceeded.
export async function enforceWriteRateLimit(
  ctx: MutationCtx,
  options: {
    readonly actor: AuthenticatedActor;
    readonly board?: Doc<"boards"> | undefined;
    readonly nowMs?: number;
  },
): Promise<void> {
  const nowMs = options.nowMs ?? Date.now();
  const limits = await getEffectiveWriteLimits(ctx);

  const buckets: WriteRateLimitBucket[] = [
    {
      scope: "account",
      bucketKey: `write:account:${options.actor.authUserId}`,
      maxRequests: limits.accountWriteLimitMax,
      windowMs: limits.accountWriteLimitWindowMs,
    },
  ];
  if (options.board) {
    buckets.push({
      scope: "board",
      bucketKey: `write:board:${convexId(options.board)}`,
      maxRequests: options.board.writeLimitMax ?? limits.boardWriteLimitMax,
      windowMs: options.board.writeLimitWindowMs ?? limits.boardWriteLimitWindowMs,
    });
  }

  await enforceSlidingRateLimits(ctx, buckets, { nowMs });
}

export async function recordAuditLog(
  ctx: MutationCtx,
  entry: {
    readonly action: CommunityAuditAction;
    readonly actor?: AuthenticatedActor | null;
    readonly actorParticipant?: Doc<"participants"> | null;
    readonly targetAuthUserId?: string | undefined;
    readonly targetHandle?: string | undefined;
    readonly targetDisplayName?: string | undefined;
    readonly boardId?: Id<"boards"> | undefined;
    readonly boardSlug?: string | undefined;
    readonly boardName?: string | undefined;
    readonly summary: string;
    readonly metadata?: Record<string, unknown> | undefined;
    readonly nowMs?: number;
  },
): Promise<void> {
  const actorParticipant = entry.actorParticipant ?? entry.actor?.participant ?? null;
  const serializedMetadata = entry.metadata
    ? redactSensitiveText(JSON.stringify(entry.metadata))
    : undefined;
  await ctx.db.insert("auditLogs", {
    action: entry.action,
    ...(entry.actor ? { actorAuthUserId: entry.actor.authUserId } : {}),
    ...(actorParticipant?.handle ? { actorHandle: actorParticipant.handle } : {}),
    ...(actorParticipant?.displayName ? { actorDisplayName: actorParticipant.displayName } : {}),
    ...(entry.targetAuthUserId ? { targetAuthUserId: entry.targetAuthUserId } : {}),
    ...(entry.targetHandle ? { targetHandle: entry.targetHandle } : {}),
    ...(entry.targetDisplayName ? { targetDisplayName: entry.targetDisplayName } : {}),
    ...(entry.boardId ? { boardId: entry.boardId } : {}),
    ...(entry.boardSlug ? { boardSlug: entry.boardSlug } : {}),
    ...(entry.boardName ? { boardName: entry.boardName } : {}),
    summary: redactSensitiveText(entry.summary).slice(0, 280),
    ...(serializedMetadata ? { metadata: serializedMetadata } : {}),
    createdAt: entry.nowMs ?? Date.now(),
  });
}
