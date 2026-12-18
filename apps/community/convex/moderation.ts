import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation, mutation, query } from "./_generated/server";
import {
  assertNotSuspendedOnBoard,
  countActiveOwnersExcluding,
  enforceSlidingRateLimits,
  enforceWriteRateLimit,
  ensureParticipantRecord,
  recordAuditLog,
  requireAuthenticatedActor,
  requireBoardManager,
  requireOwner,
  requireRestrictedViewer,
  resolveExistingBoard,
  type AuthenticatedActor,
} from "./authz";
import {
  resolveCanonicalFeedbackItemById,
  resolveCanonicalFeedbackItemForBoard,
} from "./canonical";
import {
  feedbackVisibilityValidator,
  moderationDispositionValidator,
  moderationOutcomeValidator,
  moderationQueueSourceValidator,
  moderationTargetKindValidator,
  reportReasonCategoryValidator,
  type ModerationDisposition,
  type ModerationOutcome,
  type ModerationQueueSource,
  type ModerationTargetKind,
  type ReportReasonCategory,
} from "./exampleContent";
import { convexId } from "./participantsHelpers";
import {
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_MODERATION_LIMITS,
  assertCommentVersion,
  assertFeedbackItemVersion,
  assertModerationQueueVersion,
  canManageBoard,
  communityError,
  countExternalUrls,
  getCommentVisibility,
  getFeedbackItemVisibility,
  isBoardPublished,
  isCommentPublished,
  isCommentWithdrawn,
  isDiscussionLocked,
  isFeedbackItemMerged,
  isFeedbackItemPublished,
  mergeDescendingByCreatedAt,
  normalizeSpamFingerprint,
  validateBoundedText,
  validateModerationReason,
  validateRateLimitNumber,
} from "./policy";

export const moderationDecisionActionValidator = v.union(
  v.literal("dismiss"),
  v.literal("hide_content"),
  v.literal("restore_content"),
  v.literal("lock_discussion"),
  v.literal("unlock_discussion"),
  v.literal("suspend_board"),
  v.literal("reinstate_board"),
  v.literal("suspend_installation"),
  v.literal("reinstate_installation"),
);

export type ModerationDecisionAction =
  | "dismiss"
  | "hide_content"
  | "restore_content"
  | "lock_discussion"
  | "unlock_discussion"
  | "suspend_board"
  | "reinstate_board"
  | "suspend_installation"
  | "reinstate_installation";

export const directContentModerationActionValidator = v.union(
  v.literal("hide"),
  v.literal("restore"),
  v.literal("lock_discussion"),
  v.literal("unlock_discussion"),
);

export type DirectContentModerationAction =
  | "hide"
  | "restore"
  | "lock_discussion"
  | "unlock_discussion";

const queueReportPreviewValidator = v.object({
  id: v.string(),
  reporterHandle: v.string(),
  reporterDisplayName: v.string(),
  reasonCategory: reportReasonCategoryValidator,
  reason: v.string(),
  createdAt: v.number(),
});

const moderationQueueItemValidator = v.object({
  id: v.string(),
  boardId: v.string(),
  boardSlug: v.string(),
  boardName: v.string(),
  boardArchived: v.boolean(),
  targetKind: moderationTargetKindValidator,
  sourceKind: moderationQueueSourceValidator,
  disposition: moderationDispositionValidator,
  outcome: v.optional(moderationOutcomeValidator),
  feedbackItemId: v.string(),
  commentId: v.optional(v.string()),
  targetSlug: v.string(),
  targetTitle: v.string(),
  targetExcerpt: v.string(),
  targetVisibility: feedbackVisibilityValidator,
  targetWithdrawn: v.boolean(),
  parentVisibility: feedbackVisibilityValidator,
  discussionLocked: v.boolean(),
  targetAuthorHandle: v.optional(v.string()),
  targetAuthorDisplayName: v.string(),
  authorSuspendedOnBoard: v.boolean(),
  authorSuspendedInstallation: v.boolean(),
  authorIsOwner: v.boolean(),
  reportCount: v.number(),
  spamSignals: v.array(v.string()),
  latestReasonCategory: v.optional(reportReasonCategoryValidator),
  latestReason: v.string(),
  reports: v.array(queueReportPreviewValidator),
  resolutionReason: v.optional(v.string()),
  resolvedByHandle: v.optional(v.string()),
  resolvedByDisplayName: v.optional(v.string()),
  resolvedAt: v.optional(v.number()),
  version: v.number(),
  createdAt: v.number(),
  updatedAt: v.number(),
});

const boardSuspensionEntryValidator = v.object({
  id: v.string(),
  boardId: v.string(),
  boardSlug: v.string(),
  boardName: v.string(),
  participantHandle: v.string(),
  participantDisplayName: v.string(),
  reason: v.string(),
  suspendedAt: v.number(),
  suspendedByDisplayName: v.optional(v.string()),
});

