import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation, mutation, query } from "./_generated/server";
import {
  enforceWriteRateLimit,
  ensureParticipantRecord,
  recordAuditLog,
  requireBoardManager,
  resolveActorByAuthUserId,
  sha256Hex,
  type CommunityDbCtx,
} from "./authz";
import {
  feedbackItemBelongsToBoard,
  hasActiveMergeForItem,
  wouldCreateMergeCycle,
} from "./canonical";
import {
  feedbackKindValidator,
  feedbackStatusValidator,
  type FeedbackKind,
  type VoteDirection,
} from "./exampleContent";
import { convexId } from "./participantsHelpers";
import {
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_MERGE_LIMITS,
  areFeedbackKindsMergeCompatible,
  assertBoardVersion,
  assertFeedbackItemVersion,
  communityError,
  computeEffectiveVoteCounts,
  computeNetScoreForPolicy,
  getBoardVotingMode,
  getCommentVisibility,
  getEffectiveVoteDirection,
  getFeedbackItemVisibility,
  getRawItemDownvotes,
  getRawItemUpvotes,
  isCommentWithdrawn,
  isFeedbackItemMerged,
  isFeedbackItemPublished,
  matchesSearchTokens,
  normalizeSearchQuery,
  tokenizeSearchText,
  validateModerationReason,
  validateRateLimitNumber,
  validateRequestId,
  type CommunityErrorCode,
} from "./policy";

export const mergePhaseValidator = v.union(
  v.literal("chains"),
  v.literal("source_post"),
  v.literal("comments"),
  v.literal("votes"),
  v.literal("followers"),
  v.literal("finalize"),
  v.literal("done"),
);

export const mergeOperationStatusValidator = v.union(
  v.literal("in_progress"),
  v.literal("completed"),
);

export const mergeCandidateValidator = v.object({
  id: v.string(),
  slug: v.string(),
  title: v.string(),
  kind: feedbackKindValidator,
  status: feedbackStatusValidator,
  category: v.string(),
  netScore: v.number(),
  affectedCount: v.number(),
  commentCount: v.number(),
  version: v.number(),
  authorName: v.string(),
  createdAt: v.number(),
});

export const mergePreviewItemSummaryValidator = v.object({
  id: v.string(),
  slug: v.string(),
  title: v.string(),
  kind: feedbackKindValidator,
  status: feedbackStatusValidator,
  category: v.string(),
  version: v.number(),
  authorName: v.string(),
  createdAt: v.number(),
});

export const mergePreviewCountsValidator = v.object({
  sourceComments: v.number(),
  sourceHiddenComments: v.number(),
  sourceAttachments: v.number(),
  sourceVotes: v.number(),
  overlappingVotes: v.number(),
  conflictingVotes: v.number(),
  resultingUpvotes: v.number(),
  resultingDownvotes: v.number(),
  resultingNetScore: v.number(),
  resultingAffectedCount: v.number(),
  sourceFollowers: v.number(),
  sharedFollowers: v.number(),
  optedOutFollowers: v.number(),
  resultingFollowers: v.number(),
  chainedDuplicates: v.number(),
  resultingComments: v.number(),
});

export const mergePreviewResultValidator = v.union(
  v.object({
    eligible: v.literal(true),
    boardId: v.string(),
    boardSlug: v.string(),
    boardVersion: v.number(),
    source: mergePreviewItemSummaryValidator,
    destination: mergePreviewItemSummaryValidator,
    counts: mergePreviewCountsValidator,
  }),
  v.object({
    eligible: v.literal(false),
    code: v.string(),
    message: v.string(),
  }),
);

export const mergeOperationResultValidator = v.object({
  operationId: v.string(),
  boardId: v.string(),
  boardSlug: v.string(),
  sourceItemId: v.string(),
  sourceSlug: v.string(),
  sourceTitle: v.string(),
  destinationItemId: v.string(),
  destinationSlug: v.string(),
  destinationTitle: v.string(),
  status: mergeOperationStatusValidator,
  phase: mergePhaseValidator,
  batchesProcessed: v.number(),
  preservedSourceCommentId: v.optional(v.string()),
  chainsCollapsed: v.number(),
  commentsMoved: v.number(),
  hiddenCommentsMoved: v.number(),
  attachmentsMoved: v.number(),
  votesMigrated: v.number(),
  votesDeduplicated: v.number(),
  votesConflicted: v.number(),
  followersMigrated: v.number(),
  followersDeduplicated: v.number(),
  followersOptedOut: v.number(),
  createdAt: v.number(),
  updatedAt: v.number(),
  completedAt: v.optional(v.number()),
});

type MergeValidationFailure = {
  readonly ok: false;
  readonly code: CommunityErrorCode;
  readonly message: string;
};

type MergeValidationSuccess = {
  readonly ok: true;
  readonly source: Doc<"feedbackItems">;
  readonly sourceId: Id<"feedbackItems">;
  readonly destination: Doc<"feedbackItems">;
  readonly destinationId: Id<"feedbackItems">;
};

