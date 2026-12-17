import { v } from "convex/values";
import { z } from "zod";
import { components } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { readCommunityAuthConfig } from "./authEnv";
import {
  constantTimeEqualHex,
  countActiveOwnersExcluding,
  enforceWriteRateLimit,
  ensureParticipantRecord,
  getBootstrapAvailability,
  getEffectiveWriteLimits,
  getInstallationConfig,
  recordAuditLog,
  requireBoardManager,
  requireOwner,
  requireRestrictedViewer,
  requireVerifiedActor,
  resolveActor,
  resolveExistingBoard,
  sha256Hex,
  type AuthenticatedActor,
} from "./authz";
import { boardVotingModeValidator } from "./exampleContent";
import {
  COMMUNITY_BOOTSTRAP_TOKEN_TTL_BOUNDS,
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_QUERY_LIMITS,
  COMMUNITY_RATE_LIMIT_BOUNDS,
  COMMUNITY_RATE_LIMIT_DEFAULTS,
  assertBoardVersion,
  canManageBoard,
  communityAuditActionValidator,
  communityAuditActions,
  communityError,
  getBoardVotingMode,
  getRawItemUpvotes,
  mergeDescendingByCreatedAt,
  resolveNextVotingPolicy,
  validateBoardAccentColor,
  validateBoardCategories,
  validateBoardSlug,
  validateBoundedText,
  validateRateLimitNumber,
  validateSafeBrandMarkUrl,
  type CommunityAuditAction,
} from "./policy";
import { convexId } from "./participantsHelpers";

const betterAuthUserVerifiedSchema = z
  .object({
    emailVerified: z.boolean().optional(),
  })
  .nullable();

function generateRandomBootstrapToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

const managedMaintainerValidator = v.object({
  handle: v.string(),
  displayName: v.string(),
  suspended: v.boolean(),
  grantedAt: v.number(),
});

const managedBoardValidator = v.object({
  id: v.string(),
  slug: v.string(),
  name: v.string(),
  summary: v.string(),
  brandMarkUrl: v.optional(v.string()),
  accentColor: v.optional(v.string()),
  categories: v.array(v.string()),
  published: v.boolean(),
  archived: v.boolean(),
  submissionsEnabled: v.boolean(),
  discussionsEnabled: v.boolean(),
  votingEnabled: v.boolean(),
  votingMode: boardVotingModeValidator,
  writeLimitMax: v.optional(v.number()),
  writeLimitWindowMs: v.optional(v.number()),
  version: v.number(),
  maintainers: v.array(managedMaintainerValidator),
});

const managedParticipantValidator = v.object({
  handle: v.string(),
  displayName: v.string(),
  suspended: v.boolean(),
  suspendedReason: v.optional(v.string()),
  isOwner: v.boolean(),
  maintainerBoardIds: v.array(v.string()),
});

const auditLogEntryValidator = v.object({
  id: v.string(),
  action: v.string(),
  actorHandle: v.optional(v.string()),
  actorDisplayName: v.optional(v.string()),
  targetHandle: v.optional(v.string()),
  targetDisplayName: v.optional(v.string()),
  boardId: v.optional(v.string()),
  boardSlug: v.optional(v.string()),
  boardName: v.optional(v.string()),
  summary: v.string(),
  metadata: v.optional(v.string()),
  createdAt: v.number(),
});

function toAuditLogEntry(entry: Doc<"auditLogs">) {
  return {
    id: convexId(entry),
    action: entry.action,
    ...(entry.actorHandle ? { actorHandle: entry.actorHandle } : {}),
    ...(entry.actorDisplayName ? { actorDisplayName: entry.actorDisplayName } : {}),
    ...(entry.targetHandle ? { targetHandle: entry.targetHandle } : {}),
    ...(entry.targetDisplayName ? { targetDisplayName: entry.targetDisplayName } : {}),
    ...(entry.boardId ? { boardId: entry.boardId } : {}),
    ...(entry.boardSlug ? { boardSlug: entry.boardSlug } : {}),
    ...(entry.boardName ? { boardName: entry.boardName } : {}),
    summary: entry.summary,
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
    createdAt: entry.createdAt,
  };
}

function isRowBeforeCursor(
  row: { readonly _id: string; readonly createdAt: number },
  beforeCreatedAt: number | undefined,
  beforeId: string | undefined,
): boolean {
  if (beforeCreatedAt === undefined) return true;
  if (row.createdAt < beforeCreatedAt) return true;
  if (row.createdAt > beforeCreatedAt) return false;
  return beforeId !== undefined && convexId(row) < beforeId;
}

async function queryParticipantsPage(
  ctx: QueryCtx,
  options: {
    readonly limit: number;
    readonly beforeCreatedAt?: number | undefined;
    readonly beforeId?: string | undefined;
  },
) {
  const { limit, beforeCreatedAt, beforeId } = options;
  const fetchSize = limit + (beforeId !== undefined ? 32 : 1);
  const rows = await ctx.db
    .query("participants")
    .withIndex("by_created_at", (q) => {
      if (beforeCreatedAt === undefined) return q;
      return beforeId !== undefined
        ? q.lte("createdAt", beforeCreatedAt)
        : q.lt("createdAt", beforeCreatedAt);
    })
    .order("desc")
    .take(fetchSize);

  const ordered = mergeDescendingByCreatedAt([rows], rows.length).filter((row) =>
    isRowBeforeCursor(row, beforeCreatedAt, beforeId),
  );
  const hasMore = ordered.length > limit;
  const page = ordered.slice(0, limit);
  const last = page[page.length - 1];
  return {
    page,
    hasMore,
    ...(hasMore && last
      ? { nextBeforeCreatedAt: last.createdAt, nextBeforeId: convexId(last) }
      : {}),
  };
}

async function queryAuditLogsForBoard(
  ctx: QueryCtx,
  boardId: Id<"boards">,
  action: CommunityAuditAction | null,
  limit: number,
  beforeCreatedAt: number | undefined,
  beforeId: string | undefined,
): Promise<Doc<"auditLogs">[]> {
  if (action) {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_board_action_and_created_at", (q) => {
        const scoped = q.eq("boardId", boardId).eq("action", action);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc")
      .take(limit);
  }
  return await ctx.db
    .query("auditLogs")
    .withIndex("by_board_and_created_at", (q) => {
      const scoped = q.eq("boardId", boardId);
      if (beforeCreatedAt === undefined) return scoped;
      return beforeId !== undefined
        ? scoped.lte("createdAt", beforeCreatedAt)
        : scoped.lt("createdAt", beforeCreatedAt);
    })
    .order("desc")
    .take(limit);
}