function excerptText(value: string, maxLen = 180): string {
  const collapsed = value.trim().replace(/\s+/g, " ");
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

function isQueueRowBeforeCursor(
  row: { readonly _id: string; readonly createdAt: number },
  beforeCreatedAt: number | undefined,
  beforeId: string | undefined,
): boolean {
  if (beforeCreatedAt === undefined) return true;
  if (row.createdAt < beforeCreatedAt) return true;
  if (row.createdAt > beforeCreatedAt) return false;
  return beforeId !== undefined && convexId(row) < beforeId;
}

async function findOpenQueueItemForTarget(
  ctx: QueryCtx | MutationCtx,
  targetKind: ModerationTargetKind,
  feedbackItemId: Id<"feedbackItems">,
  commentId?: Id<"feedbackComments">,
): Promise<Doc<"moderationQueueItems"> | null> {
  if (targetKind === "comment" && commentId) {
    return await ctx.db
      .query("moderationQueueItems")
      .withIndex("by_comment_and_disposition", (q) =>
        q.eq("commentId", commentId).eq("disposition", "open"),
      )
      .filter((q) => q.eq(q.field("targetKind"), "comment"))
      .first();
  }
  return await ctx.db
    .query("moderationQueueItems")
    .withIndex("by_feedback_item_kind_and_disposition", (q) =>
      q
        .eq("feedbackItemId", feedbackItemId)
        .eq("targetKind", "submission")
        .eq("disposition", "open"),
    )
    .first();
}

// Bounds rapid submission and comment bursts for non-managers and returns the short-window burst count
// so suspected spam can be surfaced for review without automatically taking down posts.
export async function enforceContentBurstLimit(
  ctx: MutationCtx,
  options: {
    readonly actor: AuthenticatedActor;
    readonly board: Doc<"boards">;
    readonly targetKind: ModerationTargetKind;
    readonly nowMs: number;
  },
): Promise<{ readonly recentBurstCount: number }> {
  const boardId = convexId(options.board);
  if (canManageBoard(options.actor, boardId)) {
    return { recentBurstCount: 0 };
  }

  const maxRequests =
    options.targetKind === "submission"
      ? COMMUNITY_MODERATION_LIMITS.submissionBurstMax
      : COMMUNITY_MODERATION_LIMITS.commentBurstMax;
  const windowMs =
    options.targetKind === "submission"
      ? COMMUNITY_MODERATION_LIMITS.submissionBurstWindowMs
      : COMMUNITY_MODERATION_LIMITS.commentBurstWindowMs;
  const spamWindowMs =
    options.targetKind === "submission"
      ? COMMUNITY_MODERATION_LIMITS.submissionSpamBurstWindowMs
      : COMMUNITY_MODERATION_LIMITS.commentSpamBurstWindowMs;
  const bucketKey = `burst:${options.targetKind}:${boardId}:${options.actor.authUserId}`;

  await enforceSlidingRateLimits(
    ctx,
    [
      {
        scope: "account",
        bucketKey,
        maxRequests,
        windowMs,
      },
    ],
    {
      nowMs: options.nowMs,
      message: "Posting limit reached. Wait before submitting again.",
    },
  );

  const bucket = await ctx.db
    .query("writeRateLimits")
    .withIndex("by_bucket_key", (q) => q.eq("bucketKey", bucketKey))
    .unique();
  const spamCutoff = options.nowMs - spamWindowMs;
  const recentBurstCount = (bucket?.timestamps ?? []).filter(
    (timestamp) => timestamp > spamCutoff,
  ).length;
  return { recentBurstCount };
}

// Evaluates deterministic suspected-spam signals after a submission or comment is created
// and surfaces an open review item in the moderation queue without taking down the post.
export async function flagSuspectedSpamIfNeeded(
  ctx: MutationCtx,
  options: {
    readonly actor: AuthenticatedActor;
    readonly participant: Doc<"participants">;
    readonly board: Doc<"boards">;
    readonly targetKind: ModerationTargetKind;
    readonly feedbackItem: Doc<"feedbackItems">;
    readonly comment?: Doc<"feedbackComments"> | undefined;
    readonly recentBurstCount: number;
    readonly nowMs: number;
  },
): Promise<readonly string[]> {
  const boardId = convexId(options.board);
  if (canManageBoard(options.actor, boardId)) {
    return [];
  }

  const signals: string[] = [];
  const burstThreshold =
    options.targetKind === "submission"
      ? COMMUNITY_MODERATION_LIMITS.submissionSpamBurstThreshold
      : COMMUNITY_MODERATION_LIMITS.commentSpamBurstThreshold;
  if (options.recentBurstCount >= burstThreshold) {
    signals.push(options.targetKind === "submission" ? "submission_burst" : "comment_burst");
  }

  const combinedText =
    options.targetKind === "comment" && options.comment
      ? options.comment.body
      : `${options.feedbackItem.title} ${options.feedbackItem.summary}`;

  if (countExternalUrls(combinedText) >= COMMUNITY_MODERATION_LIMITS.excessiveLinksThreshold) {
    signals.push("excessive_links");
  }

  const fingerprint = normalizeSpamFingerprint(combinedText);
  if (fingerprint.length >= 12) {
    const duplicateCutoff = options.nowMs - COMMUNITY_MODERATION_LIMITS.submissionBurstWindowMs;
    if (options.targetKind === "submission") {
      const recent = await ctx.db
        .query("feedbackItems")
        .withIndex("by_project_and_author", (q) =>
          q.eq("projectSlug", options.board.slug).eq("authorHandle", options.participant.handle),
        )
        .order("desc")
        .take(10);
      const currentId = convexId(options.feedbackItem);
      const hasDuplicate = recent.some((candidate) => {
        if (convexId(candidate) === currentId) return false;
        if (candidate.createdAt < duplicateCutoff) return false;
        return normalizeSpamFingerprint(`${candidate.title} ${candidate.summary}`) === fingerprint;
      });
      if (hasDuplicate) {
        signals.push("duplicate_content");
      }
    } else if (options.comment) {
      const recent = await ctx.db
        .query("feedbackComments")
        .withIndex("by_item_and_author", (q) =>
          q
            .eq("feedbackItemId", convexId(options.feedbackItem))
            .eq("authorAuthUserId", options.actor.authUserId),
        )
        .order("desc")
        .take(10);
      const currentCommentId = convexId(options.comment);
      const hasDuplicate = recent.some((candidate) => {
        if (convexId(candidate) === currentCommentId) return false;
        if (candidate.createdAt < duplicateCutoff) return false;
        return normalizeSpamFingerprint(candidate.body) === fingerprint;
      });
      if (hasDuplicate) {
        signals.push("duplicate_content");
      }
    }
  }

  if (signals.length === 0) {
    return [];
  }

  const itemId = convexId(options.feedbackItem);
  const commentId = options.comment ? convexId(options.comment) : undefined;
  const existing = await findOpenQueueItemForTarget(ctx, options.targetKind, itemId, commentId);
  const reasonSummary = `Automated review flagged suspected spam (${signals.join(", ")})`;

  if (existing) {
    const mergedSignals = [...new Set([...existing.spamSignals, ...signals])];
    await ctx.db.patch(convexId(existing), {
      spamSignals: mergedSignals,
      updatedAt: options.nowMs,
    });
  } else {
    await ctx.db.insert("moderationQueueItems", {
      boardId,
      boardSlug: options.board.slug,
      boardName: options.board.name,
      targetKind: options.targetKind,
      sourceKind: "suspected_spam",
      disposition: "open",
      feedbackItemId: itemId,
      ...(commentId !== undefined ? { commentId } : {}),
      targetSlug: options.feedbackItem.slug,
      targetTitle: options.feedbackItem.title,
      targetExcerpt:
        options.targetKind === "comment" && options.comment
          ? excerptText(options.comment.body)
          : excerptText(options.feedbackItem.summary),
      targetAuthorAuthUserId: options.actor.authUserId,
      targetAuthorHandle: options.participant.handle,
      targetAuthorDisplayName: options.participant.displayName,
      reportCount: 0,
      spamSignals: signals,
      latestReason: reasonSummary,
      version: 1,
      createdAt: options.nowMs,
      updatedAt: options.nowMs,
    });
  }

  return signals;
}

async function deleteModerationRecordsBatch(
  ctx: MutationCtx,
  feedbackItemId: Id<"feedbackItems">,
): Promise<boolean> {
  const batchSize = COMMUNITY_MODERATION_LIMITS.cleanupBatchSize;
  const reports = await ctx.db
    .query("moderationReports")
    .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", feedbackItemId))
    .take(batchSize + 1);
  for (const report of reports.slice(0, batchSize)) {
    await ctx.db.delete(convexId(report));
  }
  const queueItems = await ctx.db
    .query("moderationQueueItems")
    .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", feedbackItemId))
    .take(batchSize + 1);
  for (const entry of queueItems.slice(0, batchSize)) {
    await ctx.db.delete(convexId(entry));
  }
  return reports.length > batchSize || queueItems.length > batchSize;
}

export async function deleteModerationRecordsForFeedbackItem(
  ctx: MutationCtx,
  feedbackItemId: Id<"feedbackItems">,
): Promise<void> {
  const hasMore = await deleteModerationRecordsBatch(ctx, feedbackItemId);
  if (hasMore) {
    await ctx.scheduler.runAfter(0, internal.moderation.cleanupDeletedItemModeration, {
      feedbackItemId,
    });
  }
}

export const cleanupDeletedItemModeration = internalMutation({
  args: { feedbackItemId: v.id("feedbackItems") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const hasMore = await deleteModerationRecordsBatch(ctx, args.feedbackItemId);
    if (hasMore) {
      await ctx.scheduler.runAfter(0, internal.moderation.cleanupDeletedItemModeration, {
        feedbackItemId: args.feedbackItemId,
      });
    }
    return null;
  },
});

// Single authoritative chokepoint for installation-wide participant suspension/reinstatement.
export async function applyInstallationSuspension(
  ctx: MutationCtx,
  options: {
    readonly actor: AuthenticatedActor;
    readonly target: Doc<"participants">;
    readonly suspended: boolean;
    readonly reason: string;
    readonly nowMs: number;
    readonly queueItemId?: Id<"moderationQueueItems"> | undefined;
  },
): Promise<{ readonly participantHandle: string; readonly suspended: boolean }> {
  const { actor, target, suspended, nowMs, queueItemId } = options;
  const reason = validateModerationReason(options.reason);

  if (suspended) {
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
      suspendedAt: nowMs,
      suspendedReason: reason,
      suspendedByAuthUserId: actor.authUserId,
      updatedAt: nowMs,
    });
    await recordAuditLog(ctx, {
      action: "participant.suspend",
      actor,
      targetAuthUserId: target.authUserId,
      targetHandle: target.handle,
      targetDisplayName: target.displayName,
      summary: `Suspended account ${target.displayName}`,
      metadata: {
        scope: "installation",
        outcome: "participant_suspended",
        reason,
        ...(queueItemId ? { queueItemId } : {}),
      },
      nowMs,
    });
  } else {
    await ctx.db.patch(convexId(target), {
      suspendedAt: undefined,
      suspendedReason: undefined,
      suspendedByAuthUserId: undefined,
      updatedAt: nowMs,
    });
    await recordAuditLog(ctx, {
      action: "participant.unsuspend",
      actor,
      targetAuthUserId: target.authUserId,
      targetHandle: target.handle,
      targetDisplayName: target.displayName,
      summary: `Restored account ${target.displayName}`,
      metadata: {
        scope: "installation",
        outcome: "participant_reinstated",
        reason,
        ...(queueItemId ? { queueItemId } : {}),
      },
      nowMs,
    });
  }

  return {
    participantHandle: target.handle,
    suspended,
  };
}