async function validateMergeCandidates(
  ctx: CommunityDbCtx,
  board: Doc<"boards">,
  rawSourceId: string,
  rawDestinationId: string,
): Promise<MergeValidationFailure | MergeValidationSuccess> {
  if (board.archived === true) {
    return {
      ok: false,
      code: "participation_disabled",
      message: "Archived boards cannot merge duplicate requests.",
    };
  }

  const sourceId = ctx.db.normalizeId("feedbackItems", rawSourceId);
  const destinationId = ctx.db.normalizeId("feedbackItems", rawDestinationId);
  if (!sourceId || !destinationId) {
    return {
      ok: false,
      code: "not_found",
      message: "Source or destination request was not found.",
    };
  }

  if (sourceId === destinationId) {
    return {
      ok: false,
      code: "merge_self",
      message: "A request cannot be merged into itself.",
    };
  }

  const [source, destination] = await Promise.all([
    ctx.db.get(sourceId),
    ctx.db.get(destinationId),
  ]);
  if (!source || !destination) {
    return {
      ok: false,
      code: "not_found",
      message: "Source or destination request was not found.",
    };
  }

  if (
    !feedbackItemBelongsToBoard(source, board) ||
    !feedbackItemBelongsToBoard(destination, board)
  ) {
    return {
      ok: false,
      code: "merge_cross_board",
      message: "Requests can only be merged within the same board.",
    };
  }

  if (
    getFeedbackItemVisibility(source) !== "public" ||
    getFeedbackItemVisibility(destination) !== "public"
  ) {
    return {
      ok: false,
      code: "merge_hidden",
      message: "Hidden or removed requests cannot be merged.",
    };
  }

  if (await wouldCreateMergeCycle(ctx, sourceId, destinationId)) {
    return {
      ok: false,
      code: "merge_cycle",
      message: "This merge would create a duplicate redirect cycle.",
    };
  }

  if (isFeedbackItemMerged(source) || isFeedbackItemMerged(destination)) {
    return {
      ok: false,
      code: "merge_already_merged",
      message:
        "One of these requests has already been merged. Reload to view the canonical request.",
    };
  }

  const [sourceBusy, destinationBusy] = await Promise.all([
    hasActiveMergeForItem(ctx, sourceId),
    hasActiveMergeForItem(ctx, destinationId),
  ]);
  if (sourceBusy || destinationBusy) {
    return {
      ok: false,
      code: "merge_in_progress",
      message: "Another duplicate merge is already in progress for one of these requests.",
    };
  }

  const sourceKind: FeedbackKind = source.kind ?? "feature";
  const destinationKind: FeedbackKind = destination.kind ?? "feature";
  if (!areFeedbackKindsMergeCompatible(sourceKind, destinationKind)) {
    return {
      ok: false,
      code: "merge_incompatible",
      message: "Bug reports can only be merged with other bug reports.",
    };
  }

  return {
    ok: true,
    source,
    sourceId,
    destination,
    destinationId,
  };
}

function toMergeOperationResult(op: Doc<"feedbackMergeOperations">) {
  return {
    operationId: convexId(op),
    boardId: op.boardId,
    boardSlug: op.boardSlug,
    sourceItemId: op.sourceItemId,
    sourceSlug: op.sourceSlug,
    sourceTitle: op.sourceTitle,
    destinationItemId: op.destinationItemId,
    destinationSlug: op.destinationSlug,
    destinationTitle: op.destinationTitle,
    status: op.status,
    phase: op.phase,
    batchesProcessed: op.batchesProcessed,
    ...(op.preservedSourceCommentId !== undefined
      ? { preservedSourceCommentId: op.preservedSourceCommentId }
      : {}),
    chainsCollapsed: op.chainsCollapsed,
    commentsMoved: op.commentsMoved,
    hiddenCommentsMoved: op.hiddenCommentsMoved,
    attachmentsMoved: op.attachmentsMoved,
    votesMigrated: op.votesMigrated,
    votesDeduplicated: op.votesDeduplicated,
    votesConflicted: op.votesConflicted,
    followersMigrated: op.followersMigrated,
    followersDeduplicated: op.followersDeduplicated,
    followersOptedOut: op.followersOptedOut,
    createdAt: op.createdAt,
    updatedAt: op.updatedAt,
    ...(op.completedAt !== undefined ? { completedAt: op.completedAt } : {}),
  };
}

// Lists eligible canonical public merge destinations within the same board and compatible kind.
export const searchDestinations = query({
  args: {
    boardId: v.string(),
    sourceItemId: v.string(),
    q: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: v.array(mergeCandidateValidator),
  handler: async (ctx, args) => {
    const { board } = await requireBoardManager(ctx, args.boardId);
    if (board.archived === true) return [];

    const sourceId = ctx.db.normalizeId("feedbackItems", args.sourceItemId);
    const source = sourceId ? await ctx.db.get(sourceId) : null;
    if (!source || !feedbackItemBelongsToBoard(source, board)) {
      return [];
    }
    const sourceKind: FeedbackKind = source.kind ?? "feature";

    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_MERGE_LIMITS.maxCandidatesLimit,
          })
        : COMMUNITY_MERGE_LIMITS.defaultCandidatesLimit;

    const normalizedQuery = args.q !== undefined ? normalizeSearchQuery(args.q) : "";
    const tokens = normalizedQuery ? tokenizeSearchText(normalizedQuery) : [];

    const candidates: Doc<"feedbackItems">[] = [];
    const stream = ctx.db
      .query("feedbackItems")
      .withIndex("by_project_and_created_at", (q) => q.eq("projectSlug", board.slug))
      .order("desc");

    let scanned = 0;
    for await (const item of stream) {
      scanned += 1;
      const itemId = convexId(item);
      if (itemId === sourceId) {
        if (scanned >= COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard) break;
        continue;
      }
      if (!isFeedbackItemPublished(board, item)) {
        if (scanned >= COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard) break;
        continue;
      }
      if (!areFeedbackKindsMergeCompatible(sourceKind, item.kind ?? "feature")) {
        if (scanned >= COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard) break;
        continue;
      }
      if (tokens.length > 0 && !matchesSearchTokens(item, tokens)) {
        if (scanned >= COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard) break;
        continue;
      }
      candidates.push(item);
      if (
        candidates.length >= limit ||
        scanned >= COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard
      ) {
        break;
      }
    }

    return candidates.map((item) => {
      const counts = computeEffectiveVoteCounts(item, board);
      return {
        id: convexId(item),
        slug: item.slug,
        title: item.title,
        kind: item.kind ?? ("feature" as const),
        status: item.status,
        category: item.category,
        netScore: counts.netScore,
        affectedCount: counts.affectedCount,
        commentCount: item.commentCount,
        version: item.version ?? 1,
        authorName: item.authorName,
        createdAt: item.createdAt,
      };
    });
  },
});