// Applies permission, board, and action filters via indexes BEFORE bounding the result count,
// so activity on unrelated boards can never crowd out a maintainer's or filtered board's audit trail.
async function queryScopedAuditLogs(
  ctx: QueryCtx,
  options: {
    readonly actor: AuthenticatedActor;
    readonly scopedBoardId?: Id<"boards"> | undefined;
    readonly action?: CommunityAuditAction | null | undefined;
    readonly limit: number;
    readonly beforeCreatedAt?: number | undefined;
    readonly beforeId?: string | undefined;
  },
) {
  const { actor, scopedBoardId, action = null, limit, beforeCreatedAt, beforeId } = options;
  const fetchSize = limit + (beforeId !== undefined ? 32 : 1);
  let rows: Doc<"auditLogs">[];

  if (scopedBoardId) {
    rows = await queryAuditLogsForBoard(
      ctx,
      scopedBoardId,
      action,
      fetchSize,
      beforeCreatedAt,
      beforeId,
    );
  } else if (actor.isOwner) {
    if (action) {
      rows = await ctx.db
        .query("auditLogs")
        .withIndex("by_action_and_created_at", (q) => {
          const scoped = q.eq("action", action);
          if (beforeCreatedAt === undefined) return scoped;
          return beforeId !== undefined
            ? scoped.lte("createdAt", beforeCreatedAt)
            : scoped.lt("createdAt", beforeCreatedAt);
        })
        .order("desc")
        .take(fetchSize);
    } else {
      rows = await ctx.db
        .query("auditLogs")
        .withIndex("by_created_at", (q) => {
          if (beforeCreatedAt === undefined) return q;
          return beforeId !== undefined
            ? q.lte("createdAt", beforeCreatedAt)
            : q.lt("createdAt", beforeCreatedAt);
        })
        .order("desc")
        .take(fetchSize);
    }
  } else {
    const grantedBoardIds = [...actor.maintainerBoardIds]
      .map((rawId) => ctx.db.normalizeId("boards", rawId))
      .filter((id): id is Id<"boards"> => id !== null);
    const perBoard = await Promise.all(
      grantedBoardIds.map((boardId) =>
        queryAuditLogsForBoard(ctx, boardId, action, fetchSize, beforeCreatedAt, beforeId),
      ),
    );
    rows = mergeDescendingByCreatedAt(perBoard, fetchSize);
  }

  const ordered = mergeDescendingByCreatedAt([rows], rows.length).filter((row) =>
    isRowBeforeCursor(row, beforeCreatedAt, beforeId),
  );
  const hasMore = ordered.length > limit;
  const page = ordered.slice(0, limit);
  const last = page[page.length - 1];
  return {
    entries: page.map(toAuditLogEntry),
    hasMore,
    ...(hasMore && last
      ? { nextBeforeCreatedAt: last.createdAt, nextBeforeId: convexId(last) }
      : {}),
  };
}

// Operator-only internal mutation callable via `npx convex run access:issueBootstrapToken`
// on both managed Convex Cloud and self-hosted Convex deployments.
export const issueBootstrapToken = internalMutation({
  args: {
    ttlMinutes: v.optional(v.number()),
  },
  returns: v.object({
    token: v.string(),
    expiresAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const availability = await getBootstrapAvailability(ctx, now);
    if (availability.hasOwner) {
      throw communityError("bootstrap_already_completed", "An installation owner already exists.");
    }
    const ttlMinutes =
      args.ttlMinutes !== undefined
        ? validateRateLimitNumber(args.ttlMinutes, {
            field: "ttlMinutes",
            min: COMMUNITY_BOOTSTRAP_TOKEN_TTL_BOUNDS.minMinutes,
            max: COMMUNITY_BOOTSTRAP_TOKEN_TTL_BOUNDS.maxMinutes,
          })
        : COMMUNITY_BOOTSTRAP_TOKEN_TTL_BOUNDS.defaultMinutes;

    const token = generateRandomBootstrapToken();
    const tokenHash = await sha256Hex(token);
    const expiresAt = now + ttlMinutes * 60_000;
    const existing = await getInstallationConfig(ctx);

    if (existing) {
      await ctx.db.patch(convexId(existing), {
        bootstrapTokenHash: tokenHash,
        bootstrapTokenIssuedAt: now,
        bootstrapTokenExpiresAt: expiresAt,
        updatedAt: now,
      });
    } else {
      await ctx.db.insert("installationConfig", {
        key: "singleton",
        bootstrapTokenHash: tokenHash,
        bootstrapTokenIssuedAt: now,
        bootstrapTokenExpiresAt: expiresAt,
        accountWriteLimitMax: COMMUNITY_RATE_LIMIT_DEFAULTS.accountWriteLimitMax,
        accountWriteLimitWindowMs: COMMUNITY_RATE_LIMIT_DEFAULTS.accountWriteLimitWindowMs,
        boardWriteLimitMax: COMMUNITY_RATE_LIMIT_DEFAULTS.boardWriteLimitMax,
        boardWriteLimitWindowMs: COMMUNITY_RATE_LIMIT_DEFAULTS.boardWriteLimitWindowMs,
        updatedAt: now,
      });
    }

    await recordAuditLog(ctx, {
      action: "bootstrap_token.issue",
      summary: "Operator issued a one-use owner bootstrap token",
      metadata: { ttlMinutes, expiresAt },
      nowMs: now,
    });

    return { token, expiresAt };
  },
});

export const bootstrapStatus = internalQuery({
  args: {},
  returns: v.object({
    hasOwner: v.boolean(),
    ownerCount: v.number(),
    bootstrappedAt: v.optional(v.number()),
    hasActiveToken: v.boolean(),
    tokenExpiresAt: v.optional(v.number()),
  }),
  handler: async (ctx) => {
    const [owners, availability] = await Promise.all([
      ctx.db
        .query("installationRoles")
        .withIndex("by_role", (q) => q.eq("role", "owner"))
        .collect(),
      getBootstrapAvailability(ctx),
    ]);
    return {
      hasOwner: availability.hasOwner,
      ownerCount: owners.length,
      ...(availability.bootstrappedAt !== undefined
        ? { bootstrappedAt: availability.bootstrappedAt }
        : {}),
      hasActiveToken: availability.hasActiveToken,
      ...(availability.tokenExpiresAt !== undefined
        ? { tokenExpiresAt: availability.tokenExpiresAt }
        : {}),
    };
  },
});

// Operator-only deployment check: reports non-secret auth, origin, callback, and bootstrap state.
export const deploymentCheck = internalQuery({
  args: {},
  returns: v.object({
    ok: v.boolean(),
    issues: v.array(v.string()),
    siteUrl: v.union(v.string(), v.null()),
    convexSiteUrl: v.union(v.string(), v.null()),
    trustedOrigins: v.array(v.string()),
    methods: v.object({
      providers: v.array(v.union(v.literal("github"), v.literal("google"))),
      emailCode: v.boolean(),
    }),
    callbacks: v.object({
      github: v.union(v.string(), v.null()),
      google: v.union(v.string(), v.null()),
    }),
    hasOwner: v.boolean(),
    bootstrapArmed: v.boolean(),
    boardCount: v.number(),
  }),
  handler: async (ctx) => {
    const config = readCommunityAuthConfig();
    const [availability, boards] = await Promise.all([
      getBootstrapAvailability(ctx),
      ctx.db.query("boards").take(COMMUNITY_QUERY_LIMITS.maxBoards),
    ]);
    return {
      ok: config.issues.length === 0,
      issues: [...config.issues],
      siteUrl: config.siteUrlConfigured ? config.siteUrl : null,
      convexSiteUrl: config.convexSiteUrlConfigured ? config.convexSiteUrl : null,
      trustedOrigins: [...config.trustedOrigins],
      methods: {
        providers: config.methods.providers.map((provider) => provider.id),
        emailCode: config.methods.emailCode,
      },
      callbacks: {
        github: config.callbacks.github,
        google: config.callbacks.google,
      },
      hasOwner: availability.hasOwner,
      bootstrapArmed: availability.bootstrapArmed,
      boardCount: boards.length,
    };
  },
});

export const bootstrapState = query({
  args: {},
  returns: v.object({
    hasOwner: v.boolean(),
    canClaimBootstrap: v.boolean(),
  }),
  handler: async (ctx) => {
    const [actor, availability] = await Promise.all([
      resolveActor(ctx),
      getBootstrapAvailability(ctx),
    ]);
    return {
      hasOwner: availability.hasOwner,
      canClaimBootstrap:
        actor.authenticated &&
        !actor.suspended &&
        actor.emailVerified &&
        !availability.hasOwner &&
        availability.bootstrapArmed,
    };
  },
});

// One-use, operator-controlled bootstrap for a verified owner.
// Convex serializable transactions ensure concurrent claims yield at most one owner.
export const claimOwnerBootstrap = mutation({
  args: {
    token: v.string(),
  },
  returns: v.object({
    role: v.literal("owner"),
    bootstrappedAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireVerifiedActor(ctx);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });
    const trimmedToken = validateBoundedText(args.token, {
      field: "token",
      min: COMMUNITY_INPUT_LIMITS.bootstrapTokenMin,
      max: COMMUNITY_INPUT_LIMITS.bootstrapTokenMax,
    });

    const [existingOwners, config] = await Promise.all([
      ctx.db
        .query("installationRoles")
        .withIndex("by_role", (q) => q.eq("role", "owner"))
        .take(1),
      getInstallationConfig(ctx),
    ]);

    if (
      existingOwners.length > 0 ||
      config?.bootstrappedAt !== undefined ||
      config?.bootstrapTokenUsedAt !== undefined
    ) {
      throw communityError("bootstrap_already_completed", "An installation owner already exists.");
    }

    const envBootstrapToken = readCommunityAuthConfig().bootstrapToken;
    const hasIssuedToken =
      typeof config?.bootstrapTokenHash === "string" && config.bootstrapTokenHash.length > 0;
    if (!hasIssuedToken && !envBootstrapToken) {
      throw communityError(
        "bootstrap_not_configured",
        "Owner bootstrap is not armed by an operator.",
      );
    }

    const candidateHash = await sha256Hex(trimmedToken);
    let tokenMatched = false;

    if (hasIssuedToken && config?.bootstrapTokenHash) {
      if (constantTimeEqualHex(candidateHash, config.bootstrapTokenHash)) {
        if (config.bootstrapTokenExpiresAt !== undefined && config.bootstrapTokenExpiresAt <= now) {
          throw communityError(
            "bootstrap_token_expired",
            "This bootstrap token has expired. Issue a new one from the operator CLI.",
          );
        }
        tokenMatched = true;
      }
    }

    if (!tokenMatched && envBootstrapToken) {
      const envHash = await sha256Hex(envBootstrapToken);
      if (constantTimeEqualHex(candidateHash, envHash)) {
        tokenMatched = true;
      }
    }

    if (!tokenMatched) {
      throw communityError("invalid_bootstrap_token", "The bootstrap token is invalid.");
    }

    const participant = await ensureParticipantRecord(ctx, actor, now);

    await ctx.db.insert("installationRoles", {
      authUserId: actor.authUserId,
      role: "owner",
      grantedAt: now,
    });

    if (config) {
      await ctx.db.patch(convexId(config), {
        bootstrappedAt: now,
        bootstrappedByAuthUserId: actor.authUserId,
        bootstrapTokenUsedAt: now,
        bootstrapTokenHash: undefined,
        bootstrapTokenExpiresAt: undefined,
        updatedAt: now,
        updatedByAuthUserId: actor.authUserId,
      });
    } else {
      await ctx.db.insert("installationConfig", {
        key: "singleton",
        bootstrappedAt: now,
        bootstrappedByAuthUserId: actor.authUserId,
        bootstrapTokenUsedAt: now,
        accountWriteLimitMax: COMMUNITY_RATE_LIMIT_DEFAULTS.accountWriteLimitMax,
        accountWriteLimitWindowMs: COMMUNITY_RATE_LIMIT_DEFAULTS.accountWriteLimitWindowMs,
        boardWriteLimitMax: COMMUNITY_RATE_LIMIT_DEFAULTS.boardWriteLimitMax,
        boardWriteLimitWindowMs: COMMUNITY_RATE_LIMIT_DEFAULTS.boardWriteLimitWindowMs,
        updatedAt: now,
        updatedByAuthUserId: actor.authUserId,
      });
    }

    await recordAuditLog(ctx, {
      action: "owner.bootstrap",
      actor,
      actorParticipant: participant,
      targetAuthUserId: actor.authUserId,
      targetHandle: participant.handle,
      targetDisplayName: participant.displayName,
      summary: `Bootstrapped installation owner ${participant.displayName}`,
      nowMs: now,
    });

    return {
      role: "owner" as const,
      bootstrappedAt: now,
    };
  },
});