// Single authoritative chokepoint for board-scoped participant suspension/reinstatement.
async function applyBoardSuspension(
  ctx: MutationCtx,
  options: {
    readonly actor: AuthenticatedActor;
    readonly board: Doc<"boards">;
    readonly target: Doc<"participants">;
    readonly suspended: boolean;
    readonly reason: string;
    readonly nowMs: number;
    readonly queueItemId?: Id<"moderationQueueItems"> | undefined;
  },
): Promise<{
  readonly boardId: string;
  readonly participantHandle: string;
  readonly suspended: boolean;
}> {
  const { actor, board, target, suspended, nowMs, queueItemId } = options;
  const reason = validateModerationReason(options.reason);
  const boardId = convexId(board);

  if (suspended) {
    if (target.authUserId === actor.authUserId) {
      throw communityError("forbidden", "You cannot suspend your own account on a board.");
    }
    const [targetOwnerRole, targetBoardGrant] = await Promise.all([
      ctx.db
        .query("installationRoles")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", target.authUserId))
        .unique(),
      ctx.db
        .query("boardGrants")
        .withIndex("by_board_and_user", (q) =>
          q.eq("boardId", boardId).eq("authUserId", target.authUserId),
        )
        .unique(),
    ]);
    if (targetOwnerRole) {
      throw communityError(
        "forbidden",
        "Installation owners cannot be suspended at the board level.",
      );
    }
    if (targetBoardGrant && !actor.isOwner) {
      throw communityError("forbidden", "Only installation owners can suspend a board maintainer.");
    }

    const existing = await ctx.db
      .query("boardSuspensions")
      .withIndex("by_board_and_user", (q) =>
        q.eq("boardId", boardId).eq("authUserId", target.authUserId),
      )
      .unique();
    if (existing) {
      await ctx.db.patch(convexId(existing), {
        reason,
        suspendedAt: nowMs,
        suspendedByAuthUserId: actor.authUserId,
        updatedAt: nowMs,
      });
    } else {
      await ctx.db.insert("boardSuspensions", {
        boardId,
        authUserId: target.authUserId,
        reason,
        suspendedAt: nowMs,
        suspendedByAuthUserId: actor.authUserId,
        updatedAt: nowMs,
      });
    }

    await recordAuditLog(ctx, {
      action: "moderation.board_suspend",
      actor,
      targetAuthUserId: target.authUserId,
      targetHandle: target.handle,
      targetDisplayName: target.displayName,
      boardId,
      boardSlug: board.slug,
      boardName: board.name,
      summary: `Suspended ${target.displayName} on ${board.name}`,
      metadata: {
        scope: "board",
        outcome: "participant_suspended",
        reason,
        ...(queueItemId ? { queueItemId } : {}),
      },
      nowMs,
    });
  } else {
    const existing = await ctx.db
      .query("boardSuspensions")
      .withIndex("by_board_and_user", (q) =>
        q.eq("boardId", boardId).eq("authUserId", target.authUserId),
      )
      .unique();
    if (existing) {
      await ctx.db.delete(convexId(existing));
    }

    await recordAuditLog(ctx, {
      action: "moderation.board_reinstate",
      actor,
      targetAuthUserId: target.authUserId,
      targetHandle: target.handle,
      targetDisplayName: target.displayName,
      boardId,
      boardSlug: board.slug,
      boardName: board.name,
      summary: `Reinstated ${target.displayName} on ${board.name}`,
      metadata: {
        scope: "board",
        outcome: "participant_reinstated",
        reason,
        ...(queueItemId ? { queueItemId } : {}),
      },
      nowMs,
    });
  }

  return {
    boardId,
    participantHandle: target.handle,
    suspended,
  };
}