async function computeMergePreviewCounts(
  ctx: QueryCtx,
  board: Doc<"boards">,
  source: Doc<"feedbackItems">,
  destination: Doc<"feedbackItems">,
) {
  const sourceId = convexId(source);
  const destinationId = convexId(destination);
  const destKind: FeedbackKind = destination.kind ?? "feature";
  const votingMode = getBoardVotingMode(board);

  const [
    sourceComments,
    sourceAttachments,
    sourceVotes,
    destVotes,
    sourceFollowers,
    destFollowers,
    destOptOuts,
    chainedDuplicates,
  ] = await Promise.all([
    ctx.db
      .query("feedbackComments")
      .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", sourceId))
      .take(COMMUNITY_MERGE_LIMITS.maxPreviewScan),
    ctx.db
      .query("feedbackAttachments")
      .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", sourceId))
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .take(COMMUNITY_MERGE_LIMITS.maxPreviewScan),
    ctx.db
      .query("feedbackVotes")
      .withIndex("by_item_and_user", (q) => q.eq("feedbackItemId", sourceId))
      .take(COMMUNITY_MERGE_LIMITS.maxPreviewScan),
    ctx.db
      .query("feedbackVotes")
      .withIndex("by_item_and_user", (q) => q.eq("feedbackItemId", destinationId))
      .take(COMMUNITY_MERGE_LIMITS.maxPreviewScan),
    ctx.db
      .query("feedbackSubscriptions")
      .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", sourceId))
      .take(COMMUNITY_MERGE_LIMITS.maxPreviewScan),
    ctx.db
      .query("feedbackSubscriptions")
      .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", destinationId))
      .take(COMMUNITY_MERGE_LIMITS.maxPreviewScan),
    ctx.db
      .query("feedbackSubscriptionOptOuts")
      .withIndex("by_item_and_user", (q) => q.eq("feedbackItemId", destinationId))
      .take(COMMUNITY_MERGE_LIMITS.maxPreviewScan),
    ctx.db
      .query("feedbackItems")
      .withIndex("by_merged_into", (q) => q.eq("mergedIntoFeedbackItemId", sourceId))
      .take(COMMUNITY_MERGE_LIMITS.maxPreviewScan),
  ]);

  let publicSourceComments = 0;
  let hiddenSourceComments = 0;
  for (const comment of sourceComments) {
    const vis = getCommentVisibility(comment);
    if (vis === "public" && !isCommentWithdrawn(comment)) {
      publicSourceComments += 1;
    } else if (vis === "hidden") {
      hiddenSourceComments += 1;
    }
  }

  const destEffectiveVotes = new Map<string, VoteDirection>();
  for (const vote of destVotes) {
    const eff = getEffectiveVoteDirection(vote, board, destKind);
    if (eff !== null) {
      destEffectiveVotes.set(vote.authUserId, eff);
    }
  }

  const destVoteCounts = computeEffectiveVoteCounts(destination, board);
  let resultingUpvotes = destVoteCounts.upvotes;
  let resultingDownvotes = destVoteCounts.downvotes;
  let validSourceVotes = 0;
  let overlappingVotes = 0;
  let conflictingVotes = 0;

  for (const vote of sourceVotes) {
    const srcEff = getEffectiveVoteDirection(vote, board, destKind);
    if (srcEff === null) continue;
    validSourceVotes += 1;
    const destEff = destEffectiveVotes.get(vote.authUserId);
    if (destEff !== undefined) {
      overlappingVotes += 1;
      if (destEff !== srcEff) {
        conflictingVotes += 1;
      }
    } else if (srcEff === "up") {
      resultingUpvotes += 1;
    } else {
      resultingDownvotes += 1;
    }
  }

  const resultingNetScore = computeNetScoreForPolicy(
    resultingUpvotes,
    resultingDownvotes,
    votingMode,
    destKind,
  );
  const resultingAffectedCount = destKind === "bug" ? resultingUpvotes : 0;

  const destFollowerIds = new Set(destFollowers.map((sub) => sub.authUserId));
  const destOptOutIds = new Set(destOptOuts.map((opt) => opt.authUserId));
  let sharedFollowers = 0;
  let optedOutFollowers = 0;
  let newFollowers = 0;

  for (const sub of sourceFollowers) {
    if (destOptOutIds.has(sub.authUserId)) {
      optedOutFollowers += 1;
    } else if (destFollowerIds.has(sub.authUserId)) {
      sharedFollowers += 1;
    } else {
      newFollowers += 1;
    }
  }

  return {
    sourceComments: publicSourceComments,
    sourceHiddenComments: hiddenSourceComments,
    sourceAttachments: sourceAttachments.length,
    sourceVotes: validSourceVotes,
    overlappingVotes,
    conflictingVotes,
    resultingUpvotes,
    resultingDownvotes,
    resultingNetScore,
    resultingAffectedCount,
    sourceFollowers: sourceFollowers.length,
    sharedFollowers,
    optedOutFollowers,
    resultingFollowers: destFollowerIds.size + newFollowers,
    chainedDuplicates: chainedDuplicates.length,
    // +1 accounts for the preserved attribution entry for the merged source submission.
    resultingComments: destination.commentCount + publicSourceComments + 1,
  };
}