export const managementOverview = query({
  args: {
    boardSlug: v.optional(v.string()),
    auditAction: v.optional(v.string()),
    auditLimit: v.optional(v.number()),
    auditBeforeCreatedAt: v.optional(v.number()),
    participantLimit: v.optional(v.number()),
  },
  returns: v.object({
    viewerRole: v.union(v.literal("owner"), v.literal("maintainer")),
    boards: v.array(managedBoardValidator),
    owners: v.array(managedMaintainerValidator),
    participants: v.array(managedParticipantValidator),
    hasMoreParticipants: v.boolean(),
    nextParticipantsBeforeCreatedAt: v.optional(v.number()),
    nextParticipantsBeforeId: v.optional(v.string()),
    installationSettings: v.union(
      v.null(),
      v.object({
        accountWriteLimitMax: v.number(),
        accountWriteLimitWindowMs: v.number(),
        boardWriteLimitMax: v.number(),
        boardWriteLimitWindowMs: v.number(),
        bootstrappedAt: v.optional(v.number()),
      }),
    ),
    auditLogs: v.array(auditLogEntryValidator),
    hasMoreAuditLogs: v.boolean(),
    nextAuditBeforeCreatedAt: v.optional(v.number()),
  }),
  handler: async (ctx, args) => {
    const actor = await requireRestrictedViewer(ctx);
    const limit =
      args.auditLimit !== undefined
        ? validateRateLimitNumber(args.auditLimit, {
            field: "auditLimit",
            min: 1,
            max: COMMUNITY_QUERY_LIMITS.maxAuditLimit,
          })
        : COMMUNITY_QUERY_LIMITS.defaultAuditLimit;
    const participantLimit =
      args.participantLimit !== undefined
        ? validateRateLimitNumber(args.participantLimit, {
            field: "participantLimit",
            min: 1,
            max: COMMUNITY_QUERY_LIMITS.maxParticipantsLimit,
          })
        : COMMUNITY_QUERY_LIMITS.defaultParticipantsLimit;

    const [allBoards, limits] = await Promise.all([
      ctx.db.query("boards").take(COMMUNITY_QUERY_LIMITS.maxBoards),
      getEffectiveWriteLimits(ctx),
    ]);

    const visibleBoards = actor.isOwner
      ? allBoards
      : allBoards.filter((board) => actor.maintainerBoardIds.has(convexId(board)));

    let scopedBoardId: Id<"boards"> | undefined;
    if (args.boardSlug) {
      if (actor.isOwner) {
        const targetBoard = allBoards.find((board) => board.slug === args.boardSlug);
        if (!targetBoard) {
          throw communityError("not_found", "Board not found.");
        }
        scopedBoardId = convexId(targetBoard);
      } else {
        const targetBoard = visibleBoards.find((board) => board.slug === args.boardSlug);
        if (!targetBoard) {
          throw communityError("forbidden", "You do not have management access to this board.");
        }
        scopedBoardId = convexId(targetBoard);
      }
    }

    // Owners read a bounded page of participants and grants; maintainers never scan the full participants table.
    let allOwners: Doc<"installationRoles">[] = [];
    let visibleGrants: Doc<"boardGrants">[] = [];
    let participantsPage: {
      page: Doc<"participants">[];
      hasMore: boolean;
      nextBeforeCreatedAt?: number;
      nextBeforeId?: string;
    } = { page: [], hasMore: false };

    if (actor.isOwner) {
      const [ownersRows, grantsRows, pageResult] = await Promise.all([
        ctx.db
          .query("installationRoles")
          .withIndex("by_role", (q) => q.eq("role", "owner"))
          .collect(),
        ctx.db.query("boardGrants").collect(),
        queryParticipantsPage(ctx, { limit: participantLimit }),
      ]);
      allOwners = ownersRows;
      visibleGrants = grantsRows;
      participantsPage = pageResult;
    } else {
      const perBoardGrants = await Promise.all(
        visibleBoards.map((board) =>
          ctx.db
            .query("boardGrants")
            .withIndex("by_board", (q) => q.eq("boardId", convexId(board)))
            .collect(),
        ),
      );
      visibleGrants = perBoardGrants.flat();
    }

    const participantByAuthUserId = new Map<string, Doc<"participants">>();
    for (const participant of participantsPage.page) {
      participantByAuthUserId.set(participant.authUserId, participant);
    }

    const missingAuthUserIds = new Set<string>();
    for (const owner of allOwners) {
      if (!participantByAuthUserId.has(owner.authUserId)) {
        missingAuthUserIds.add(owner.authUserId);
      }
    }
    for (const grant of visibleGrants) {
      if (!participantByAuthUserId.has(grant.authUserId)) {
        missingAuthUserIds.add(grant.authUserId);
      }
    }
    if (missingAuthUserIds.size > 0) {
      const resolvedMissing = await Promise.all(
        [...missingAuthUserIds].map((authUserId) =>
          ctx.db
            .query("participants")
            .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
            .unique(),
        ),
      );
      for (const participant of resolvedMissing) {
        if (participant) {
          participantByAuthUserId.set(participant.authUserId, participant);
        }
      }
    }

    const grantsByBoardId = new Map<string, Doc<"boardGrants">[]>();
    const boardIdsByUserId = new Map<string, string[]>();
    for (const grant of visibleGrants) {
      const boardList = grantsByBoardId.get(grant.boardId) ?? [];
      boardList.push(grant);
      grantsByBoardId.set(grant.boardId, boardList);

      const userBoards = boardIdsByUserId.get(grant.authUserId) ?? [];
      userBoards.push(grant.boardId);
      boardIdsByUserId.set(grant.authUserId, userBoards);
    }

    const boards = visibleBoards
      .filter((board) => !args.boardSlug || board.slug === args.boardSlug)
      .map((board) => {
        const boardId = convexId(board);
        const boardGrants = grantsByBoardId.get(boardId) ?? [];
        const maintainers = boardGrants.map((grant) => {
          const participant = participantByAuthUserId.get(grant.authUserId);
          return {
            handle: participant?.handle ?? "unknown",
            displayName: participant?.displayName ?? "Community member",
            suspended: participant?.suspendedAt !== undefined,
            grantedAt: grant.grantedAt,
          };
        });
        return {
          id: boardId,
          slug: board.slug,
          name: board.name,
          summary: board.summary,
          ...(board.brandMarkUrl !== undefined ? { brandMarkUrl: board.brandMarkUrl } : {}),
          ...(board.accentColor !== undefined ? { accentColor: board.accentColor } : {}),
          categories: board.categories ? [...board.categories] : [],
          published: board.published !== false,
          archived: board.archived === true,
          submissionsEnabled: board.submissionsEnabled !== false,
          discussionsEnabled: board.discussionsEnabled !== false,
          votingEnabled: getBoardVotingMode(board) !== "disabled",
          votingMode: getBoardVotingMode(board),
          ...(board.writeLimitMax !== undefined ? { writeLimitMax: board.writeLimitMax } : {}),
          ...(board.writeLimitWindowMs !== undefined
            ? { writeLimitWindowMs: board.writeLimitWindowMs }
            : {}),
          version: board.version ?? 1,
          maintainers,
        };
      });

    const ownerUserIds = new Set(allOwners.map((entry) => entry.authUserId));
    const owners = actor.isOwner
      ? allOwners.map((owner) => {
          const participant = participantByAuthUserId.get(owner.authUserId);
          return {
            handle: participant?.handle ?? "unknown",
            displayName: participant?.displayName ?? "Community member",
            suspended: participant?.suspendedAt !== undefined,
            grantedAt: owner.grantedAt,
          };
        })
      : [];

    const participants = actor.isOwner
      ? participantsPage.page.map((participant) => ({
          handle: participant.handle,
          displayName: participant.displayName,
          suspended: participant.suspendedAt !== undefined,
          ...(participant.suspendedReason ? { suspendedReason: participant.suspendedReason } : {}),
          isOwner: ownerUserIds.has(participant.authUserId),
          maintainerBoardIds: boardIdsByUserId.get(participant.authUserId) ?? [],
        }))
      : [];

    const validActionFilter: CommunityAuditAction | null =
      communityAuditActions.find((candidate) => candidate === args.auditAction) ?? null;

    const auditPage = await queryScopedAuditLogs(ctx, {
      actor,
      scopedBoardId,
      action: validActionFilter,
      limit,
      beforeCreatedAt: args.auditBeforeCreatedAt,
    });

    return {
      viewerRole: actor.isOwner ? ("owner" as const) : ("maintainer" as const),
      boards,
      owners,
      participants,
      hasMoreParticipants: participantsPage.hasMore,
      ...(participantsPage.nextBeforeCreatedAt !== undefined
        ? { nextParticipantsBeforeCreatedAt: participantsPage.nextBeforeCreatedAt }
        : {}),
      ...(participantsPage.nextBeforeId !== undefined
        ? { nextParticipantsBeforeId: participantsPage.nextBeforeId }
        : {}),
      installationSettings: actor.isOwner ? limits : null,
      auditLogs: auditPage.entries,
      hasMoreAuditLogs: auditPage.hasMore,
      ...(auditPage.nextBeforeCreatedAt !== undefined
        ? { nextAuditBeforeCreatedAt: auditPage.nextBeforeCreatedAt }
        : {}),
    };
  },
});