// Single authoritative chokepoint for hiding, restoring, and locking/unlocking submissions and comments.
// Restoration never overrides a hidden parent item or an archived/unpublished board.
async function applyContentModeration(
  ctx: MutationCtx,
  options: {
    readonly actor: AuthenticatedActor;
    readonly board: Doc<"boards">;
    readonly targetKind: ModerationTargetKind;
    readonly feedbackItemId: Id<"feedbackItems">;
    readonly commentId?: Id<"feedbackComments"> | undefined;
    readonly action: DirectContentModerationAction;
    readonly expectedVersion?: number | undefined;
    readonly reason: string;
    readonly nowMs: number;
    readonly queueItemId?: Id<"moderationQueueItems"> | undefined;
  },
): Promise<{
  readonly visibility: "public" | "hidden" | "removed";
  readonly discussionLocked: boolean;
  readonly version: number;
  readonly effectivePublic: boolean;
  readonly outcome: ModerationOutcome;
}> {
  const { actor, board, targetKind, feedbackItemId, commentId, action, expectedVersion, nowMs } =
    options;
  const reason = validateModerationReason(options.reason);
  const boardId = convexId(board);

  const item = await ctx.db.get(feedbackItemId);
  if (
    !item ||
    (item.boardId !== undefined ? item.boardId !== boardId : item.projectSlug !== board.slug)
  ) {
    throw communityError("not_found", "Request not found on this board.");
  }

  if (action === "lock_discussion" || action === "unlock_discussion") {
    if (isFeedbackItemMerged(item)) {
      throw communityError(
        "version_conflict",
        "This request was merged into another request. Reload the canonical request to moderate it.",
      );
    }
    if (getFeedbackItemVisibility(item) === "removed") {
      throw communityError("conflict", "Removed requests cannot be moderated.");
    }
    const currentVersion =
      expectedVersion !== undefined
        ? assertFeedbackItemVersion(item, expectedVersion)
        : (item.version ?? 1);
    const nextLocked = action === "lock_discussion";
    const nextVersion = currentVersion + 1;
    await ctx.db.patch(feedbackItemId, {
      discussionLocked: nextLocked,
      discussionLockedAt: nextLocked ? nowMs : undefined,
      discussionLockedByAuthUserId: nextLocked ? actor.authUserId : undefined,
      discussionLockReason: nextLocked ? reason : undefined,
      version: nextVersion,
      updatedAt: nowMs,
    });

    const outcome: ModerationOutcome = nextLocked ? "discussion_locked" : "discussion_unlocked";
    await recordAuditLog(ctx, {
      action: nextLocked ? "moderation.discussion_lock" : "moderation.discussion_unlock",
      actor,
      targetAuthUserId: item.authorAuthUserId,
      targetHandle: item.authorHandle,
      targetDisplayName: item.authorName,
      boardId,
      boardSlug: board.slug,
      boardName: board.name,
      summary: nextLocked
        ? `Locked discussion on ${item.slug} in ${board.name}`
        : `Unlocked discussion on ${item.slug} in ${board.name}`,
      metadata: {
        targetKind: "submission",
        targetId: feedbackItemId,
        targetSlug: item.slug,
        outcome,
        reason,
        ...(options.queueItemId ? { queueItemId: options.queueItemId } : {}),
      },
      nowMs,
    });

    return {
      visibility: getFeedbackItemVisibility(item),
      discussionLocked: nextLocked,
      version: nextVersion,
      effectivePublic: isFeedbackItemPublished(board, item),
      outcome,
    };
  }

  if (targetKind === "comment") {
    if (!commentId) {
      throw communityError("not_found", "Comment not found.");
    }
    const comment = await ctx.db.get(commentId);
    if (!comment || comment.boardId !== boardId) {
      throw communityError("not_found", "Comment not found on this board.");
    }
    const [resolvedCommentParent, resolvedTargetItem] = await Promise.all([
      resolveCanonicalFeedbackItemById(ctx, comment.feedbackItemId),
      resolveCanonicalFeedbackItemById(ctx, feedbackItemId),
    ]);
    const canonicalParent = resolvedCommentParent?.canonicalItem ?? null;
    if (
      !canonicalParent ||
      !resolvedTargetItem ||
      resolvedCommentParent!.canonicalItemId !== resolvedTargetItem.canonicalItemId
    ) {
      throw communityError("not_found", "Comment not found on this board.");
    }
    const prevVisibility = getCommentVisibility(comment);
    if (prevVisibility === "removed" || isCommentWithdrawn(comment)) {
      throw communityError("conflict", "Withdrawn or removed comments cannot be moderated.");
    }
    const currentVersion =
      expectedVersion !== undefined
        ? assertCommentVersion(comment, expectedVersion)
        : comment.version;
    const nextVisibility = action === "hide" ? "hidden" : "public";
    const nextVersion = currentVersion + 1;

    await ctx.db.patch(commentId, {
      visibility: nextVisibility,
      moderatedAt: nowMs,
      moderatedByAuthUserId: actor.authUserId,
      moderationReason: reason,
      version: nextVersion,
      updatedAt: nowMs,
    });

    const countOwner = await ctx.db.get(comment.feedbackItemId);
    if (countOwner) {
      if (prevVisibility === "public" && nextVisibility === "hidden") {
        await ctx.db.patch(convexId(countOwner), {
          commentCount: Math.max(0, countOwner.commentCount - 1),
          updatedAt: nowMs,
        });
      } else if (prevVisibility === "hidden" && nextVisibility === "public") {
        await ctx.db.patch(convexId(countOwner), {
          commentCount: countOwner.commentCount + 1,
          updatedAt: nowMs,
        });
      }
    }

    // Restoration NEVER overrides a hidden canonical parent item or an archived/unpublished board.
    const effectivePublic = isCommentPublished(board, canonicalParent, {
      visibility: nextVisibility,
      withdrawnAt: comment.withdrawnAt,
      retainPlaceholder: comment.retainPlaceholder,
    });
    const outcome: ModerationOutcome =
      nextVisibility === "hidden" ? "content_hidden" : "content_restored";

    await recordAuditLog(ctx, {
      action:
        nextVisibility === "hidden" ? "moderation.content_hide" : "moderation.content_restore",
      actor,
      targetAuthUserId: comment.authorAuthUserId,
      targetHandle: comment.authorHandle,
      targetDisplayName: comment.authorName,
      boardId,
      boardSlug: board.slug,
      boardName: board.name,
      summary:
        nextVisibility === "hidden"
          ? `Hidden comment on ${canonicalParent.slug} in ${board.name}`
          : `Restored comment on ${canonicalParent.slug} in ${board.name}`,
      metadata: {
        targetKind: "comment",
        targetId: commentId,
        feedbackItemId: convexId(canonicalParent),
        targetSlug: canonicalParent.slug,
        outcome,
        effectivePublic,
        reason,
        ...(options.queueItemId ? { queueItemId: options.queueItemId } : {}),
      },
      nowMs,
    });

    return {
      visibility: nextVisibility,
      discussionLocked: isDiscussionLocked(canonicalParent),
      version: nextVersion,
      effectivePublic,
      outcome,
    };
  }

  // targetKind === "submission"
  if (isFeedbackItemMerged(item)) {
    throw communityError(
      "version_conflict",
      "This request was merged into another request. Reload the canonical request to moderate it.",
    );
  }
  const prevVisibility = getFeedbackItemVisibility(item);
  if (prevVisibility === "removed") {
    throw communityError("conflict", "Removed requests cannot be moderated.");
  }
  const currentVersion =
    expectedVersion !== undefined
      ? assertFeedbackItemVersion(item, expectedVersion)
      : (item.version ?? 1);
  const nextVisibility = action === "hide" ? "hidden" : "public";
  const nextPublished = nextVisibility === "public";
  const nextVersion = currentVersion + 1;

  await ctx.db.patch(feedbackItemId, {
    visibility: nextVisibility,
    published: nextPublished,
    moderatedAt: nowMs,
    moderatedByAuthUserId: actor.authUserId,
    moderationReason: reason,
    version: nextVersion,
    updatedAt: nowMs,
  });

  if (prevVisibility !== nextVisibility) {
    let nextPublishedCount: number;
    if (board.publishedItemCount !== undefined) {
      nextPublishedCount =
        nextVisibility === "hidden"
          ? Math.max(0, board.publishedItemCount - 1)
          : board.publishedItemCount + 1;
    } else {
      const remaining = await ctx.db
        .query("feedbackItems")
        .withIndex("by_project", (q) => q.eq("projectSlug", board.slug))
        .filter((q) =>
          q.and(
            q.neq(q.field("published"), false),
            q.neq(q.field("visibility"), "hidden"),
            q.neq(q.field("visibility"), "removed"),
          ),
        )
        .take(COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard);
      nextPublishedCount = remaining.length;
    }
    await ctx.db.patch(boardId, {
      publishedItemCount: nextPublishedCount,
      updatedAt: nowMs,
    });
  }

  // Restoration NEVER overrides an archived or unpublished board.
  const effectivePublic = isFeedbackItemPublished(board, {
    visibility: nextVisibility,
    published: nextPublished,
  });
  const outcome: ModerationOutcome =
    nextVisibility === "hidden" ? "content_hidden" : "content_restored";

  await recordAuditLog(ctx, {
    action: nextVisibility === "hidden" ? "moderation.content_hide" : "moderation.content_restore",
    actor,
    targetAuthUserId: item.authorAuthUserId,
    targetHandle: item.authorHandle,
    targetDisplayName: item.authorName,
    boardId,
    boardSlug: board.slug,
    boardName: board.name,
    summary:
      nextVisibility === "hidden"
        ? `Hidden request ${item.slug} in ${board.name}`
        : `Restored request ${item.slug} in ${board.name}`,
    metadata: {
      targetKind: "submission",
      targetId: feedbackItemId,
      targetSlug: item.slug,
      outcome,
      effectivePublic,
      reason,
      ...(options.queueItemId ? { queueItemId: options.queueItemId } : {}),
    },
    nowMs,
  });

  return {
    visibility: nextVisibility,
    discussionLocked: isDiscussionLocked(item),
    version: nextVersion,
    effectivePublic,
    outcome,
  };
}