// Shows maintainers affected counts and the confirmed canonical destination before committing.
// Never exposes voter identities, follower identities, or hidden comment text.
export const preview = query({
  args: {
    boardId: v.string(),
    sourceItemId: v.string(),
    destinationItemId: v.string(),
  },
  returns: mergePreviewResultValidator,
  handler: async (ctx, args) => {
    const { board } = await requireBoardManager(ctx, args.boardId);
    const validation = await validateMergeCandidates(
      ctx,
      board,
      args.sourceItemId,
      args.destinationItemId,
    );
    if (!validation.ok) {
      return {
        eligible: false as const,
        code: validation.code,
        message: validation.message,
      };
    }

    const { source, sourceId, destination, destinationId } = validation;
    const counts = await computeMergePreviewCounts(ctx, board, source, destination);

    return {
      eligible: true as const,
      boardId: convexId(board),
      boardSlug: board.slug,
      boardVersion: board.version ?? 1,
      source: {
        id: sourceId,
        slug: source.slug,
        title: source.title,
        kind: source.kind ?? ("feature" as const),
        status: source.status,
        category: source.category,
        version: source.version ?? 1,
        authorName: source.authorName,
        createdAt: source.createdAt,
      },
      destination: {
        id: destinationId,
        slug: destination.slug,
        title: destination.title,
        kind: destination.kind ?? ("feature" as const),
        status: destination.status,
        category: destination.category,
        version: destination.version ?? 1,
        authorName: destination.authorName,
        createdAt: destination.createdAt,
      },
      counts,
    };
  },
});

export const getOperation = query({
  args: {
    boardId: v.string(),
    operationId: v.string(),
  },
  returns: v.union(v.null(), mergeOperationResultValidator),
  handler: async (ctx, args) => {
    const { board } = await requireBoardManager(ctx, args.boardId);
    const opId = ctx.db.normalizeId("feedbackMergeOperations", args.operationId);
    if (!opId) return null;
    const op = await ctx.db.get(opId);
    if (!op || op.boardId !== convexId(board)) return null;
    return toMergeOperationResult(op);
  },
});