export const listParticipants = query({
  args: {
    limit: v.optional(v.number()),
    beforeCreatedAt: v.optional(v.number()),
    beforeId: v.optional(v.string()),
  },
  returns: v.object({
    participants: v.array(managedParticipantValidator),
    hasMore: v.boolean(),
    nextBeforeCreatedAt: v.optional(v.number()),
    nextBeforeId: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    await requireOwner(ctx);
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_QUERY_LIMITS.maxParticipantsLimit,
          })
        : COMMUNITY_QUERY_LIMITS.defaultParticipantsLimit;

    const [pageResult, allOwners] = await Promise.all([
      queryParticipantsPage(ctx, {
        limit,
        beforeCreatedAt: args.beforeCreatedAt,
        beforeId: args.beforeId,
      }),
      ctx.db
        .query("installationRoles")
        .withIndex("by_role", (q) => q.eq("role", "owner"))
        .collect(),
    ]);

    const ownerUserIds = new Set(allOwners.map((entry) => entry.authUserId));
    const perParticipantGrants = await Promise.all(
      pageResult.page.map((participant) =>
        ctx.db
          .query("boardGrants")
          .withIndex("by_auth_user_id", (q) => q.eq("authUserId", participant.authUserId))
          .collect(),
      ),
    );

    const participants = pageResult.page.map((participant, index) => ({
      handle: participant.handle,
      displayName: participant.displayName,
      suspended: participant.suspendedAt !== undefined,
      ...(participant.suspendedReason ? { suspendedReason: participant.suspendedReason } : {}),
      isOwner: ownerUserIds.has(participant.authUserId),
      maintainerBoardIds: (perParticipantGrants[index] ?? []).map((grant) => grant.boardId),
    }));

    return {
      participants,
      hasMore: pageResult.hasMore,
      ...(pageResult.nextBeforeCreatedAt !== undefined
        ? { nextBeforeCreatedAt: pageResult.nextBeforeCreatedAt }
        : {}),
      ...(pageResult.nextBeforeId !== undefined ? { nextBeforeId: pageResult.nextBeforeId } : {}),
    };
  },
});