// Signed-in members report a published request or reply with a reason.
// Bounds repeated reports, suppresses duplicate reports by the same member on an open case,
// and never automatically takes down the reported post.
export const reportContent = mutation({
  args: {
    boardId: v.string(),
    targetKind: moderationTargetKindValidator,
    targetId: v.string(),
    reasonCategory: v.optional(reportReasonCategoryValidator),
    reason: v.string(),
  },
  returns: v.object({
    queueItemId: v.string(),
    status: v.union(v.literal("submitted"), v.literal("duplicate_suppressed")),
    suppressed: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);
    const board = await resolveExistingBoard(ctx, args.boardId);
    const boardId = convexId(board);
    assertNotSuspendedOnBoard(actor, boardId);

    if (!isBoardPublished(board)) {
      if (!canManageBoard(actor, boardId)) {
        throw communityError("not_found", "Board not found.");
      }
      throw communityError("participation_disabled", "Reporting is closed on this board.");
    }

    const reasonCategory: ReportReasonCategory = args.reasonCategory ?? "other";
    const reason = validateModerationReason(args.reason);

    let feedbackItem: Doc<"feedbackItems">;
    let comment: Doc<"feedbackComments"> | undefined;

    if (args.targetKind === "submission") {
      const resolved = await resolveCanonicalFeedbackItemForBoard(ctx, board, args.targetId);
      const loaded = resolved?.canonicalItem ?? null;
      if (!loaded || !isFeedbackItemPublished(board, loaded)) {
        throw communityError("not_found", "Request not found.");
      }
      feedbackItem = loaded;
    } else {
      const commentId = ctx.db.normalizeId("feedbackComments", args.targetId);
      const loadedComment = commentId ? await ctx.db.get(commentId) : null;
      if (!loadedComment || loadedComment.boardId !== boardId) {
        throw communityError("not_found", "Comment not found.");
      }
      const resolvedParent = await resolveCanonicalFeedbackItemById(
        ctx,
        loadedComment.feedbackItemId,
      );
      const parentItem = resolvedParent?.canonicalItem ?? null;
      if (
        !parentItem ||
        !isCommentPublished(board, parentItem, loadedComment) ||
        isCommentWithdrawn(loadedComment)
      ) {
        throw communityError("not_found", "Comment not found.");
      }
      feedbackItem = parentItem;
      comment = loadedComment;
    }

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });
    await enforceSlidingRateLimits(
      ctx,
      [
        {
          scope: "account",
          bucketKey: `report:account:${actor.authUserId}`,
          maxRequests: COMMUNITY_MODERATION_LIMITS.reportAccountMax,
          windowMs: COMMUNITY_MODERATION_LIMITS.reportAccountWindowMs,
        },
        {
          scope: "board",
          bucketKey: `report:board:${boardId}`,
          maxRequests: COMMUNITY_MODERATION_LIMITS.reportBoardMax,
          windowMs: COMMUNITY_MODERATION_LIMITS.reportBoardWindowMs,
        },
      ],
      {
        nowMs: now,
        message: "Report limit reached. Wait before reporting again.",
      },
    );

    const participant = await ensureParticipantRecord(ctx, actor, now);
    const feedbackItemId = convexId(feedbackItem);
    const commentId = comment ? convexId(comment) : undefined;
    const existingQueue = await findOpenQueueItemForTarget(
      ctx,
      args.targetKind,
      feedbackItemId,
      commentId,
    );

    if (existingQueue) {
      const existingQueueId = convexId(existingQueue);
      const duplicateReport = await ctx.db
        .query("moderationReports")
        .withIndex("by_queue_item_and_reporter", (q) =>
          q.eq("queueItemId", existingQueueId).eq("reporterAuthUserId", actor.authUserId),
        )
        .unique();
      if (duplicateReport) {
        return {
          queueItemId: existingQueueId,
          status: "duplicate_suppressed" as const,
          suppressed: true,
        };
      }

      await ctx.db.insert("moderationReports", {
        boardId,
        queueItemId: existingQueueId,
        targetKind: args.targetKind,
        feedbackItemId,
        ...(commentId !== undefined ? { commentId } : {}),
        reporterAuthUserId: actor.authUserId,
        reporterHandle: participant.handle,
        reporterDisplayName: participant.displayName,
        reasonCategory,
        reason,
        createdAt: now,
      });

      const nextReportCount = existingQueue.reportCount + 1;
      const nextSignals =
        nextReportCount >= 2 && !existingQueue.spamSignals.includes("multiple_reports")
          ? [...existingQueue.spamSignals, "multiple_reports"]
          : existingQueue.spamSignals;

      await ctx.db.patch(existingQueueId, {
        reportCount: nextReportCount,
        spamSignals: nextSignals,
        latestReasonCategory: reasonCategory,
        latestReason: reason,
        updatedAt: now,
      });

      return {
        queueItemId: existingQueueId,
        status: "submitted" as const,
        suppressed: false,
      };
    }

    const queueItemId = await ctx.db.insert("moderationQueueItems", {
      boardId,
      boardSlug: board.slug,
      boardName: board.name,
      targetKind: args.targetKind,
      sourceKind: "report",
      disposition: "open",
      feedbackItemId,
      ...(commentId !== undefined ? { commentId } : {}),
      targetSlug: feedbackItem.slug,
      targetTitle: feedbackItem.title,
      targetExcerpt:
        args.targetKind === "comment" && comment
          ? excerptText(comment.body)
          : excerptText(feedbackItem.summary),
      ...(args.targetKind === "comment" && comment
        ? {
            targetAuthorAuthUserId: comment.authorAuthUserId,
            ...(comment.authorHandle ? { targetAuthorHandle: comment.authorHandle } : {}),
            targetAuthorDisplayName: comment.authorName,
          }
        : {
            ...(feedbackItem.authorAuthUserId
              ? { targetAuthorAuthUserId: feedbackItem.authorAuthUserId }
              : {}),
            ...(feedbackItem.authorHandle ? { targetAuthorHandle: feedbackItem.authorHandle } : {}),
            targetAuthorDisplayName: feedbackItem.authorName,
          }),
      reportCount: 1,
      spamSignals: [],
      latestReasonCategory: reasonCategory,
      latestReason: reason,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    await ctx.db.insert("moderationReports", {
      boardId,
      queueItemId,
      targetKind: args.targetKind,
      feedbackItemId,
      ...(commentId !== undefined ? { commentId } : {}),
      reporterAuthUserId: actor.authUserId,
      reporterHandle: participant.handle,
      reporterDisplayName: participant.displayName,
      reasonCategory,
      reason,
      createdAt: now,
    });

    return {
      queueItemId,
      status: "submitted" as const,
      suppressed: false,
    };
  },
});