async function runMergeOperationStep(
  ctx: MutationCtx,
  operationId: Id<"feedbackMergeOperations">,
  nowMs: number,
  options: { readonly scheduleNext: boolean },
): Promise<Doc<"feedbackMergeOperations"> | null> {
  const op = await ctx.db.get(operationId);
  if (!op) return null;
  if (op.status === "completed") return op;

  const [board, sourceItem, destItem] = await Promise.all([
    ctx.db.get(op.boardId),
    ctx.db.get(op.sourceItemId),
    ctx.db.get(op.destinationItemId),
  ]);
  if (!board || !sourceItem || !destItem) {
    await ctx.db.patch(operationId, {
      status: "completed",
      phase: "done",
      completedAt: nowMs,
      updatedAt: nowMs,
    });
    return await ctx.db.get(operationId);
  }

  let budget = Math.max(1, op.batchSize);
  let phase = op.phase;
  let preservedSourceCommentId = op.preservedSourceCommentId;
  let chainsCollapsed = op.chainsCollapsed;
  let commentsMoved = op.commentsMoved;
  let hiddenCommentsMoved = op.hiddenCommentsMoved;
  let attachmentsMoved = op.attachmentsMoved;
  let votesMigrated = op.votesMigrated;
  let votesDeduplicated = op.votesDeduplicated;
  let votesConflicted = op.votesConflicted;
  let followersMigrated = op.followersMigrated;
  let followersDeduplicated = op.followersDeduplicated;
  let followersOptedOut = op.followersOptedOut;

  let currentDestCommentCount = destItem.commentCount;
  let currentSourceCommentCount = sourceItem.commentCount;

  // Phase 1: Collapse any existing duplicate chains pointing at source so they point directly at destination.
  if (phase === "chains" && budget > 0) {
    const chained = await ctx.db
      .query("feedbackItems")
      .withIndex("by_merged_into", (q) => q.eq("mergedIntoFeedbackItemId", op.sourceItemId))
      .take(budget + 1);
    const slice = chained.slice(0, budget);
    for (const child of slice) {
      await ctx.db.patch(convexId(child), {
        mergedIntoFeedbackItemId: op.destinationItemId,
        updatedAt: nowMs,
      });
      chainsCollapsed += 1;
      budget -= 1;
    }
    if (chained.length <= slice.length) {
      phase = "source_post";
    }
  }

  // Phase 2: Preserve the source request's original summary, attribution, and submission attachments as one
  // chronological attribution entry on destination without generating historical notifications.
  if (phase === "source_post" && budget > 0) {
    let existingPreserved = preservedSourceCommentId
      ? await ctx.db.get(preservedSourceCommentId)
      : null;
    if (!existingPreserved) {
      existingPreserved = await ctx.db
        .query("feedbackComments")
        .withIndex("by_merged_from_item", (q) => q.eq("mergedFromFeedbackItemId", op.sourceItemId))
        .first();
    }

    if (!existingPreserved) {
      const insertedCommentId = await ctx.db.insert("feedbackComments", {
        boardId: op.boardId,
        feedbackItemId: op.destinationItemId,
        originFeedbackItemId: op.sourceItemId,
        mergedFromFeedbackItemId: op.sourceItemId,
        mergedFromSlug: sourceItem.slug,
        mergedFromTitle: sourceItem.title,
        authorAuthUserId: sourceItem.authorAuthUserId ?? "",
        authorName: sourceItem.authorName,
        ...(sourceItem.authorHandle !== undefined ? { authorHandle: sourceItem.authorHandle } : {}),
        body: sourceItem.summary,
        visibility: "public",
        version: 1,
        createdAt: sourceItem.createdAt,
        updatedAt: sourceItem.updatedAt ?? sourceItem.createdAt,
      });
      preservedSourceCommentId = insertedCommentId;
      currentDestCommentCount += 1;
      await ctx.db.patch(op.destinationItemId, {
        commentCount: currentDestCommentCount,
        updatedAt: nowMs,
      });
      budget -= 1;
    } else {
      preservedSourceCommentId = convexId(existingPreserved);
    }

    const sourceSubmissionAttachments = await ctx.db
      .query("feedbackAttachments")
      .withIndex("by_feedback_item_and_parent", (q) =>
        q.eq("feedbackItemId", op.sourceItemId).eq("parentKind", "submission"),
      )
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .collect();
    for (const attachment of sourceSubmissionAttachments) {
      await ctx.db.patch(convexId(attachment), {
        feedbackItemId: op.destinationItemId,
        parentKind: "comment",
        commentId: preservedSourceCommentId,
      });
      attachmentsMoved += 1;
    }

    phase = "comments";
  }

  // Phase 3: Move discussion comments (preserving original _id anchors, attribution, hidden/withdrawn states,
  // and comment attachments) and comment idempotency receipts in bounded batches.
  if (phase === "comments" && budget > 0) {
    const comments = await ctx.db
      .query("feedbackComments")
      .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", op.sourceItemId))
      .take(budget + 1);
    const slice = comments.slice(0, budget);
    let publicMovedDelta = 0;

    for (const comment of slice) {
      const commentId = convexId(comment);
      await ctx.db.patch(commentId, {
        feedbackItemId: op.destinationItemId,
        originFeedbackItemId: comment.originFeedbackItemId ?? op.sourceItemId,
      });

      const commentAttachments = await ctx.db
        .query("feedbackAttachments")
        .withIndex("by_comment", (q) => q.eq("commentId", commentId))
        .collect();
      for (const attachment of commentAttachments) {
        if (attachment.feedbackItemId !== op.destinationItemId) {
          await ctx.db.patch(convexId(attachment), {
            feedbackItemId: op.destinationItemId,
          });
          if (attachment.deletedAt === undefined) {
            attachmentsMoved += 1;
          }
        }
      }

      const vis = getCommentVisibility(comment);
      if (vis === "public" && !isCommentWithdrawn(comment)) {
        publicMovedDelta += 1;
        commentsMoved += 1;
      } else if (vis === "hidden") {
        hiddenCommentsMoved += 1;
      }
      budget -= 1;
    }

    if (publicMovedDelta > 0) {
      currentDestCommentCount += publicMovedDelta;
      currentSourceCommentCount = Math.max(0, currentSourceCommentCount - publicMovedDelta);
      await Promise.all([
        ctx.db.patch(op.destinationItemId, {
          commentCount: currentDestCommentCount,
          updatedAt: nowMs,
        }),
        ctx.db.patch(op.sourceItemId, {
          commentCount: currentSourceCommentCount,
        }),
      ]);
    }

    let moreReceipts = false;
    if (comments.length <= slice.length) {
      const receiptBudget = Math.max(1, budget);
      const receipts = await ctx.db
        .query("commentReceipts")
        .withIndex("by_scope_and_request_id", (q) => q.eq("feedbackItemId", op.sourceItemId))
        .take(receiptBudget + 1);
      const receiptSlice = receipts.slice(0, receiptBudget);
      for (const receipt of receiptSlice) {
        const collision = await ctx.db
          .query("commentReceipts")
          .withIndex("by_scope_and_request_id", (q) =>
            q
              .eq("feedbackItemId", op.destinationItemId)
              .eq("authorAuthUserId", receipt.authorAuthUserId)
              .eq("requestId", receipt.requestId),
          )
          .unique();
        if (collision) {
          await ctx.db.delete(convexId(receipt));
        } else {
          await ctx.db.patch(convexId(receipt), {
            feedbackItemId: op.destinationItemId,
          });
        }
      }
      moreReceipts = receipts.length > receiptSlice.length;
    }

    if (comments.length <= slice.length && !moreReceipts) {
      phase = "votes";
    }
  }

  // Phase 4: Consolidate votes so each participant contributes at most one valid vote,
  // preferring the destination choice on conflict and honoring current board voting policy epochs.
  if (phase === "votes" && budget > 0) {
    const srcVotes = await ctx.db
      .query("feedbackVotes")
      .withIndex("by_item_and_user", (q) => q.eq("feedbackItemId", op.sourceItemId))
      .take(budget + 1);
    const slice = srcVotes.slice(0, budget);

    const destKind: FeedbackKind = destItem.kind ?? "feature";
    const votingMode = getBoardVotingMode(board);

    let addUp = 0;
    let addDown = 0;
    let addTrendingUp = 0;
    let addTrendingDown = 0;
    let subSrcUp = 0;
    let subSrcDown = 0;
    let subSrcTrendingUp = 0;
    let subSrcTrendingDown = 0;

    for (const srcVote of slice) {
      const srcVoteId = convexId(srcVote);
      const srcEff = getEffectiveVoteDirection(srcVote, board, destKind);
      const srcHasActiveTrending =
        srcEff !== null &&
        srcVote.trendingExpiresAt !== undefined &&
        srcVote.trendingExpiresAt > nowMs;

      if (srcEff === "up") {
        subSrcUp += 1;
        if (srcVote.trendingExpiresAt !== undefined) subSrcTrendingUp += 1;
      } else if (srcEff === "down") {
        subSrcDown += 1;
        if (srcVote.trendingExpiresAt !== undefined) subSrcTrendingDown += 1;
      }

      const destVote = await ctx.db
        .query("feedbackVotes")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", op.destinationItemId).eq("authUserId", srcVote.authUserId),
        )
        .unique();
      const destEff = getEffectiveVoteDirection(destVote, board, destKind);

      if (destEff !== null) {
        // Destination vote always wins on overlap or opposite choice.
        if (srcVote.trendingExpiryJobId) {
          try {
            await ctx.scheduler.cancel(srcVote.trendingExpiryJobId);
          } catch {
            // Expiry job may already have run or been canceled.
          }
        }
        await ctx.db.delete(srcVoteId);
        if (srcEff !== null) {
          votesDeduplicated += 1;
          if (srcEff !== destEff) {
            votesConflicted += 1;
          }
        }
      } else if (srcEff !== null) {
        if (destVote) {
          if (destVote.trendingExpiryJobId) {
            try {
              await ctx.scheduler.cancel(destVote.trendingExpiryJobId);
            } catch {
              // Ignore already completed or canceled jobs.
            }
          }
          await ctx.db.delete(convexId(destVote));
        }

        if (!srcHasActiveTrending && srcVote.trendingExpiryJobId) {
          try {
            await ctx.scheduler.cancel(srcVote.trendingExpiryJobId);
          } catch {
            // Ignore already completed or canceled jobs.
          }
        }

        await ctx.db.patch(srcVoteId, {
          feedbackItemId: op.destinationItemId,
          ...(!srcHasActiveTrending
            ? { trendingExpiresAt: undefined, trendingExpiryJobId: undefined }
            : {}),
        });

        if (srcEff === "up") {
          addUp += 1;
          if (srcHasActiveTrending) addTrendingUp += 1;
        } else {
          addDown += 1;
          if (srcHasActiveTrending) addTrendingDown += 1;
        }
        votesMigrated += 1;
      } else {
        if (srcVote.trendingExpiryJobId) {
          try {
            await ctx.scheduler.cancel(srcVote.trendingExpiryJobId);
          } catch {
            // Ignore already completed or canceled jobs.
          }
        }
        await ctx.db.delete(srcVoteId);
      }

      budget -= 1;
    }

    if (addUp > 0 || addDown > 0 || addTrendingUp > 0 || addTrendingDown > 0) {
      const freshDest = (await ctx.db.get(op.destinationItemId)) ?? destItem;
      const nextUp = getRawItemUpvotes(freshDest) + addUp;
      const nextDown =
        votingMode === "up_down" && destKind !== "bug"
          ? getRawItemDownvotes(freshDest) + addDown
          : 0;
      const nextTrendingUp = Math.max(0, freshDest.trendingUpvotes ?? 0) + addTrendingUp;
      const nextTrendingDown =
        votingMode === "up_down" && destKind !== "bug"
          ? Math.max(0, freshDest.trendingDownvotes ?? 0) + addTrendingDown
          : 0;
      const nextNet = computeNetScoreForPolicy(nextUp, nextDown, votingMode, destKind);
      const nextTrending = computeNetScoreForPolicy(
        nextTrendingUp,
        nextTrendingDown,
        votingMode,
        destKind,
      );
      await ctx.db.patch(op.destinationItemId, {
        votes: nextNet,
        upvotes: nextUp,
        downvotes: nextDown,
        netScore: nextNet,
        trendingUpvotes: nextTrendingUp,
        trendingDownvotes: nextTrendingDown,
        trendingScore: nextTrending,
        updatedAt: nowMs,
      });
    }

    if (subSrcUp > 0 || subSrcDown > 0 || subSrcTrendingUp > 0 || subSrcTrendingDown > 0) {
      const freshSrc = (await ctx.db.get(op.sourceItemId)) ?? sourceItem;
      const nextSrcUp = Math.max(0, getRawItemUpvotes(freshSrc) - subSrcUp);
      const nextSrcDown = Math.max(0, getRawItemDownvotes(freshSrc) - subSrcDown);
      const nextSrcTrendingUp = Math.max(0, (freshSrc.trendingUpvotes ?? 0) - subSrcTrendingUp);
      const nextSrcTrendingDown = Math.max(
        0,
        (freshSrc.trendingDownvotes ?? 0) - subSrcTrendingDown,
      );
      const nextSrcNet = computeNetScoreForPolicy(nextSrcUp, nextSrcDown, votingMode, destKind);
      const nextSrcTrending = computeNetScoreForPolicy(
        nextSrcTrendingUp,
        nextSrcTrendingDown,
        votingMode,
        destKind,
      );
      await ctx.db.patch(op.sourceItemId, {
        votes: nextSrcNet,
        upvotes: nextSrcUp,
        downvotes: nextSrcDown,
        netScore: nextSrcNet,
        trendingUpvotes: nextSrcTrendingUp,
        trendingDownvotes: nextSrcTrendingDown,
        trendingScore: nextSrcTrending,
      });
    }

    if (srcVotes.length <= slice.length) {
      phase = "followers";
    }
  }

  // Phase 5: Union current followers once onto destination while honoring explicit opt-outs
  // without sending any burst of historical notifications.
  if (phase === "followers" && budget > 0) {
    const srcSubs = await ctx.db
      .query("feedbackSubscriptions")
      .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", op.sourceItemId))
      .take(budget + 1);
    const slice = srcSubs.slice(0, budget);

    for (const sub of slice) {
      const subId = convexId(sub);
      const [optOut, existingDestSub] = await Promise.all([
        ctx.db
          .query("feedbackSubscriptionOptOuts")
          .withIndex("by_item_and_user", (q) =>
            q.eq("feedbackItemId", op.destinationItemId).eq("authUserId", sub.authUserId),
          )
          .unique(),
        ctx.db
          .query("feedbackSubscriptions")
          .withIndex("by_item_and_user", (q) =>
            q.eq("feedbackItemId", op.destinationItemId).eq("authUserId", sub.authUserId),
          )
          .unique(),
      ]);

      if (optOut) {
        await ctx.db.delete(subId);
        followersOptedOut += 1;
      } else if (existingDestSub) {
        await ctx.db.delete(subId);
        followersDeduplicated += 1;
      } else {
        await ctx.db.patch(subId, {
          feedbackItemId: op.destinationItemId,
          updatedAt: nowMs,
        });
        followersMigrated += 1;
      }
      budget -= 1;
    }

    if (srcSubs.length <= slice.length) {
      phase = "finalize";
    }
  }

  const nextBatchesProcessed = op.batchesProcessed + 1;

  // Phase 6: Finalize the operation, write the audit record, and release any pending destination notification fanouts.
  if (phase === "finalize") {
    await ctx.db.patch(operationId, {
      status: "completed",
      phase: "done",
      batchesProcessed: nextBatchesProcessed,
      ...(preservedSourceCommentId !== undefined ? { preservedSourceCommentId } : {}),
      chainsCollapsed,
      commentsMoved,
      hiddenCommentsMoved,
      attachmentsMoved,
      votesMigrated,
      votesDeduplicated,
      votesConflicted,
      followersMigrated,
      followersDeduplicated,
      followersOptedOut,
      completedAt: nowMs,
      updatedAt: nowMs,
    });

    const resolvedAuditActor = await resolveActorByAuthUserId(ctx, op.createdByAuthUserId);
    const auditParticipant =
      (resolvedAuditActor.authenticated ? resolvedAuditActor.participant : null) ??
      (await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", op.createdByAuthUserId))
        .unique());
    await recordAuditLog(ctx, {
      action: "feedback.merge",
      actor: resolvedAuditActor.authenticated ? resolvedAuditActor : null,
      actorParticipant: auditParticipant,
      boardId: op.boardId,
      boardSlug: board.slug,
      boardName: board.name,
      summary: `Merged duplicate ${op.sourceSlug} into ${op.destinationSlug} in ${board.name}`,
      metadata: {
        operationId,
        sourceItemId: op.sourceItemId,
        sourceSlug: op.sourceSlug,
        destinationItemId: op.destinationItemId,
        destinationSlug: op.destinationSlug,
        chainsCollapsed,
        commentsMoved,
        hiddenCommentsMoved,
        attachmentsMoved,
        votesMigrated,
        votesDeduplicated,
        votesConflicted,
        followersMigrated,
        followersDeduplicated,
        followersOptedOut,
        ...(op.reason !== undefined ? { reason: op.reason } : {}),
      },
      nowMs,
    });

    // Resume any notification fanout that paused while destination had an active incoming merge.
    const pendingEvents = await ctx.db
      .query("notificationEvents")
      .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", op.destinationItemId))
      .filter((q) => q.eq(q.field("fanoutStatus"), "pending"))
      .take(20);
    for (const event of pendingEvents) {
      await ctx.scheduler.runAfter(0, internal.notifications.processEventFanoutBatch, {
        eventId: convexId(event),
      });
    }

    return await ctx.db.get(operationId);
  }

  await ctx.db.patch(operationId, {
    phase,
    batchesProcessed: nextBatchesProcessed,
    ...(preservedSourceCommentId !== undefined ? { preservedSourceCommentId } : {}),
    chainsCollapsed,
    commentsMoved,
    hiddenCommentsMoved,
    attachmentsMoved,
    votesMigrated,
    votesDeduplicated,
    votesConflicted,
    followersMigrated,
    followersDeduplicated,
    followersOptedOut,
    updatedAt: nowMs,
  });

  if (options.scheduleNext) {
    await ctx.scheduler.runAfter(0, internal.merges.processMergeOperationBatch, {
      operationId,
    });
  }

  return await ctx.db.get(operationId);
}