export const listAuditLogs = query({
  args: {
    boardId: v.optional(v.string()),
    action: v.optional(communityAuditActionValidator),
    limit: v.optional(v.number()),
    beforeCreatedAt: v.optional(v.number()),
    beforeId: v.optional(v.string()),
  },
  returns: v.object({
    entries: v.array(auditLogEntryValidator),
    hasMore: v.boolean(),
    nextBeforeCreatedAt: v.optional(v.number()),
    nextBeforeId: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    const actor = await requireRestrictedViewer(ctx);
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_QUERY_LIMITS.maxAuditLimit,
          })
        : COMMUNITY_QUERY_LIMITS.defaultAuditLimit;

    let scopedBoardId: Id<"boards"> | undefined;
    if (args.boardId !== undefined) {
      if (!actor.isOwner && !actor.maintainerBoardIds.has(args.boardId)) {
        throw communityError("forbidden", "You do not have access to this board's audit trail.");
      }
      const scopedBoard = await resolveExistingBoard(ctx, args.boardId);
      if (!canManageBoard(actor, convexId(scopedBoard))) {
        throw communityError("forbidden", "You do not have access to this board's audit trail.");
      }
      scopedBoardId = convexId(scopedBoard);
    }

    return await queryScopedAuditLogs(ctx, {
      actor,
      scopedBoardId,
      action: args.action ?? null,
      limit,
      beforeCreatedAt: args.beforeCreatedAt,
      beforeId: args.beforeId,
    });
  },
});