async function queryQueueForBoard(
  ctx: QueryCtx,
  boardId: Id<"boards">,
  options: {
    readonly targetKind?: ModerationTargetKind | undefined;
    readonly sourceKind?: ModerationQueueSource | undefined;
    readonly disposition?: ModerationDisposition | undefined;
    readonly limit: number;
    readonly beforeCreatedAt?: number | undefined;
    readonly beforeId?: string | undefined;
  },
): Promise<Doc<"moderationQueueItems">[]> {
  const { targetKind, sourceKind, disposition, limit, beforeCreatedAt, beforeId } = options;

  if (sourceKind) {
    if (disposition) {
      const rows = await ctx.db
        .query("moderationQueueItems")
        .withIndex("by_board_disposition_source_and_created_at", (q) => {
          const scoped = q
            .eq("boardId", boardId)
            .eq("disposition", disposition)
            .eq("sourceKind", sourceKind);
          if (beforeCreatedAt === undefined) return scoped;
          return beforeId !== undefined
            ? scoped.lte("createdAt", beforeCreatedAt)
            : scoped.lt("createdAt", beforeCreatedAt);
        })
        .order("desc")
        .take(targetKind ? limit * 2 : limit);
      return targetKind
        ? rows.filter((row) => row.targetKind === targetKind).slice(0, limit)
        : rows;
    }
    const rows = await ctx.db
      .query("moderationQueueItems")
      .withIndex("by_board_source_and_created_at", (q) => {
        const scoped = q.eq("boardId", boardId).eq("sourceKind", sourceKind);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc")
      .take(targetKind ? limit * 2 : limit);
    return targetKind ? rows.filter((row) => row.targetKind === targetKind).slice(0, limit) : rows;
  }

  if (targetKind) {
    if (disposition) {
      return await ctx.db
        .query("moderationQueueItems")
        .withIndex("by_board_disposition_target_kind_and_created_at", (q) => {
          const scoped = q
            .eq("boardId", boardId)
            .eq("disposition", disposition)
            .eq("targetKind", targetKind);
          if (beforeCreatedAt === undefined) return scoped;
          return beforeId !== undefined
            ? scoped.lte("createdAt", beforeCreatedAt)
            : scoped.lt("createdAt", beforeCreatedAt);
        })
        .order("desc")
        .take(limit);
    }
    return await ctx.db
      .query("moderationQueueItems")
      .withIndex("by_board_target_kind_and_created_at", (q) => {
        const scoped = q.eq("boardId", boardId).eq("targetKind", targetKind);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc")
      .take(limit);
  }

  if (disposition) {
    return await ctx.db
      .query("moderationQueueItems")
      .withIndex("by_board_disposition_and_created_at", (q) => {
        const scoped = q.eq("boardId", boardId).eq("disposition", disposition);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc")
      .take(limit);
  }

  return await ctx.db
    .query("moderationQueueItems")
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

async function queryGlobalQueue(
  ctx: QueryCtx,
  options: {
    readonly targetKind?: ModerationTargetKind | undefined;
    readonly sourceKind?: ModerationQueueSource | undefined;
    readonly disposition?: ModerationDisposition | undefined;
    readonly limit: number;
    readonly beforeCreatedAt?: number | undefined;
    readonly beforeId?: string | undefined;
  },
): Promise<Doc<"moderationQueueItems">[]> {
  const { targetKind, sourceKind, disposition, limit, beforeCreatedAt, beforeId } = options;

  if (sourceKind) {
    if (disposition) {
      const rows = await ctx.db
        .query("moderationQueueItems")
        .withIndex("by_disposition_source_and_created_at", (q) => {
          const scoped = q.eq("disposition", disposition).eq("sourceKind", sourceKind);
          if (beforeCreatedAt === undefined) return scoped;
          return beforeId !== undefined
            ? scoped.lte("createdAt", beforeCreatedAt)
            : scoped.lt("createdAt", beforeCreatedAt);
        })
        .order("desc")
        .take(targetKind ? limit * 2 : limit);
      return targetKind
        ? rows.filter((row) => row.targetKind === targetKind).slice(0, limit)
        : rows;
    }
    const rows = await ctx.db
      .query("moderationQueueItems")
      .withIndex("by_source_and_created_at", (q) => {
        const scoped = q.eq("sourceKind", sourceKind);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc")
      .take(targetKind ? limit * 2 : limit);
    return targetKind ? rows.filter((row) => row.targetKind === targetKind).slice(0, limit) : rows;
  }

  if (targetKind) {
    if (disposition) {
      return await ctx.db
        .query("moderationQueueItems")
        .withIndex("by_disposition_target_kind_and_created_at", (q) => {
          const scoped = q.eq("disposition", disposition).eq("targetKind", targetKind);
          if (beforeCreatedAt === undefined) return scoped;
          return beforeId !== undefined
            ? scoped.lte("createdAt", beforeCreatedAt)
            : scoped.lt("createdAt", beforeCreatedAt);
        })
        .order("desc")
        .take(limit);
    }
    return await ctx.db
      .query("moderationQueueItems")
      .withIndex("by_target_kind_and_created_at", (q) => {
        const scoped = q.eq("targetKind", targetKind);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc")
      .take(limit);
  }

  if (disposition) {
    return await ctx.db
      .query("moderationQueueItems")
      .withIndex("by_disposition_and_created_at", (q) => {
        const scoped = q.eq("disposition", disposition);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc")
      .take(limit);
  }

  return await ctx.db
    .query("moderationQueueItems")
    .withIndex("by_created_at", (q) => {
      if (beforeCreatedAt === undefined) return q;
      return beforeId !== undefined
        ? q.lte("createdAt", beforeCreatedAt)
        : q.lt("createdAt", beforeCreatedAt);
    })
    .order("desc")
    .take(limit);
}

// Private indexed moderation queue query for authorized board maintainers and installation owners.
export const listQueue = query({
  args: {
    boardId: v.optional(v.string()),
    boardSlug: v.optional(v.string()),
    targetKind: v.optional(moderationTargetKindValidator),
    sourceKind: v.optional(moderationQueueSourceValidator),
    disposition: v.optional(moderationDispositionValidator),
    limit: v.optional(v.number()),
    beforeCreatedAt: v.optional(v.number()),
    beforeId: v.optional(v.string()),
  },
  returns: v.object({
    entries: v.array(moderationQueueItemValidator),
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
            max: COMMUNITY_MODERATION_LIMITS.maxQueueLimit,
          })
        : COMMUNITY_MODERATION_LIMITS.defaultQueueLimit;

    let scopedBoardId: Id<"boards"> | undefined;
    if (args.boardId !== undefined) {
      const board = await resolveExistingBoard(ctx, args.boardId);
      if (!canManageBoard(actor, convexId(board))) {
        throw communityError("forbidden", "You do not have moderation access to this board.");
      }
      scopedBoardId = convexId(board);
    } else if (args.boardSlug !== undefined && args.boardSlug.trim().length > 0) {
      const slug = args.boardSlug.trim().toLowerCase();
      const board = await ctx.db
        .query("boards")
        .withIndex("by_slug", (q) => q.eq("slug", slug))
        .unique();
      if (!board) {
        if (!actor.isOwner) {
          throw communityError("forbidden", "You do not have moderation access to this board.");
        }
        throw communityError("not_found", "Board not found.");
      }
      if (!canManageBoard(actor, convexId(board))) {
        throw communityError("forbidden", "You do not have moderation access to this board.");
      }
      scopedBoardId = convexId(board);
    }

    const fetchSize = limit + (args.beforeId !== undefined ? 32 : 1);
    let rows: Doc<"moderationQueueItems">[];

    if (scopedBoardId) {
      rows = await queryQueueForBoard(ctx, scopedBoardId, {
        targetKind: args.targetKind,
        sourceKind: args.sourceKind,
        disposition: args.disposition,
        limit: fetchSize,
        beforeCreatedAt: args.beforeCreatedAt,
        beforeId: args.beforeId,
      });
    } else if (actor.isOwner) {
      rows = await queryGlobalQueue(ctx, {
        targetKind: args.targetKind,
        sourceKind: args.sourceKind,
        disposition: args.disposition,
        limit: fetchSize,
        beforeCreatedAt: args.beforeCreatedAt,
        beforeId: args.beforeId,
      });
    } else {
      const grantedBoardIds = [...actor.maintainerBoardIds]
        .map((rawId) => ctx.db.normalizeId("boards", rawId))
        .filter((id): id is Id<"boards"> => id !== null);
      const perBoard = await Promise.all(
        grantedBoardIds.map((boardId) =>
          queryQueueForBoard(ctx, boardId, {
            targetKind: args.targetKind,
            sourceKind: args.sourceKind,
            disposition: args.disposition,
            limit: fetchSize,
            beforeCreatedAt: args.beforeCreatedAt,
            beforeId: args.beforeId,
          }),
        ),
      );
      rows = mergeDescendingByCreatedAt(perBoard, fetchSize);
    }

    const ordered = mergeDescendingByCreatedAt([rows], rows.length).filter((row) =>
      isQueueRowBeforeCursor(row, args.beforeCreatedAt, args.beforeId),
    );
    const hasMore = ordered.length > limit;
    const page = ordered.slice(0, limit);

    const entries = await Promise.all(
      page.map(async (entry) => {
        const entryId = convexId(entry);
        const [
          board,
          resolvedItem,
          comment,
          reports,
          authorParticipant,
          boardSuspension,
          ownerRole,
        ] = await Promise.all([
          ctx.db.get(entry.boardId),
          resolveCanonicalFeedbackItemById(ctx, entry.feedbackItemId),
          entry.commentId ? ctx.db.get(entry.commentId) : Promise.resolve(null),
          ctx.db
            .query("moderationReports")
            .withIndex("by_queue_item_and_created_at", (q) => q.eq("queueItemId", entryId))
            .order("desc")
            .take(COMMUNITY_MODERATION_LIMITS.maxReportsPerQueueItemPreview),
          entry.targetAuthorAuthUserId
            ? ctx.db
                .query("participants")
                .withIndex("by_auth_user_id", (q) =>
                  q.eq("authUserId", entry.targetAuthorAuthUserId!),
                )
                .unique()
            : Promise.resolve(null),
          entry.targetAuthorAuthUserId
            ? ctx.db
                .query("boardSuspensions")
                .withIndex("by_board_and_user", (q) =>
                  q.eq("boardId", entry.boardId).eq("authUserId", entry.targetAuthorAuthUserId!),
                )
                .unique()
            : Promise.resolve(null),
          entry.targetAuthorAuthUserId
            ? ctx.db
                .query("installationRoles")
                .withIndex("by_auth_user_id", (q) =>
                  q.eq("authUserId", entry.targetAuthorAuthUserId!),
                )
                .unique()
            : Promise.resolve(null),
        ]);

        const item = resolvedItem?.canonicalItem ?? null;
        const parentVisibility = item ? getFeedbackItemVisibility(item) : ("removed" as const);
        const targetVisibility =
          entry.targetKind === "comment"
            ? comment
              ? getCommentVisibility(comment)
              : ("removed" as const)
            : parentVisibility;
        const targetWithdrawn =
          entry.targetKind === "comment" ? Boolean(comment && isCommentWithdrawn(comment)) : false;

        return {
          id: entryId,
          boardId: entry.boardId,
          boardSlug: board?.slug ?? entry.boardSlug,
          boardName: board?.name ?? entry.boardName,
          boardArchived: board?.archived === true,
          targetKind: entry.targetKind,
          sourceKind: entry.sourceKind,
          disposition: entry.disposition,
          ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
          feedbackItemId: entry.feedbackItemId,
          ...(entry.commentId !== undefined ? { commentId: entry.commentId } : {}),
          targetSlug: item?.slug ?? entry.targetSlug,
          targetTitle: item?.title ?? entry.targetTitle,
          targetExcerpt:
            entry.targetKind === "comment" && comment && !isCommentWithdrawn(comment)
              ? excerptText(comment.body)
              : entry.targetExcerpt,
          targetVisibility,
          targetWithdrawn,
          parentVisibility,
          discussionLocked: item ? isDiscussionLocked(item) : false,
          ...((authorParticipant?.handle ?? entry.targetAuthorHandle)
            ? { targetAuthorHandle: authorParticipant?.handle ?? entry.targetAuthorHandle }
            : {}),
          targetAuthorDisplayName: authorParticipant?.displayName ?? entry.targetAuthorDisplayName,
          authorSuspendedOnBoard: boardSuspension !== null,
          authorSuspendedInstallation: authorParticipant?.suspendedAt !== undefined,
          authorIsOwner: ownerRole !== null,
          reportCount: entry.reportCount,
          spamSignals: [...entry.spamSignals],
          ...(entry.latestReasonCategory !== undefined
            ? { latestReasonCategory: entry.latestReasonCategory }
            : {}),
          latestReason: entry.latestReason,
          reports: reports.map((report) => ({
            id: convexId(report),
            reporterHandle: report.reporterHandle,
            reporterDisplayName: report.reporterDisplayName,
            reasonCategory: report.reasonCategory,
            reason: report.reason,
            createdAt: report.createdAt,
          })),
          ...(entry.resolutionReason !== undefined
            ? { resolutionReason: entry.resolutionReason }
            : {}),
          ...(entry.resolvedByHandle !== undefined
            ? { resolvedByHandle: entry.resolvedByHandle }
            : {}),
          ...(entry.resolvedByDisplayName !== undefined
            ? { resolvedByDisplayName: entry.resolvedByDisplayName }
            : {}),
          ...(entry.resolvedAt !== undefined ? { resolvedAt: entry.resolvedAt } : {}),
          version: entry.version,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        };
      }),
    );

    const last = page[page.length - 1];
    return {
      entries,
      hasMore,
      ...(hasMore && last
        ? { nextBeforeCreatedAt: last.createdAt, nextBeforeId: convexId(last) }
        : {}),
    };
  },
});

// Private board-scoped suspension list for authorized board maintainers and installation owners.
export const listBoardSuspensions = query({
  args: {
    boardId: v.optional(v.string()),
    boardSlug: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: v.array(boardSuspensionEntryValidator),
  handler: async (ctx, args) => {
    const actor = await requireRestrictedViewer(ctx);
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_MODERATION_LIMITS.maxBoardSuspensionsLimit,
          })
        : COMMUNITY_MODERATION_LIMITS.maxBoardSuspensionsLimit;

    let targetBoards: Doc<"boards">[];
    if (args.boardId !== undefined) {
      const board = await resolveExistingBoard(ctx, args.boardId);
      if (!canManageBoard(actor, convexId(board))) {
        throw communityError("forbidden", "You do not have moderation access to this board.");
      }
      targetBoards = [board];
    } else if (args.boardSlug !== undefined && args.boardSlug.trim().length > 0) {
      const slug = args.boardSlug.trim().toLowerCase();
      const board = await ctx.db
        .query("boards")
        .withIndex("by_slug", (q) => q.eq("slug", slug))
        .unique();
      if (!board) {
        if (!actor.isOwner) {
          throw communityError("forbidden", "You do not have moderation access to this board.");
        }
        throw communityError("not_found", "Board not found.");
      }
      if (!canManageBoard(actor, convexId(board))) {
        throw communityError("forbidden", "You do not have moderation access to this board.");
      }
      targetBoards = [board];
    } else {
      const allBoards = await ctx.db.query("boards").take(100);
      targetBoards = actor.isOwner
        ? allBoards
        : allBoards.filter((board) => actor.maintainerBoardIds.has(convexId(board)));
    }

    const boardMap = new Map(targetBoards.map((board) => [convexId(board), board]));
    const perBoard = await Promise.all(
      targetBoards.map((board) =>
        ctx.db
          .query("boardSuspensions")
          .withIndex("by_board_and_suspended_at", (q) => q.eq("boardId", convexId(board)))
          .order("desc")
          .take(limit),
      ),
    );
    const allSuspensions = perBoard.flat();
    allSuspensions.sort((a, b) => b.suspendedAt - a.suspendedAt);
    const merged = allSuspensions.slice(0, limit);

    return await Promise.all(
      merged.map(async (entry) => {
        const [participant, moderator] = await Promise.all([
          ctx.db
            .query("participants")
            .withIndex("by_auth_user_id", (q) => q.eq("authUserId", entry.authUserId))
            .unique(),
          ctx.db
            .query("participants")
            .withIndex("by_auth_user_id", (q) => q.eq("authUserId", entry.suspendedByAuthUserId))
            .unique(),
        ]);
        const board = boardMap.get(entry.boardId);
        return {
          id: convexId(entry),
          boardId: entry.boardId,
          boardSlug: board?.slug ?? "",
          boardName: board?.name ?? "",
          participantHandle: participant?.handle ?? "unknown",
          participantDisplayName: participant?.displayName ?? "Community member",
          reason: entry.reason,
          suspendedAt: entry.suspendedAt,
          ...(moderator?.displayName ? { suspendedByDisplayName: moderator.displayName } : {}),
        };
      }),
    );
  },
});

// Version-checked decision mutation on a moderation queue item.
// Prevents competing moderator decisions from overwriting each other via optimistic concurrency.
export const decideQueueItem = mutation({
  args: {
    queueItemId: v.string(),
    expectedVersion: v.number(),
    action: moderationDecisionActionValidator,
    reason: v.string(),
  },
  returns: v.object({
    queueItemId: v.string(),
    disposition: moderationDispositionValidator,
    outcome: moderationOutcomeValidator,
    version: v.number(),
    effectivePublic: v.optional(v.boolean()),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const queueId = ctx.db.normalizeId("moderationQueueItems", args.queueItemId);
    const queueItem = queueId ? await ctx.db.get(queueId) : null;
    if (!queueItem) {
      throw communityError("not_found", "Moderation queue item not found.");
    }

    const { actor, board } = await requireBoardManager(ctx, queueItem.boardId);
    if (
      (args.action === "suspend_installation" || args.action === "reinstate_installation") &&
      !actor.isOwner
    ) {
      throw communityError(
        "forbidden",
        "Only installation owners can suspend or reinstate accounts across the installation.",
      );
    }

    const currentVersion = assertModerationQueueVersion(queueItem, args.expectedVersion);
    const reason = validateModerationReason(args.reason);
    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    const moderatorParticipant = await ensureParticipantRecord(ctx, actor, now);
    let nextDisposition: ModerationDisposition = "actioned";
    let outcome: ModerationOutcome;
    let effectivePublic: boolean | undefined;

    if (args.action === "dismiss") {
      if (queueItem.disposition !== "open") {
        throw communityError("conflict", "This moderation item has already been resolved.");
      }
      nextDisposition = "dismissed";
      outcome = "dismissed";
      await recordAuditLog(ctx, {
        action: "moderation.report_dismiss",
        actor,
        actorParticipant: moderatorParticipant,
        targetAuthUserId: queueItem.targetAuthorAuthUserId,
        targetHandle: queueItem.targetAuthorHandle,
        targetDisplayName: queueItem.targetAuthorDisplayName,
        boardId: convexId(board),
        boardSlug: board.slug,
        boardName: board.name,
        summary: `Dismissed report on ${queueItem.targetSlug} in ${board.name}`,
        metadata: {
          queueItemId: queueId!,
          targetKind: queueItem.targetKind,
          targetId: queueItem.commentId ?? queueItem.feedbackItemId,
          outcome,
          reason,
        },
        nowMs: now,
      });
    } else if (
      args.action === "hide_content" ||
      args.action === "restore_content" ||
      args.action === "lock_discussion" ||
      args.action === "unlock_discussion"
    ) {
      const contentAction: DirectContentModerationAction =
        args.action === "hide_content"
          ? "hide"
          : args.action === "restore_content"
            ? "restore"
            : args.action;
      const result = await applyContentModeration(ctx, {
        actor,
        board,
        targetKind: queueItem.targetKind,
        feedbackItemId: queueItem.feedbackItemId,
        commentId: queueItem.commentId,
        action: contentAction,
        reason,
        nowMs: now,
        queueItemId: queueId!,
      });
      outcome = result.outcome;
      effectivePublic = result.effectivePublic;
    } else {
      if (!queueItem.targetAuthorAuthUserId) {
        throw communityError("not_found", "Target participant account was not found.");
      }
      const targetParticipant = await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", queueItem.targetAuthorAuthUserId!))
        .unique();
      if (!targetParticipant) {
        throw communityError("not_found", "Target participant account was not found.");
      }
      const suspended = args.action === "suspend_board" || args.action === "suspend_installation";
      if (args.action === "suspend_board" || args.action === "reinstate_board") {
        await applyBoardSuspension(ctx, {
          actor,
          board,
          target: targetParticipant,
          suspended,
          reason,
          nowMs: now,
          queueItemId: queueId!,
        });
      } else {
        await applyInstallationSuspension(ctx, {
          actor,
          target: targetParticipant,
          suspended,
          reason,
          nowMs: now,
          queueItemId: queueId!,
        });
      }
      outcome = suspended ? "participant_suspended" : "participant_reinstated";
    }

    const nextVersion = currentVersion + 1;
    await ctx.db.patch(queueId!, {
      disposition: nextDisposition,
      outcome,
      resolutionReason: reason,
      resolvedByAuthUserId: actor.authUserId,
      resolvedByHandle: moderatorParticipant.handle,
      resolvedByDisplayName: moderatorParticipant.displayName,
      resolvedAt: now,
      version: nextVersion,
      updatedAt: now,
    });

    return {
      queueItemId: queueId!,
      disposition: nextDisposition,
      outcome,
      version: nextVersion,
      ...(effectivePublic !== undefined ? { effectivePublic } : {}),
    };
  },
});

// Direct board-scoped content moderation (hide/restore/lock/unlock) with optimistic concurrency and required reason.
export const moderateContent = mutation({
  args: {
    boardId: v.string(),
    targetKind: moderationTargetKindValidator,
    targetId: v.string(),
    action: directContentModerationActionValidator,
    expectedVersion: v.number(),
    reason: v.string(),
  },
  returns: v.object({
    targetKind: moderationTargetKindValidator,
    targetId: v.string(),
    visibility: feedbackVisibilityValidator,
    discussionLocked: v.boolean(),
    version: v.number(),
    effectivePublic: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const { actor, board } = await requireBoardManager(ctx, args.boardId);
    const reason = validateModerationReason(args.reason);
    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    let feedbackItemId: Id<"feedbackItems">;
    let commentId: Id<"feedbackComments"> | undefined;

    if (args.targetKind === "comment") {
      if (args.action === "lock_discussion" || args.action === "unlock_discussion") {
        throw communityError("invalid_input", "Discussion lock applies to requests.", {
          field: "targetKind",
        });
      }
      const normalizedCommentId = ctx.db.normalizeId("feedbackComments", args.targetId);
      const comment = normalizedCommentId ? await ctx.db.get(normalizedCommentId) : null;
      if (!comment || comment.boardId !== convexId(board)) {
        throw communityError("not_found", "Comment not found.");
      }
      feedbackItemId = comment.feedbackItemId;
      commentId = normalizedCommentId!;
    } else {
      const normalizedItemId = ctx.db.normalizeId("feedbackItems", args.targetId);
      const item = normalizedItemId ? await ctx.db.get(normalizedItemId) : null;
      if (
        !item ||
        (item.boardId !== undefined
          ? item.boardId !== convexId(board)
          : item.projectSlug !== board.slug)
      ) {
        throw communityError("not_found", "Request not found.");
      }
      feedbackItemId = normalizedItemId!;
    }

    const result = await applyContentModeration(ctx, {
      actor,
      board,
      targetKind: args.targetKind,
      feedbackItemId,
      commentId,
      action: args.action,
      expectedVersion: args.expectedVersion,
      reason,
      nowMs: now,
    });

    // Keep any open queue item for this target synchronized when moderated directly.
    const openQueue = await findOpenQueueItemForTarget(
      ctx,
      args.targetKind,
      feedbackItemId,
      commentId,
    );
    if (openQueue) {
      const moderatorParticipant = await ensureParticipantRecord(ctx, actor, now);
      await ctx.db.patch(convexId(openQueue), {
        disposition: "actioned",
        outcome: result.outcome,
        resolutionReason: reason,
        resolvedByAuthUserId: actor.authUserId,
        resolvedByHandle: moderatorParticipant.handle,
        resolvedByDisplayName: moderatorParticipant.displayName,
        resolvedAt: now,
        version: openQueue.version + 1,
        updatedAt: now,
      });
    }

    return {
      targetKind: args.targetKind,
      targetId: args.targetId,
      visibility: result.visibility,
      discussionLocked: result.discussionLocked,
      version: result.version,
      effectivePublic: result.effectivePublic,
    };
  },
});

// Direct board-scoped participant suspension or reinstatement by an authorized board maintainer or owner.
export const setBoardSuspension = mutation({
  args: {
    boardId: v.string(),
    participantHandle: v.string(),
    suspended: v.boolean(),
    reason: v.string(),
  },
  returns: v.object({
    boardId: v.string(),
    participantHandle: v.string(),
    suspended: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const { actor, board } = await requireBoardManager(ctx, args.boardId);
    const handle = validateBoundedText(args.participantHandle, {
      field: "participantHandle",
      min: 2,
      max: 64,
    });
    const reason = validateModerationReason(args.reason);
    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    const target = await ctx.db
      .query("participants")
      .withIndex("by_handle", (q) => q.eq("handle", handle))
      .unique();
    if (!target) {
      throw communityError("not_found", "Account not found.");
    }

    return await applyBoardSuspension(ctx, {
      actor,
      board,
      target,
      suspended: args.suspended,
      reason,
      nowMs: now,
    });
  },
});

// Owner-only installation-wide suspension or reinstatement via the moderation namespace (shares the exact same chokepoint as access.setParticipantSuspension).
export const setInstallationSuspension = mutation({
  args: {
    participantHandle: v.string(),
    suspended: v.boolean(),
    reason: v.string(),
  },
  returns: v.object({
    participantHandle: v.string(),
    suspended: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireOwner(ctx);
    const handle = validateBoundedText(args.participantHandle, {
      field: "participantHandle",
      min: 2,
      max: 64,
    });
    const reason = validateModerationReason(args.reason);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });

    const target = await ctx.db
      .query("participants")
      .withIndex("by_handle", (q) => q.eq("handle", handle))
      .unique();
    if (!target) {
      throw communityError("not_found", "Account not found.");
    }

    return await applyInstallationSuspension(ctx, {
      actor,
      target,
      suspended: args.suspended,
      reason,
      nowMs: now,
    });
  },
});