// Commits a previewed duplicate merge within a board.
// Atomically flips canonical routing on source -> destination, preserves source identity,
// and executes bounded resumable consolidation work. Retrying with the same requestId resumes the operation.
export const commit = mutation({
  args: {
    boardId: v.string(),
    sourceItemId: v.string(),
    destinationItemId: v.string(),
    confirmedDestinationId: v.string(),
    expectedSourceVersion: v.number(),
    expectedDestinationVersion: v.number(),
    expectedBoardVersion: v.optional(v.number()),
    requestId: v.string(),
    reason: v.optional(v.string()),
    batchSize: v.optional(v.number()),
  },
  returns: mergeOperationResultValidator,
  handler: async (ctx, args) => {
    const now = Date.now();
    const { actor, board } = await requireBoardManager(ctx, args.boardId);
    const boardId = convexId(board);

    const requestId = validateRequestId(args.requestId);
    const batchSize =
      args.batchSize !== undefined
        ? validateRateLimitNumber(args.batchSize, {
            field: "batchSize",
            min: COMMUNITY_MERGE_LIMITS.minBatchSize,
            max: COMMUNITY_MERGE_LIMITS.maxBatchSize,
          })
        : COMMUNITY_MERGE_LIMITS.defaultBatchSize;

    const normalizedReason =
      args.reason !== undefined && args.reason.trim().length > 0
        ? validateModerationReason(args.reason)
        : undefined;

    if (args.confirmedDestinationId !== args.destinationItemId) {
      throw communityError(
        "invalid_input",
        "Confirm the canonical destination before committing the merge.",
        { field: "confirmedDestinationId" },
      );
    }

    const requestHash = await sha256Hex(
      JSON.stringify({
        boardId,
        sourceItemId: args.sourceItemId,
        destinationItemId: args.destinationItemId,
      }),
    );

    const existingOp = await ctx.db
      .query("feedbackMergeOperations")
      .withIndex("by_board_and_request_id", (q) =>
        q.eq("boardId", boardId).eq("requestId", requestId),
      )
      .unique();
    if (existingOp) {
      if (existingOp.requestHash !== requestHash) {
        throw communityError(
          "conflict",
          "This request ID was already used for a different merge operation.",
          { field: "requestId" },
        );
      }
      if (existingOp.status === "completed") {
        return toMergeOperationResult(existingOp);
      }
      const resumed = await runMergeOperationStep(ctx, convexId(existingOp), now, {
        scheduleNext: true,
      });
      return toMergeOperationResult(resumed ?? existingOp);
    }

    const validation = await validateMergeCandidates(
      ctx,
      board,
      args.sourceItemId,
      args.destinationItemId,
    );
    if (!validation.ok) {
      throw communityError(validation.code, validation.message);
    }

    const { source, sourceId, destination, destinationId } = validation;
    const currentSourceVersion = assertFeedbackItemVersion(source, args.expectedSourceVersion);
    const currentDestinationVersion = assertFeedbackItemVersion(
      destination,
      args.expectedDestinationVersion,
    );
    if (args.expectedBoardVersion !== undefined) {
      assertBoardVersion(board, args.expectedBoardVersion);
    }

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });
    const actorParticipant = await ensureParticipantRecord(ctx, actor, now);

    const operationId = await ctx.db.insert("feedbackMergeOperations", {
      boardId,
      boardSlug: board.slug,
      sourceItemId: sourceId,
      sourceSlug: source.slug,
      sourceTitle: source.title,
      destinationItemId: destinationId,
      destinationSlug: destination.slug,
      destinationTitle: destination.title,
      requestId,
      requestHash,
      ...(normalizedReason !== undefined ? { reason: normalizedReason } : {}),
      status: "in_progress",
      phase: "chains",
      batchSize,
      batchesProcessed: 0,
      chainsCollapsed: 0,
      commentsMoved: 0,
      hiddenCommentsMoved: 0,
      attachmentsMoved: 0,
      votesMigrated: 0,
      votesDeduplicated: 0,
      votesConflicted: 0,
      followersMigrated: 0,
      followersDeduplicated: 0,
      followersOptedOut: 0,
      createdByAuthUserId: actor.authUserId,
      createdByHandle: actorParticipant.handle,
      createdByDisplayName: actorParticipant.displayName,
      createdAt: now,
      updatedAt: now,
    });

    // Atomically mark source as merged into destination so every read, write, list, search, and permalink
    // immediately routes to the canonical destination while preserving source identity and history.
    await ctx.db.patch(sourceId, {
      mergedIntoFeedbackItemId: destinationId,
      mergedAt: now,
      mergedByAuthUserId: actor.authUserId,
      mergeOperationId: operationId,
      searchText: "",
      version: currentSourceVersion + 1,
      updatedAt: now,
    });

    // Preserve destination status and increment consolidated source count (carrying over chained sources).
    await ctx.db.patch(destinationId, {
      version: currentDestinationVersion + 1,
      mergedSourceCount: (destination.mergedSourceCount ?? 0) + 1 + (source.mergedSourceCount ?? 0),
      updatedAt: now,
    });

    if (board.publishedItemCount !== undefined) {
      await ctx.db.patch(boardId, {
        publishedItemCount: Math.max(0, board.publishedItemCount - 1),
        updatedAt: now,
      });
    }

    const updated = await runMergeOperationStep(ctx, operationId, now, {
      scheduleNext: true,
    });
    if (!updated) {
      throw communityError("not_found", "Merge operation could not be loaded after starting.");
    }
    return toMergeOperationResult(updated);
  },
});

export const processMergeOperationBatch = internalMutation({
  args: {
    operationId: v.id("feedbackMergeOperations"),
  },
  returns: v.union(v.null(), mergeOperationResultValidator),
  handler: async (ctx, args) => {
    const updated = await runMergeOperationStep(ctx, args.operationId, Date.now(), {
      scheduleNext: true,
    });
    return updated ? toMergeOperationResult(updated) : null;
  },
});

export const sweepPendingMergeOperations = internalMutation({
  args: {},
  returns: v.object({
    resumed: v.number(),
  }),
  handler: async (ctx) => {
    const pending = await ctx.db
      .query("feedbackMergeOperations")
      .withIndex("by_status_and_updated_at", (q) => q.eq("status", "in_progress"))
      .take(10);
    for (const op of pending) {
      await ctx.scheduler.runAfter(0, internal.merges.processMergeOperationBatch, {
        operationId: convexId(op),
      });
    }
    return { resumed: pending.length };
  },
});