export const createBoard = mutation({
  args: {
    slug: v.string(),
    name: v.string(),
    summary: v.string(),
    brandMarkUrl: v.optional(v.string()),
    accentColor: v.optional(v.string()),
    categories: v.optional(v.array(v.string())),
    published: v.optional(v.boolean()),
    submissionsEnabled: v.optional(v.boolean()),
    discussionsEnabled: v.optional(v.boolean()),
    votingEnabled: v.optional(v.boolean()),
    votingMode: v.optional(boardVotingModeValidator),
  },
  returns: v.object({
    boardId: v.string(),
    slug: v.string(),
    name: v.string(),
    summary: v.string(),
    brandMarkUrl: v.optional(v.string()),
    accentColor: v.optional(v.string()),
    categories: v.array(v.string()),
    published: v.boolean(),
    votingMode: boardVotingModeValidator,
    version: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireOwner(ctx);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });

    const slug = validateBoardSlug(args.slug);
    const name = validateBoundedText(args.name, {
      field: "name",
      min: COMMUNITY_INPUT_LIMITS.boardNameMin,
      max: COMMUNITY_INPUT_LIMITS.boardNameMax,
      collapseSpaces: true,
    });
    const summary = validateBoundedText(args.summary, {
      field: "summary",
      min: COMMUNITY_INPUT_LIMITS.boardSummaryMin,
      max: COMMUNITY_INPUT_LIMITS.boardSummaryMax,
      collapseSpaces: true,
    });
    const brandMarkUrl =
      args.brandMarkUrl !== undefined && args.brandMarkUrl.trim().length > 0
        ? validateSafeBrandMarkUrl(args.brandMarkUrl)
        : undefined;
    const accentColor =
      args.accentColor !== undefined && args.accentColor.trim().length > 0
        ? validateBoardAccentColor(args.accentColor)
        : undefined;
    const categories =
      args.categories !== undefined ? validateBoardCategories(args.categories) : [];

    const existingBoards = await ctx.db.query("boards").take(COMMUNITY_QUERY_LIMITS.maxBoards);
    if (existingBoards.length >= COMMUNITY_QUERY_LIMITS.maxBoards) {
      throw communityError(
        "board_capacity_reached",
        "This installation has reached its board limit.",
        { scope: "board" },
      );
    }

    const existing = await ctx.db
      .query("boards")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .unique();
    if (existing) {
      throw communityError("conflict", "A board with this slug already exists.", { field: "slug" });
    }

    const published = args.published ?? true;
    const votingPolicy = resolveNextVotingPolicy(
      {},
      {
        votingMode: args.votingMode,
        votingEnabled: args.votingEnabled,
      },
    );
    const boardId = await ctx.db.insert("boards", {
      slug,
      name,
      summary,
      ...(brandMarkUrl !== undefined ? { brandMarkUrl } : {}),
      ...(accentColor !== undefined ? { accentColor } : {}),
      ...(categories.length > 0 ? { categories } : {}),
      published,
      archived: false,
      submissionsEnabled: args.submissionsEnabled ?? true,
      discussionsEnabled: args.discussionsEnabled ?? true,
      votingEnabled: votingPolicy.votingEnabled,
      votingMode: votingPolicy.votingMode,
      positivePolicyEpoch: 0,
      downvotePolicyEpoch: 0,
      publishedItemCount: 0,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    await recordAuditLog(ctx, {
      action: "board.create",
      actor,
      boardId,
      boardSlug: slug,
      boardName: name,
      summary: `Created board ${name} (${slug})`,
      metadata: {
        published,
        categoriesCount: categories.length,
        votingMode: votingPolicy.votingMode,
      },
      nowMs: now,
    });

    return {
      boardId,
      slug,
      name,
      summary,
      ...(brandMarkUrl !== undefined ? { brandMarkUrl } : {}),
      ...(accentColor !== undefined ? { accentColor } : {}),
      categories,
      published,
      votingMode: votingPolicy.votingMode,
      version: 1,
    };
  },
});

export const updateBoardPolicy = mutation({
  args: {
    boardId: v.string(),
    expectedVersion: v.number(),
    name: v.optional(v.string()),
    summary: v.optional(v.string()),
    brandMarkUrl: v.optional(v.union(v.null(), v.string())),
    accentColor: v.optional(v.union(v.null(), v.string())),
    categories: v.optional(v.array(v.string())),
    published: v.optional(v.boolean()),
    archived: v.optional(v.boolean()),
    submissionsEnabled: v.optional(v.boolean()),
    discussionsEnabled: v.optional(v.boolean()),
    votingEnabled: v.optional(v.boolean()),
    votingMode: v.optional(boardVotingModeValidator),
    writeLimitMax: v.optional(v.union(v.null(), v.number())),
    writeLimitWindowMs: v.optional(v.union(v.null(), v.number())),
  },
  returns: v.object({
    boardId: v.string(),
    slug: v.string(),
    name: v.string(),
    summary: v.string(),
    brandMarkUrl: v.optional(v.string()),
    accentColor: v.optional(v.string()),
    categories: v.array(v.string()),
    published: v.boolean(),
    archived: v.boolean(),
    submissionsEnabled: v.boolean(),
    discussionsEnabled: v.boolean(),
    votingEnabled: v.boolean(),
    votingMode: boardVotingModeValidator,
    writeLimitMax: v.optional(v.number()),
    writeLimitWindowMs: v.optional(v.number()),
    version: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const { actor, board } = await requireBoardManager(ctx, args.boardId);

    const ownerOnlyChanged =
      args.archived !== undefined ||
      args.writeLimitMax !== undefined ||
      args.writeLimitWindowMs !== undefined;
    if (ownerOnlyChanged && !actor.isOwner) {
      throw communityError(
        "forbidden",
        "Only installation owners can archive boards or change board write limits.",
      );
    }

    const currentVersion = assertBoardVersion(board, args.expectedVersion);

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    const nextName =
      args.name !== undefined
        ? validateBoundedText(args.name, {
            field: "name",
            min: COMMUNITY_INPUT_LIMITS.boardNameMin,
            max: COMMUNITY_INPUT_LIMITS.boardNameMax,
            collapseSpaces: true,
          })
        : board.name;

    const nextSummary =
      args.summary !== undefined
        ? validateBoundedText(args.summary, {
            field: "summary",
            min: COMMUNITY_INPUT_LIMITS.boardSummaryMin,
            max: COMMUNITY_INPUT_LIMITS.boardSummaryMax,
            collapseSpaces: true,
          })
        : board.summary;

    let nextBrandMarkUrl = board.brandMarkUrl;
    if (args.brandMarkUrl === null) {
      nextBrandMarkUrl = undefined;
    } else if (args.brandMarkUrl !== undefined) {
      nextBrandMarkUrl =
        args.brandMarkUrl.trim().length > 0
          ? validateSafeBrandMarkUrl(args.brandMarkUrl)
          : undefined;
    }

    let nextAccentColor = board.accentColor;
    if (args.accentColor === null) {
      nextAccentColor = undefined;
    } else if (args.accentColor !== undefined) {
      nextAccentColor =
        args.accentColor.trim().length > 0 ? validateBoardAccentColor(args.accentColor) : undefined;
    }

    const nextCategories =
      args.categories !== undefined
        ? validateBoardCategories(args.categories)
        : board.categories
          ? [...board.categories]
          : [];

    const nextPublished = args.published ?? board.published !== false;
    const nextArchived = args.archived ?? board.archived === true;
    const nextSubmissions = args.submissionsEnabled ?? board.submissionsEnabled !== false;
    const nextDiscussions = args.discussionsEnabled ?? board.discussionsEnabled !== false;
    const prevVotingMode = getBoardVotingMode(board);
    const nextVotingPolicy = resolveNextVotingPolicy(board, {
      votingMode: args.votingMode,
      votingEnabled: args.votingEnabled,
    });
    const nextVoting = nextVotingPolicy.votingEnabled;
    const nextVotingMode = nextVotingPolicy.votingMode;

    // Advance policy epochs whenever a direction becomes invalid so previously disallowed votes
    // are suppressed immediately in totals and ranking and never resurrect if policy loosens later.
    let nextPositivePolicyEpoch = board.positivePolicyEpoch ?? 0;
    let nextDownvotePolicyEpoch = board.downvotePolicyEpoch ?? 0;
    if (nextVotingMode === "disabled" && prevVotingMode !== "disabled") {
      nextPositivePolicyEpoch += 1;
      if (prevVotingMode === "up_down") {
        nextDownvotePolicyEpoch += 1;
      }
    } else if (nextVotingMode === "positive" && prevVotingMode === "up_down") {
      nextDownvotePolicyEpoch += 1;
    }

    let nextWriteLimitMax = board.writeLimitMax;
    if (args.writeLimitMax === null) {
      nextWriteLimitMax = undefined;
    } else if (args.writeLimitMax !== undefined) {
      nextWriteLimitMax = validateRateLimitNumber(args.writeLimitMax, {
        field: "writeLimitMax",
        min: COMMUNITY_RATE_LIMIT_BOUNDS.boardMaxMin,
        max: COMMUNITY_RATE_LIMIT_BOUNDS.boardMaxMax,
      });
    }

    let nextWriteLimitWindowMs = board.writeLimitWindowMs;
    if (args.writeLimitWindowMs === null) {
      nextWriteLimitWindowMs = undefined;
    } else if (args.writeLimitWindowMs !== undefined) {
      nextWriteLimitWindowMs = validateRateLimitNumber(args.writeLimitWindowMs, {
        field: "writeLimitWindowMs",
        min: COMMUNITY_RATE_LIMIT_BOUNDS.windowMsMin,
        max: COMMUNITY_RATE_LIMIT_BOUNDS.windowMsMax,
      });
    }

    const nextVersion = currentVersion + 1;
    const boardId = convexId(board);
    await ctx.db.patch(boardId, {
      name: nextName,
      summary: nextSummary,
      brandMarkUrl: nextBrandMarkUrl,
      accentColor: nextAccentColor,
      categories: nextCategories,
      published: nextPublished,
      archived: nextArchived,
      submissionsEnabled: nextSubmissions,
      discussionsEnabled: nextDiscussions,
      votingEnabled: nextVoting,
      votingMode: nextVotingMode,
      positivePolicyEpoch: nextPositivePolicyEpoch,
      downvotePolicyEpoch: nextDownvotePolicyEpoch,
      writeLimitMax: nextWriteLimitMax,
      writeLimitWindowMs: nextWriteLimitWindowMs,
      version: nextVersion,
      updatedAt: now,
    });

    // Recompute indexed netScore and trendingScore aggregates on this board's bounded items
    // whenever a voting direction is suppressed, without scanning feedbackVotes.
    if (
      (nextVotingMode === "disabled" && prevVotingMode !== "disabled") ||
      (nextVotingMode === "positive" && prevVotingMode === "up_down")
    ) {
      const boardItems = await ctx.db
        .query("feedbackItems")
        .withIndex("by_project", (q) => q.eq("projectSlug", board.slug))
        .take(COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard);
      for (const item of boardItems) {
        if (nextVotingMode === "disabled") {
          if (
            item.votes !== 0 ||
            (item.upvotes ?? 0) !== 0 ||
            (item.downvotes ?? 0) !== 0 ||
            item.netScore !== 0 ||
            (item.trendingUpvotes ?? 0) !== 0 ||
            (item.trendingDownvotes ?? 0) !== 0 ||
            item.trendingScore !== 0
          ) {
            await ctx.db.patch(convexId(item), {
              votes: 0,
              upvotes: 0,
              downvotes: 0,
              netScore: 0,
              trendingUpvotes: 0,
              trendingDownvotes: 0,
              trendingScore: 0,
            });
          }
        } else {
          const up = getRawItemUpvotes(item);
          const trendingUp = Math.max(0, item.trendingUpvotes ?? 0);
          if (
            (item.downvotes ?? 0) !== 0 ||
            (item.trendingDownvotes ?? 0) !== 0 ||
            item.upvotes !== up ||
            item.netScore !== up ||
            item.votes !== up ||
            item.trendingUpvotes !== trendingUp ||
            item.trendingScore !== trendingUp
          ) {
            await ctx.db.patch(convexId(item), {
              votes: up,
              upvotes: up,
              downvotes: 0,
              netScore: up,
              trendingUpvotes: trendingUp,
              trendingDownvotes: 0,
              trendingScore: trendingUp,
            });
          }
        }
      }
    }

    await recordAuditLog(ctx, {
      action: "board.update_policy",
      actor,
      boardId,
      boardSlug: board.slug,
      boardName: nextName,
      summary: `Updated policy for board ${nextName}`,
      metadata: {
        version: nextVersion,
        published: nextPublished,
        archived: nextArchived,
        submissionsEnabled: nextSubmissions,
        discussionsEnabled: nextDiscussions,
        votingEnabled: nextVoting,
        votingMode: nextVotingMode,
        hasBrandMark: nextBrandMarkUrl !== undefined,
        accentColor: nextAccentColor ?? null,
        categoriesCount: nextCategories.length,
        writeLimitMax: nextWriteLimitMax ?? null,
        writeLimitWindowMs: nextWriteLimitWindowMs ?? null,
      },
      nowMs: now,
    });

    return {
      boardId,
      slug: board.slug,
      name: nextName,
      summary: nextSummary,
      ...(nextBrandMarkUrl !== undefined ? { brandMarkUrl: nextBrandMarkUrl } : {}),
      ...(nextAccentColor !== undefined ? { accentColor: nextAccentColor } : {}),
      categories: nextCategories,
      published: nextPublished,
      archived: nextArchived,
      submissionsEnabled: nextSubmissions,
      discussionsEnabled: nextDiscussions,
      votingEnabled: nextVoting,
      votingMode: nextVotingMode,
      ...(nextWriteLimitMax !== undefined ? { writeLimitMax: nextWriteLimitMax } : {}),
      ...(nextWriteLimitWindowMs !== undefined
        ? { writeLimitWindowMs: nextWriteLimitWindowMs }
        : {}),
      version: nextVersion,
    };
  },
});

export const grantBoardMaintainer = mutation({
  args: {
    boardId: v.string(),
    participantHandle: v.string(),
  },
  returns: v.object({
    boardId: v.string(),
    participantHandle: v.string(),
    role: v.literal("maintainer"),
    grantedAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireOwner(ctx);
    const board = await resolveExistingBoard(ctx, args.boardId);
    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    const handle = validateBoundedText(args.participantHandle, {
      field: "participantHandle",
      min: 2,
      max: 64,
    });
    const target = await ctx.db
      .query("participants")
      .withIndex("by_handle", (q) => q.eq("handle", handle))
      .unique();
    if (!target) {
      throw communityError("not_found", "Account not found.");
    }
    if (target.suspendedAt !== undefined) {
      throw communityError("account_suspended", "Cannot grant rights to a suspended account.");
    }

    const boardId = convexId(board);
    const existing = await ctx.db
      .query("boardGrants")
      .withIndex("by_board_and_user", (q) =>
        q.eq("boardId", boardId).eq("authUserId", target.authUserId),
      )
      .unique();
    if (existing) {
      return {
        boardId,
        participantHandle: target.handle,
        role: "maintainer" as const,
        grantedAt: existing.grantedAt,
      };
    }

    await ctx.db.insert("boardGrants", {
      boardId,
      authUserId: target.authUserId,
      role: "maintainer",
      grantedAt: now,
      grantedByAuthUserId: actor.authUserId,
    });

    await recordAuditLog(ctx, {
      action: "board_grant.grant",
      actor,
      targetAuthUserId: target.authUserId,
      targetHandle: target.handle,
      targetDisplayName: target.displayName,
      boardId,
      boardSlug: board.slug,
      boardName: board.name,
      summary: `Granted maintainer access on ${board.name} to ${target.displayName}`,
      nowMs: now,
    });

    return {
      boardId,
      participantHandle: target.handle,
      role: "maintainer" as const,
      grantedAt: now,
    };
  },
});

export const revokeBoardMaintainer = mutation({
  args: {
    boardId: v.string(),
    participantHandle: v.string(),
  },
  returns: v.object({
    boardId: v.string(),
    participantHandle: v.string(),
    revoked: v.literal(true),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireOwner(ctx);
    const board = await resolveExistingBoard(ctx, args.boardId);
    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    const handle = validateBoundedText(args.participantHandle, {
      field: "participantHandle",
      min: 2,
      max: 64,
    });
    const target = await ctx.db
      .query("participants")
      .withIndex("by_handle", (q) => q.eq("handle", handle))
      .unique();
    if (!target) {
      throw communityError("not_found", "Account not found.");
    }

    const boardId = convexId(board);
    const existing = await ctx.db
      .query("boardGrants")
      .withIndex("by_board_and_user", (q) =>
        q.eq("boardId", boardId).eq("authUserId", target.authUserId),
      )
      .unique();
    if (!existing) {
      throw communityError("not_found", "Board maintainer grant not found.");
    }

    await ctx.db.delete(convexId(existing));

    await recordAuditLog(ctx, {
      action: "board_grant.revoke",
      actor,
      targetAuthUserId: target.authUserId,
      targetHandle: target.handle,
      targetDisplayName: target.displayName,
      boardId,
      boardSlug: board.slug,
      boardName: board.name,
      summary: `Revoked maintainer access on ${board.name} from ${target.displayName}`,
      nowMs: now,
    });

    return {
      boardId,
      participantHandle: target.handle,
      revoked: true as const,
    };
  },
});

export const grantOwner = mutation({
  args: {
    participantHandle: v.string(),
  },
  returns: v.object({
    participantHandle: v.string(),
    role: v.literal("owner"),
    grantedAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireOwner(ctx);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });

    const handle = validateBoundedText(args.participantHandle, {
      field: "participantHandle",
      min: 2,
      max: 64,
    });
    const target = await ctx.db
      .query("participants")
      .withIndex("by_handle", (q) => q.eq("handle", handle))
      .unique();
    if (!target) {
      throw communityError("not_found", "Account not found.");
    }
    if (target.suspendedAt !== undefined) {
      throw communityError("account_suspended", "Cannot grant ownership to a suspended account.");
    }

    const authUserRaw: unknown = await ctx.runQuery(components.betterAuth.adapter.findOne, {
      model: "user",
      where: [{ field: "_id", value: target.authUserId }],
    });
    const parsedAuthUser = betterAuthUserVerifiedSchema.safeParse(authUserRaw);
    if (!parsedAuthUser.success || parsedAuthUser.data?.emailVerified !== true) {
      throw communityError(
        "email_not_verified",
        "Target account must have a verified email address.",
      );
    }

    const existing = await ctx.db
      .query("installationRoles")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", target.authUserId))
      .unique();
    if (existing) {
      return {
        participantHandle: target.handle,
        role: "owner" as const,
        grantedAt: existing.grantedAt,
      };
    }

    await ctx.db.insert("installationRoles", {
      authUserId: target.authUserId,
      role: "owner",
      grantedAt: now,
      grantedByAuthUserId: actor.authUserId,
    });

    await recordAuditLog(ctx, {
      action: "owner.grant",
      actor,
      targetAuthUserId: target.authUserId,
      targetHandle: target.handle,
      targetDisplayName: target.displayName,
      summary: `Granted installation owner role to ${target.displayName}`,
      nowMs: now,
    });

    return {
      participantHandle: target.handle,
      role: "owner" as const,
      grantedAt: now,
    };
  },
});

export const revokeOwner = mutation({
  args: {
    participantHandle: v.string(),
  },
  returns: v.object({
    participantHandle: v.string(),
    revoked: v.literal(true),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireOwner(ctx);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });

    const handle = validateBoundedText(args.participantHandle, {
      field: "participantHandle",
      min: 2,
      max: 64,
    });
    const target = await ctx.db
      .query("participants")
      .withIndex("by_handle", (q) => q.eq("handle", handle))
      .unique();
    if (!target) {
      throw communityError("not_found", "Account not found.");
    }

    const existing = await ctx.db
      .query("installationRoles")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", target.authUserId))
      .unique();
    if (!existing) {
      throw communityError("not_found", "Owner grant not found.");
    }

    const remainingActiveOwners = await countActiveOwnersExcluding(ctx, target.authUserId);
    if (remainingActiveOwners < 1) {
      throw communityError(
        "last_owner_required",
        "At least one active installation owner must remain.",
      );
    }

    await ctx.db.delete(convexId(existing));

    await recordAuditLog(ctx, {
      action: "owner.revoke",
      actor,
      targetAuthUserId: target.authUserId,
      targetHandle: target.handle,
      targetDisplayName: target.displayName,
      summary: `Revoked installation owner role from ${target.displayName}`,
      nowMs: now,
    });

    return {
      participantHandle: target.handle,
      revoked: true as const,
    };
  },
});

export const setParticipantSuspension = mutation({
  args: {
    participantHandle: v.string(),
    suspended: v.boolean(),
    reason: v.optional(v.string()),
  },
  returns: v.object({
    participantHandle: v.string(),
    suspended: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireOwner(ctx);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });

    const handle = validateBoundedText(args.participantHandle, {
      field: "participantHandle",
      min: 2,
      max: 64,
    });
    const target = await ctx.db
      .query("participants")
      .withIndex("by_handle", (q) => q.eq("handle", handle))
      .unique();
    if (!target) {
      throw communityError("not_found", "Account not found.");
    }

    const reason =
      args.reason !== undefined && args.reason.trim().length > 0
        ? validateBoundedText(args.reason, {
            field: "reason",
            min: 1,
            max: COMMUNITY_INPUT_LIMITS.reasonMax,
            collapseSpaces: true,
          })
        : undefined;

    if (args.suspended) {
      const targetOwnerRole = await ctx.db
        .query("installationRoles")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", target.authUserId))
        .unique();
      if (targetOwnerRole) {
        const remainingActiveOwners = await countActiveOwnersExcluding(ctx, target.authUserId);
        if (remainingActiveOwners < 1) {
          throw communityError(
            "last_owner_required",
            "Cannot suspend the last active installation owner.",
          );
        }
      }
      await ctx.db.patch(convexId(target), {
        suspendedAt: now,
        suspendedReason: reason,
        suspendedByAuthUserId: actor.authUserId,
        updatedAt: now,
      });
      await recordAuditLog(ctx, {
        action: "participant.suspend",
        actor,
        targetAuthUserId: target.authUserId,
        targetHandle: target.handle,
        targetDisplayName: target.displayName,
        summary: `Suspended account ${target.displayName}`,
        ...(reason ? { metadata: { reason } } : {}),
        nowMs: now,
      });
    } else {
      await ctx.db.patch(convexId(target), {
        suspendedAt: undefined,
        suspendedReason: undefined,
        suspendedByAuthUserId: undefined,
        updatedAt: now,
      });
      await recordAuditLog(ctx, {
        action: "participant.unsuspend",
        actor,
        targetAuthUserId: target.authUserId,
        targetHandle: target.handle,
        targetDisplayName: target.displayName,
        summary: `Restored account ${target.displayName}`,
        nowMs: now,
      });
    }

    return {
      participantHandle: target.handle,
      suspended: args.suspended,
    };
  },
});

export const updateInstallationSettings = mutation({
  args: {
    accountWriteLimitMax: v.number(),
    accountWriteLimitWindowMs: v.number(),
    boardWriteLimitMax: v.number(),
    boardWriteLimitWindowMs: v.number(),
  },
  returns: v.object({
    accountWriteLimitMax: v.number(),
    accountWriteLimitWindowMs: v.number(),
    boardWriteLimitMax: v.number(),
    boardWriteLimitWindowMs: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireOwner(ctx);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });

    const accountWriteLimitMax = validateRateLimitNumber(args.accountWriteLimitMax, {
      field: "accountWriteLimitMax",
      min: COMMUNITY_RATE_LIMIT_BOUNDS.accountMaxMin,
      max: COMMUNITY_RATE_LIMIT_BOUNDS.accountMaxMax,
    });
    const accountWriteLimitWindowMs = validateRateLimitNumber(args.accountWriteLimitWindowMs, {
      field: "accountWriteLimitWindowMs",
      min: COMMUNITY_RATE_LIMIT_BOUNDS.windowMsMin,
      max: COMMUNITY_RATE_LIMIT_BOUNDS.windowMsMax,
    });
    const boardWriteLimitMax = validateRateLimitNumber(args.boardWriteLimitMax, {
      field: "boardWriteLimitMax",
      min: COMMUNITY_RATE_LIMIT_BOUNDS.boardMaxMin,
      max: COMMUNITY_RATE_LIMIT_BOUNDS.boardMaxMax,
    });
    const boardWriteLimitWindowMs = validateRateLimitNumber(args.boardWriteLimitWindowMs, {
      field: "boardWriteLimitWindowMs",
      min: COMMUNITY_RATE_LIMIT_BOUNDS.windowMsMin,
      max: COMMUNITY_RATE_LIMIT_BOUNDS.windowMsMax,
    });

    const existing = await getInstallationConfig(ctx);
    if (existing) {
      await ctx.db.patch(convexId(existing), {
        accountWriteLimitMax,
        accountWriteLimitWindowMs,
        boardWriteLimitMax,
        boardWriteLimitWindowMs,
        updatedAt: now,
        updatedByAuthUserId: actor.authUserId,
      });
    } else {
      await ctx.db.insert("installationConfig", {
        key: "singleton",
        accountWriteLimitMax,
        accountWriteLimitWindowMs,
        boardWriteLimitMax,
        boardWriteLimitWindowMs,
        updatedAt: now,
        updatedByAuthUserId: actor.authUserId,
      });
    }

    await recordAuditLog(ctx, {
      action: "settings.update",
      actor,
      summary: "Updated installation write rate limits",
      metadata: {
        accountWriteLimitMax,
        accountWriteLimitWindowMs,
        boardWriteLimitMax,
        boardWriteLimitWindowMs,
      },
      nowMs: now,
    });

    return {
      accountWriteLimitMax,
      accountWriteLimitWindowMs,
      boardWriteLimitMax,
      boardWriteLimitWindowMs,
    };
  },
});
