import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { mutation, query } from "./_generated/server";
import {
  attachmentBindingInputValidator,
  bindStagedUploadsToParent,
  deleteAttachmentsForComment,
  loadAttachmentsForComments,
  normalizeAttachmentBindings,
} from "./attachments";
import {
  assertNotSuspendedOnBoard,
  enforceWriteRateLimit,
  ensureParticipantRecord,
  requireAuthenticatedActor,
  requireBoardParticipation,
  resolveActor,
  sha256Hex,
  type CommunityDbCtx,
  type ResolvedActor,
} from "./authz";
import {
  getActiveMergeSourceIds,
  resolveCanonicalFeedbackItemById,
  resolveCanonicalFeedbackItemBySlug,
  resolveCanonicalFeedbackItemForBoard,
} from "./canonical";
import { enforceContentBurstLimit, flagSuspectedSpamIfNeeded } from "./moderation";
import { enqueueNotificationEvent } from "./notifications";
import {
  feedbackVisibilityValidator,
  publicAttachmentValidator,
  type FeedbackVisibility,
  type PublicAttachment,
} from "./exampleContent";
import { convexId } from "./participantsHelpers";
import {
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_QUERY_LIMITS,
  assertCommentVersion,
  assertNoUnsupportedMarkup,
  canDiscussOnFeedbackItem,
  canManageBoard,
  canReadBoard,
  canReadComment,
  canReadFeedbackItem,
  communityError,
  getCommentVisibility,
  isCommentWithdrawn,
  isDiscussionLocked,
  isFeedbackItemPublished,
  isParticipationEnabled,
  validateBoundedText,
  validateRateLimitNumber,
  validateRequestId,
} from "./policy";

const RECEIPT_PRUNE_BATCH = 32;

export const publicCommentValidator = v.object({
  id: v.string(),
  boardId: v.string(),
  feedbackItemId: v.string(),
  authorName: v.optional(v.string()),
  authorRole: v.optional(v.literal("team")),
  body: v.optional(v.string()),
  visibility: feedbackVisibilityValidator,
  withdrawn: v.boolean(),
  withdrawnAt: v.optional(v.number()),
  version: v.number(),
  createdAt: v.number(),
  updatedAt: v.number(),
  editedAt: v.optional(v.number()),
  attachments: v.optional(v.array(publicAttachmentValidator)),
  mergedFromSlug: v.optional(v.string()),
  mergedFromTitle: v.optional(v.string()),
  canEdit: v.boolean(),
  canWithdraw: v.boolean(),
});

export interface PublicComment {
  readonly id: string;
  readonly boardId: string;
  readonly feedbackItemId: string;
  readonly authorName?: string;
  readonly authorRole?: "team";
  readonly body?: string;
  readonly visibility: FeedbackVisibility;
  readonly withdrawn: boolean;
  readonly withdrawnAt?: number;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly editedAt?: number;
  readonly attachments?: PublicAttachment[];
  readonly mergedFromSlug?: string;
  readonly mergedFromTitle?: string;
  readonly canEdit: boolean;
  readonly canWithdraw: boolean;
}

export const listCommentsResultValidator = v.object({
  boardId: v.string(),
  feedbackItemId: v.string(),
  discussionsEnabled: v.boolean(),
  discussionLocked: v.boolean(),
  canComment: v.boolean(),
  commentCount: v.number(),
  comments: v.array(publicCommentValidator),
  hasOlder: v.boolean(),
  olderBeforeCreatedAt: v.optional(v.number()),
  olderBeforeId: v.optional(v.string()),
  hasNewer: v.boolean(),
  newerAfterCreatedAt: v.optional(v.number()),
  newerAfterId: v.optional(v.string()),
  targetFound: v.optional(v.boolean()),
});

export interface ListCommentsResult {
  readonly boardId: string;
  readonly feedbackItemId: string;
  readonly discussionsEnabled: boolean;
  readonly discussionLocked: boolean;
  readonly canComment: boolean;
  readonly commentCount: number;
  readonly comments: PublicComment[];
  readonly hasOlder: boolean;
  readonly olderBeforeCreatedAt?: number;
  readonly olderBeforeId?: string;
  readonly hasNewer: boolean;
  readonly newerAfterCreatedAt?: number;
  readonly newerAfterId?: string;
  readonly targetFound?: boolean;
}

export interface PublicCommentProjectionOptions {
  readonly staffUserIds: ReadonlySet<string>;
  readonly viewerAuthUserId?: string | null;
  readonly canAuthorMutate: boolean;
  readonly canonicalFeedbackItemId?: string | undefined;
  readonly participantNames?: ReadonlyMap<string, string>;
  readonly attachmentsByComment?: ReadonlyMap<string, readonly PublicAttachment[]>;
}

// Resolves active staff (installation owners and board-scoped maintainers) for a board from live grants,
// excluding suspended accounts so revoked or suspended staff badges disappear immediately.
export async function resolveBoardStaffUserIds(
  ctx: CommunityDbCtx,
  boardId: Id<"boards">,
): Promise<ReadonlySet<string>> {
  const [owners, grants, boardSuspensions] = await Promise.all([
    ctx.db
      .query("installationRoles")
      .withIndex("by_role", (q) => q.eq("role", "owner"))
      .collect(),
    ctx.db
      .query("boardGrants")
      .withIndex("by_board", (q) => q.eq("boardId", boardId))
      .collect(),
    ctx.db
      .query("boardSuspensions")
      .withIndex("by_board_and_suspended_at", (q) => q.eq("boardId", boardId))
      .collect(),
  ]);

  const ownerSet = new Set<string>();
  const candidateIds = new Set<string>();
  for (const owner of owners) {
    ownerSet.add(owner.authUserId);
    candidateIds.add(owner.authUserId);
  }
  const boardSuspendedIds = new Set<string>();
  for (const suspension of boardSuspensions) {
    boardSuspendedIds.add(suspension.authUserId);
  }
  for (const grant of grants) {
    if (grant.role === "maintainer" && !boardSuspendedIds.has(grant.authUserId)) {
      candidateIds.add(grant.authUserId);
    }
  }
  if (candidateIds.size === 0) return candidateIds;

  const staffIds = new Set<string>();
  await Promise.all(
    [...candidateIds].map(async (authUserId) => {
      const participant = await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
        .unique();
      if (
        participant?.suspendedAt === undefined &&
        (ownerSet.has(authUserId) || !boardSuspendedIds.has(authUserId))
      ) {
        staffIds.add(authUserId);
      }
    }),
  );
  return staffIds;
}

async function loadParticipantDisplayNames(
  ctx: CommunityDbCtx,
  comments: readonly Doc<"feedbackComments">[],
): Promise<ReadonlyMap<string, string>> {
  const authorIds = new Set<string>();
  for (const comment of comments) {
    if (!isCommentWithdrawn(comment)) {
      authorIds.add(comment.authorAuthUserId);
    }
  }
  const names = new Map<string, string>();
  await Promise.all(
    [...authorIds].map(async (authUserId) => {
      const participant = await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
        .unique();
      if (participant?.displayName) {
        names.set(authUserId, participant.displayName);
      }
    }),
  );
  return names;
}

// Single public comment projection shared by discussion queries, moderation, attachments, and followers.
// Never exposes private auth IDs, handles, or withdrawn bodies.
export function toPublicComment(
  comment: Doc<"feedbackComments">,
  options: PublicCommentProjectionOptions,
): PublicComment {
  const id = convexId(comment);
  const visibility = getCommentVisibility(comment);
  const projectedItemId = options.canonicalFeedbackItemId ?? comment.feedbackItemId;
  if (isCommentWithdrawn(comment)) {
    return {
      id,
      boardId: comment.boardId,
      feedbackItemId: projectedItemId,
      visibility,
      withdrawn: true,
      ...(comment.withdrawnAt !== undefined ? { withdrawnAt: comment.withdrawnAt } : {}),
      version: comment.version,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      canEdit: false,
      canWithdraw: false,
    };
  }

  const isMergedSourcePost = comment.mergedFromFeedbackItemId !== undefined;
  const isAuthor =
    Boolean(options.viewerAuthUserId) && options.viewerAuthUserId === comment.authorAuthUserId;
  const isTeam = options.staffUserIds.has(comment.authorAuthUserId);
  const canAuthorAct =
    !isMergedSourcePost && isAuthor && options.canAuthorMutate && visibility === "public";

  const commentAttachments = options.attachmentsByComment?.get(id);

  return {
    id,
    boardId: comment.boardId,
    feedbackItemId: projectedItemId,
    authorName: options.participantNames?.get(comment.authorAuthUserId) ?? comment.authorName,
    ...(isTeam ? { authorRole: "team" as const } : {}),
    body: comment.body,
    visibility,
    withdrawn: false,
    version: comment.version,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    ...(comment.editedAt !== undefined ? { editedAt: comment.editedAt } : {}),
    ...(commentAttachments && commentAttachments.length > 0
      ? { attachments: [...commentAttachments] }
      : {}),
    ...(comment.mergedFromSlug !== undefined ? { mergedFromSlug: comment.mergedFromSlug } : {}),
    ...(comment.mergedFromTitle !== undefined ? { mergedFromTitle: comment.mergedFromTitle } : {}),
    canEdit: canAuthorAct,
    canWithdraw: canAuthorAct,
  };
}

// Common readable comment lookup shared across public reads, moderation, attachments, and followers.
export async function loadReadableComment(
  ctx: CommunityDbCtx,
  actor: ResolvedActor,
  rawCommentId: string,
): Promise<{
  readonly comment: Doc<"feedbackComments">;
  readonly item: Doc<"feedbackItems">;
  readonly board: Doc<"boards">;
  readonly staffUserIds: ReadonlySet<string>;
} | null> {
  const commentId = ctx.db.normalizeId("feedbackComments", rawCommentId);
  if (!commentId) return null;
  const comment = await ctx.db.get(commentId);
  if (!comment) return null;
  const [board, resolvedItem] = await Promise.all([
    ctx.db.get(comment.boardId),
    resolveCanonicalFeedbackItemById(ctx, comment.feedbackItemId),
  ]);
  const item = resolvedItem?.canonicalItem ?? null;
  if (!board || !item || !canReadComment(actor, board, item, comment)) {
    return null;
  }
  const staffUserIds = await resolveBoardStaffUserIds(ctx, convexId(board));
  return { comment, item, board, staffUserIds };
}

function compareOldestFirst(a: Doc<"feedbackComments">, b: Doc<"feedbackComments">): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  const aId = convexId(a);
  const bId = convexId(b);
  if (aId === bId) return 0;
  return aId < bId ? -1 : 1;
}

function isBeforeCommentCursor(
  row: { readonly createdAt: number },
  rowId: string,
  beforeCreatedAt: number | undefined,
  beforeId: string | undefined,
): boolean {
  if (beforeCreatedAt === undefined) return true;
  if (row.createdAt < beforeCreatedAt) return true;
  if (row.createdAt > beforeCreatedAt) return false;
  return beforeId !== undefined && rowId < beforeId;
}

function isAfterCommentCursor(
  row: { readonly createdAt: number },
  rowId: string,
  afterCreatedAt: number | undefined,
  afterId: string | undefined,
): boolean {
  if (afterCreatedAt === undefined) return true;
  if (row.createdAt > afterCreatedAt) return true;
  if (row.createdAt < afterCreatedAt) return false;
  return afterId !== undefined && rowId > afterId;
}

async function queryCommentsBefore(
  ctx: QueryCtx,
  options: {
    readonly actor: ResolvedActor;
    readonly board: Doc<"boards">;
    readonly item: Doc<"feedbackItems">;
    readonly itemIds?: readonly Id<"feedbackItems">[] | undefined;
    readonly limit: number;
    readonly beforeCreatedAt?: number | undefined;
    readonly beforeId?: string | undefined;
  },
): Promise<{ readonly page: Doc<"feedbackComments">[]; readonly hasOlder: boolean }> {
  const { actor, board, item, limit, beforeCreatedAt, beforeId } = options;
  if (limit <= 0) {
    const check = await queryCommentsBefore(ctx, { ...options, limit: 1 });
    return { page: [], hasOlder: check.page.length > 0 };
  }
  const targetItemIds =
    options.itemIds && options.itemIds.length > 0 ? options.itemIds : [convexId(item)];
  const collected: Doc<"feedbackComments">[] = [];
  const seenIds = new Set<string>();

  for (const currentItemId of targetItemIds) {
    const stream = ctx.db
      .query("feedbackComments")
      .withIndex("by_item_and_created_at", (q) => {
        const scoped = q.eq("feedbackItemId", currentItemId);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc");

    let scanned = 0;
    let perItemFound = 0;
    let boundaryCreatedAt: number | undefined;

    for await (const comment of stream) {
      scanned += 1;
      if (boundaryCreatedAt !== undefined && comment.createdAt < boundaryCreatedAt) {
        break;
      }
      const commentId = convexId(comment);
      if (!isBeforeCommentCursor(comment, commentId, beforeCreatedAt, beforeId)) {
        if (scanned >= COMMUNITY_QUERY_LIMITS.maxCommentsScan) break;
        continue;
      }
      if (!canReadComment(actor, board, item, comment)) {
        if (scanned >= COMMUNITY_QUERY_LIMITS.maxCommentsScan) break;
        continue;
      }
      if (!seenIds.has(commentId)) {
        seenIds.add(commentId);
        collected.push(comment);
        perItemFound += 1;
      }
      if (perItemFound > limit && boundaryCreatedAt === undefined) {
        boundaryCreatedAt = comment.createdAt;
      }
      if (scanned >= COMMUNITY_QUERY_LIMITS.maxCommentsScan) {
        break;
      }
    }
  }

  collected.sort(compareOldestFirst);
  const hasOlder = collected.length > limit;
  const page = hasOlder ? collected.slice(collected.length - limit) : collected;
  return { page, hasOlder };
}

async function queryCommentsAfter(
  ctx: QueryCtx,
  options: {
    readonly actor: ResolvedActor;
    readonly board: Doc<"boards">;
    readonly item: Doc<"feedbackItems">;
    readonly itemIds?: readonly Id<"feedbackItems">[] | undefined;
    readonly limit: number;
    readonly afterCreatedAt: number;
    readonly afterId?: string | undefined;
  },
): Promise<{ readonly page: Doc<"feedbackComments">[]; readonly hasNewer: boolean }> {
  const { actor, board, item, limit, afterCreatedAt, afterId } = options;
  if (limit <= 0) {
    const check = await queryCommentsAfter(ctx, { ...options, limit: 1 });
    return { page: [], hasNewer: check.page.length > 0 };
  }
  const targetItemIds =
    options.itemIds && options.itemIds.length > 0 ? options.itemIds : [convexId(item)];
  const collected: Doc<"feedbackComments">[] = [];
  const seenIds = new Set<string>();

  for (const currentItemId of targetItemIds) {
    const stream = ctx.db
      .query("feedbackComments")
      .withIndex("by_item_and_created_at", (q) => {
        const scoped = q.eq("feedbackItemId", currentItemId);
        return afterId !== undefined
          ? scoped.gte("createdAt", afterCreatedAt)
          : scoped.gt("createdAt", afterCreatedAt);
      })
      .order("asc");

    let scanned = 0;
    let perItemFound = 0;
    let boundaryCreatedAt: number | undefined;

    for await (const comment of stream) {
      scanned += 1;
      if (boundaryCreatedAt !== undefined && comment.createdAt > boundaryCreatedAt) {
        break;
      }
      const commentId = convexId(comment);
      if (!isAfterCommentCursor(comment, commentId, afterCreatedAt, afterId)) {
        if (scanned >= COMMUNITY_QUERY_LIMITS.maxCommentsScan) break;
        continue;
      }
      if (!canReadComment(actor, board, item, comment)) {
        if (scanned >= COMMUNITY_QUERY_LIMITS.maxCommentsScan) break;
        continue;
      }
      if (!seenIds.has(commentId)) {
        seenIds.add(commentId);
        collected.push(comment);
        perItemFound += 1;
      }
      if (perItemFound > limit && boundaryCreatedAt === undefined) {
        boundaryCreatedAt = comment.createdAt;
      }
      if (scanned >= COMMUNITY_QUERY_LIMITS.maxCommentsScan) {
        break;
      }
    }
  }

  collected.sort(compareOldestFirst);
  const hasNewer = collected.length > limit;
  const page = hasNewer ? collected.slice(0, limit) : collected;
  return { page, hasNewer };
}

export const list = query({
  args: {
    boardSlug: v.string(),
    itemSlug: v.string(),
    limit: v.optional(v.number()),
    beforeCreatedAt: v.optional(v.number()),
    beforeId: v.optional(v.string()),
    afterCreatedAt: v.optional(v.number()),
    afterId: v.optional(v.string()),
    targetCommentId: v.optional(v.string()),
  },
  returns: v.union(v.null(), listCommentsResultValidator),
  handler: async (ctx, args): Promise<ListCommentsResult | null> => {
    if (args.beforeCreatedAt !== undefined && args.afterCreatedAt !== undefined) {
      throw communityError("invalid_input", "Specify either beforeCreatedAt or afterCreatedAt.", {
        field: "beforeCreatedAt",
      });
    }
    if (args.beforeCreatedAt !== undefined && !Number.isFinite(args.beforeCreatedAt)) {
      throw communityError("invalid_input", "beforeCreatedAt must be a finite number.", {
        field: "beforeCreatedAt",
      });
    }
    if (args.afterCreatedAt !== undefined && !Number.isFinite(args.afterCreatedAt)) {
      throw communityError("invalid_input", "afterCreatedAt must be a finite number.", {
        field: "afterCreatedAt",
      });
    }
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_QUERY_LIMITS.maxCommentsLimit,
          })
        : COMMUNITY_QUERY_LIMITS.defaultCommentsLimit;

    const normalizedBoardSlug = args.boardSlug.trim().toLowerCase();
    const normalizedItemSlug = args.itemSlug.trim();
    const [actor, board] = await Promise.all([
      resolveActor(ctx),
      ctx.db
        .query("boards")
        .withIndex("by_slug", (q) => q.eq("slug", normalizedBoardSlug))
        .unique(),
    ]);
    if (!board || !canReadBoard(actor, board)) {
      return null;
    }
    const resolved = await resolveCanonicalFeedbackItemBySlug(ctx, board, normalizedItemSlug);
    if (!resolved || !canReadFeedbackItem(actor, board, resolved.canonicalItem)) {
      return null;
    }
    const item = resolved.canonicalItem;
    const boardId = convexId(board);
    const itemId = resolved.canonicalItemId;
    const activeSourceIds = await getActiveMergeSourceIds(ctx, itemId);
    const itemIds: Id<"feedbackItems">[] = [itemId, ...activeSourceIds];
    const discussionLocked = isDiscussionLocked(item);
    const discussionsEnabled =
      isParticipationEnabled(board, "discussion") &&
      isFeedbackItemPublished(board, item) &&
      !discussionLocked;
    const canComment = canDiscussOnFeedbackItem(actor, board, item);

    let page: Doc<"feedbackComments">[];
    let hasOlder = false;
    let hasNewer = false;
    let targetFound: boolean | undefined;

    if (args.afterCreatedAt !== undefined) {
      const result = await queryCommentsAfter(ctx, {
        actor,
        board,
        item,
        itemIds,
        limit,
        afterCreatedAt: args.afterCreatedAt,
        afterId: args.afterId,
      });
      page = result.page;
      hasNewer = result.hasNewer;
      hasOlder = true;
    } else if (args.beforeCreatedAt !== undefined) {
      const result = await queryCommentsBefore(ctx, {
        actor,
        board,
        item,
        itemIds,
        limit,
        beforeCreatedAt: args.beforeCreatedAt,
        beforeId: args.beforeId,
      });
      page = result.page;
      hasOlder = result.hasOlder;
      hasNewer = true;
    } else if (args.targetCommentId !== undefined && args.targetCommentId.trim().length > 0) {
      const targetId = ctx.db.normalizeId("feedbackComments", args.targetCommentId.trim());
      const target = targetId ? await ctx.db.get(targetId) : null;
      const targetReadable =
        target !== null &&
        itemIds.includes(target.feedbackItemId) &&
        canReadComment(actor, board, item, target);

      const latest = await queryCommentsBefore(ctx, { actor, board, item, itemIds, limit });
      if (!targetReadable || !target) {
        page = latest.page;
        hasOlder = latest.hasOlder;
        hasNewer = false;
        targetFound = false;
      } else if (latest.page.some((entry) => convexId(entry) === convexId(target))) {
        page = latest.page;
        hasOlder = latest.hasOlder;
        hasNewer = false;
        targetFound = true;
      } else {
        const beforeBudget = Math.floor((limit - 1) / 2);
        const older = await queryCommentsBefore(ctx, {
          actor,
          board,
          item,
          itemIds,
          limit: beforeBudget,
          beforeCreatedAt: target.createdAt,
          beforeId: convexId(target),
        });
        const afterBudget = Math.max(0, limit - 1 - older.page.length);
        const newer = await queryCommentsAfter(ctx, {
          actor,
          board,
          item,
          itemIds,
          limit: afterBudget,
          afterCreatedAt: target.createdAt,
          afterId: convexId(target),
        });
        page = [...older.page, target, ...newer.page];
        hasOlder = older.hasOlder;
        hasNewer = newer.hasNewer;
        targetFound = true;
      }
    } else {
      const latest = await queryCommentsBefore(ctx, { actor, board, item, itemIds, limit });
      page = latest.page;
      hasOlder = latest.hasOlder;
      hasNewer = false;
    }

    let pendingPublicComments = 0;
    for (const sourceId of activeSourceIds) {
      const remaining = await ctx.db
        .query("feedbackComments")
        .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", sourceId))
        .collect();
      for (const comment of remaining) {
        if (getCommentVisibility(comment) === "public" && !isCommentWithdrawn(comment)) {
          pendingPublicComments += 1;
        }
      }
    }

    const [staffUserIds, participantNames, attachmentsByComment] = await Promise.all([
      resolveBoardStaffUserIds(ctx, boardId),
      loadParticipantDisplayNames(ctx, page),
      loadAttachmentsForComments(ctx, page),
    ]);
    const viewerAuthUserId = actor.authenticated ? actor.authUserId : null;
    const projected = page.map((comment) =>
      toPublicComment(comment, {
        staffUserIds,
        viewerAuthUserId,
        canAuthorMutate: canComment,
        canonicalFeedbackItemId: itemId,
        participantNames,
        attachmentsByComment,
      }),
    );

    const first = page[0];
    const last = page[page.length - 1];

    return {
      boardId,
      feedbackItemId: itemId,
      discussionsEnabled,
      discussionLocked,
      canComment,
      commentCount: item.commentCount + pendingPublicComments,
      comments: projected,
      hasOlder,
      ...(hasOlder && first
        ? { olderBeforeCreatedAt: first.createdAt, olderBeforeId: convexId(first) }
        : {}),
      hasNewer,
      ...(hasNewer && last
        ? { newerAfterCreatedAt: last.createdAt, newerAfterId: convexId(last) }
        : {}),
      ...(targetFound !== undefined ? { targetFound } : {}),
    };
  },
});

export const get = query({
  args: {
    commentId: v.string(),
  },
  returns: v.union(v.null(), publicCommentValidator),
  handler: async (ctx, args): Promise<PublicComment | null> => {
    const actor = await resolveActor(ctx);
    const loaded = await loadReadableComment(ctx, actor, args.commentId);
    if (!loaded) return null;
    const [participantNames, attachmentsByComment] = await Promise.all([
      loadParticipantDisplayNames(ctx, [loaded.comment]),
      loadAttachmentsForComments(ctx, [loaded.comment]),
    ]);
    const canAuthorMutate = canDiscussOnFeedbackItem(actor, loaded.board, loaded.item);
    return toPublicComment(loaded.comment, {
      staffUserIds: loaded.staffUserIds,
      viewerAuthUserId: actor.authenticated ? actor.authUserId : null,
      canAuthorMutate,
      canonicalFeedbackItemId: convexId(loaded.item),
      participantNames,
      attachmentsByComment,
    });
  },
});

export const create = mutation({
  args: {
    boardId: v.string(),
    feedbackItemId: v.string(),
    body: v.string(),
    requestId: v.optional(v.string()),
    attachments: v.optional(v.array(attachmentBindingInputValidator)),
  },
  returns: publicCommentValidator,
  handler: async (ctx, args): Promise<PublicComment> => {
    const now = Date.now();
    const { actor, board } = await requireBoardParticipation(ctx, args.boardId, "discussion");
    const boardId = convexId(board);

    const resolved = await resolveCanonicalFeedbackItemForBoard(ctx, board, args.feedbackItemId);
    if (!resolved) {
      throw communityError("not_found", "Request not found.");
    }
    const item = resolved.canonicalItem;
    if (!isFeedbackItemPublished(board, item)) {
      if (canManageBoard(actor, boardId) && item.visibility !== "removed") {
        throw communityError("participation_disabled", "Discussions are closed on this request.");
      }
      throw communityError("not_found", "Request not found.");
    }
    if (isDiscussionLocked(item)) {
      throw communityError("discussion_locked", "This discussion is locked.");
    }

    const body = validateBoundedText(args.body, {
      field: "body",
      min: COMMUNITY_INPUT_LIMITS.commentBodyMin,
      max: COMMUNITY_INPUT_LIMITS.commentBodyMax,
      allowNewlines: true,
    });
    assertNoUnsupportedMarkup(body, "body");

    const attachmentBindings = normalizeAttachmentBindings(args.attachments, "comment");
    const requestId = args.requestId !== undefined ? validateRequestId(args.requestId) : undefined;
    const requestHash =
      requestId !== undefined
        ? await sha256Hex(
            JSON.stringify({
              boardId,
              body,
              attachments: attachmentBindings,
            }),
          )
        : undefined;

    if (requestId !== undefined && requestHash !== undefined) {
      const activeSourceIds = await getActiveMergeSourceIds(ctx, convexId(item));
      const receiptScopeIds = [
        ...new Set([convexId(item), ...resolved.chainIds, ...activeSourceIds]),
      ];
      let existingReceipt: Doc<"commentReceipts"> | null = null;
      for (const scopeItemId of receiptScopeIds) {
        const candidate = await ctx.db
          .query("commentReceipts")
          .withIndex("by_scope_and_request_id", (q) =>
            q
              .eq("feedbackItemId", scopeItemId)
              .eq("authorAuthUserId", actor.authUserId)
              .eq("requestId", requestId),
          )
          .unique();
        if (candidate) {
          existingReceipt = candidate;
          break;
        }
      }
      if (existingReceipt) {
        const existingComment = await ctx.db.get(existingReceipt.commentId);
        let hashMatches = existingReceipt.requestHash === requestHash;
        if (!hashMatches) {
          // Support legacy receipts created with an item-scoped hash before merge consolidation.
          const legacyScopeIds = new Set<string>([
            existingReceipt.feedbackItemId,
            ...receiptScopeIds,
          ]);
          if (existingComment?.originFeedbackItemId) {
            legacyScopeIds.add(existingComment.originFeedbackItemId);
          }
          for (const legacyItemId of legacyScopeIds) {
            const legacyHash = await sha256Hex(
              JSON.stringify({
                boardId,
                feedbackItemId: legacyItemId,
                body,
                attachments: attachmentBindings,
              }),
            );
            if (existingReceipt.requestHash === legacyHash) {
              hashMatches = true;
              break;
            }
          }
        }
        if (!hashMatches) {
          throw communityError(
            "conflict",
            "This request ID was already used for a different comment.",
            { field: "requestId" },
          );
        }
        if (!existingComment || !canReadComment(actor, board, item, existingComment)) {
          throw communityError(
            "conflict",
            "The original comment for this request ID is no longer available.",
            { field: "requestId" },
          );
        }
        const [staffUserIds, participantNames, attachmentsByComment] = await Promise.all([
          resolveBoardStaffUserIds(ctx, boardId),
          loadParticipantDisplayNames(ctx, [existingComment]),
          loadAttachmentsForComments(ctx, [existingComment]),
        ]);
        return toPublicComment(existingComment, {
          staffUserIds,
          viewerAuthUserId: actor.authUserId,
          canAuthorMutate: true,
          participantNames,
          attachmentsByComment,
        });
      }
    }

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });
    const { recentBurstCount } = await enforceContentBurstLimit(ctx, {
      actor,
      board,
      targetKind: "comment",
      nowMs: now,
    });

    const existingComments = await ctx.db
      .query("feedbackComments")
      .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", convexId(item)))
      .take(COMMUNITY_INPUT_LIMITS.maxCommentsPerItem);
    if (existingComments.length >= COMMUNITY_INPUT_LIMITS.maxCommentsPerItem) {
      throw communityError(
        "board_capacity_reached",
        "This request has reached its comment limit.",
        { scope: "board" },
      );
    }

    const participant = await ensureParticipantRecord(ctx, actor, now);
    const insertedId = await ctx.db.insert("feedbackComments", {
      boardId,
      feedbackItemId: convexId(item),
      authorAuthUserId: actor.authUserId,
      authorName: participant.displayName,
      authorHandle: participant.handle,
      body,
      visibility: "public",
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    const boundAttachments = await bindStagedUploadsToParent(ctx, {
      actor,
      board,
      parentKind: "comment",
      feedbackItemId: convexId(item),
      commentId: insertedId,
      bindings: attachmentBindings,
      nowMs: now,
    });

    if (requestId !== undefined && requestHash !== undefined) {
      const expiredReceipts = await ctx.db
        .query("commentReceipts")
        .withIndex("by_expires_at", (q) => q.lte("expiresAt", now))
        .take(RECEIPT_PRUNE_BATCH);
      for (const expired of expiredReceipts) {
        await ctx.db.delete(convexId(expired));
      }
      await ctx.db.insert("commentReceipts", {
        feedbackItemId: convexId(item),
        authorAuthUserId: actor.authUserId,
        requestId,
        requestHash,
        commentId: insertedId,
        createdAt: now,
        expiresAt: now + COMMUNITY_INPUT_LIMITS.commentReceiptTtlMs,
      });
    }

    await ctx.db.patch(convexId(item), {
      commentCount: item.commentCount + 1,
      updatedAt: now,
    });

    const [created, staffUserIds] = await Promise.all([
      ctx.db.get(insertedId),
      resolveBoardStaffUserIds(ctx, boardId),
    ]);
    if (!created) {
      throw communityError("not_found", "Comment could not be loaded after creation.");
    }
    await flagSuspectedSpamIfNeeded(ctx, {
      actor,
      participant,
      board,
      targetKind: "comment",
      feedbackItem: item,
      comment: created,
      recentBurstCount,
      nowMs: now,
    });
    await enqueueNotificationEvent(ctx, {
      kind: "comment_created",
      board,
      item,
      comment: created,
      actorAuthUserId: actor.authUserId,
      actorDisplayName: participant.displayName,
      nowMs: now,
    });
    return toPublicComment(created, {
      staffUserIds,
      viewerAuthUserId: actor.authUserId,
      canAuthorMutate: true,
      participantNames: new Map([[actor.authUserId, participant.displayName]]),
      attachmentsByComment: new Map([[insertedId, boundAttachments]]),
    });
  },
});

export const edit = mutation({
  args: {
    commentId: v.string(),
    body: v.string(),
    expectedVersion: v.number(),
  },
  returns: publicCommentValidator,
  handler: async (ctx, args): Promise<PublicComment> => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);

    const commentId = ctx.db.normalizeId("feedbackComments", args.commentId);
    const comment = commentId ? await ctx.db.get(commentId) : null;
    if (!comment) {
      throw communityError("not_found", "Comment not found.");
    }
    const [board, resolvedItem] = await Promise.all([
      ctx.db.get(comment.boardId),
      resolveCanonicalFeedbackItemById(ctx, comment.feedbackItemId),
    ]);
    const item = resolvedItem?.canonicalItem ?? null;
    if (!board || !item || !isFeedbackItemPublished(board, item)) {
      if (board && canManageBoard(actor, convexId(board)) && item?.visibility !== "removed") {
        throw communityError("participation_disabled", "Discussions are closed on this request.");
      }
      throw communityError("not_found", "Comment not found.");
    }
    assertNotSuspendedOnBoard(actor, convexId(board));
    if (isDiscussionLocked(item)) {
      throw communityError("discussion_locked", "This discussion is locked.");
    }
    if (!isParticipationEnabled(board, "discussion")) {
      throw communityError("participation_disabled", "Discussions are disabled on this board.");
    }
    if (getCommentVisibility(comment) !== "public") {
      throw communityError("not_found", "Comment not found.");
    }
    if (comment.mergedFromFeedbackItemId !== undefined) {
      throw communityError("forbidden", "Merged duplicate records cannot be edited.");
    }
    if (comment.authorAuthUserId !== actor.authUserId) {
      throw communityError("forbidden", "You can only edit your own comments.");
    }
    if (isCommentWithdrawn(comment)) {
      throw communityError("conflict", "Withdrawn comments cannot be edited.");
    }

    const currentVersion = assertCommentVersion(comment, args.expectedVersion);

    const body = validateBoundedText(args.body, {
      field: "body",
      min: COMMUNITY_INPUT_LIMITS.commentBodyMin,
      max: COMMUNITY_INPUT_LIMITS.commentBodyMax,
      allowNewlines: true,
    });
    assertNoUnsupportedMarkup(body, "body");

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    await ctx.db.patch(convexId(comment), {
      body,
      version: currentVersion + 1,
      updatedAt: now,
      editedAt: now,
    });

    const [updated, staffUserIds] = await Promise.all([
      ctx.db.get(convexId(comment)),
      resolveBoardStaffUserIds(ctx, convexId(board)),
    ]);
    if (!updated) {
      throw communityError("not_found", "Comment could not be loaded after edit.");
    }
    const [participantNames, attachmentsByComment] = await Promise.all([
      loadParticipantDisplayNames(ctx, [updated]),
      loadAttachmentsForComments(ctx, [updated]),
    ]);
    return toPublicComment(updated, {
      staffUserIds,
      viewerAuthUserId: actor.authUserId,
      canAuthorMutate: true,
      participantNames,
      attachmentsByComment,
    });
  },
});

export const withdraw = mutation({
  args: {
    commentId: v.string(),
    expectedVersion: v.number(),
  },
  returns: v.object({
    id: v.string(),
    withdrawn: v.literal(true),
    retainPlaceholder: v.boolean(),
    version: v.number(),
    withdrawnAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);

    const commentId = ctx.db.normalizeId("feedbackComments", args.commentId);
    const comment = commentId ? await ctx.db.get(commentId) : null;
    if (!comment) {
      throw communityError("not_found", "Comment not found.");
    }
    const [board, resolvedItem] = await Promise.all([
      ctx.db.get(comment.boardId),
      resolveCanonicalFeedbackItemById(ctx, comment.feedbackItemId),
    ]);
    const item = resolvedItem?.canonicalItem ?? null;
    if (!board || !item || !isFeedbackItemPublished(board, item)) {
      if (board && canManageBoard(actor, convexId(board)) && item?.visibility !== "removed") {
        throw communityError("participation_disabled", "Discussions are closed on this request.");
      }
      throw communityError("not_found", "Comment not found.");
    }
    assertNotSuspendedOnBoard(actor, convexId(board));
    if (isDiscussionLocked(item)) {
      throw communityError("discussion_locked", "This discussion is locked.");
    }
    if (!isParticipationEnabled(board, "discussion")) {
      throw communityError("participation_disabled", "Discussions are disabled on this board.");
    }
    if (getCommentVisibility(comment) !== "public") {
      throw communityError("not_found", "Comment not found.");
    }
    if (comment.mergedFromFeedbackItemId !== undefined) {
      throw communityError("forbidden", "Merged duplicate records cannot be withdrawn.");
    }
    if (comment.authorAuthUserId !== actor.authUserId) {
      throw communityError("forbidden", "You can only withdraw your own comments.");
    }
    if (isCommentWithdrawn(comment)) {
      throw communityError("conflict", "This comment has already been withdrawn.");
    }

    const currentVersion = assertCommentVersion(comment, args.expectedVersion);

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    // Retain a placeholder only when subsequent visible discussion exists after this comment.
    const selfId = convexId(comment);
    const canonicalItemId = convexId(item);
    const activeSourceIds = await getActiveMergeSourceIds(ctx, canonicalItemId);
    const checkItemIds = [canonicalItemId, ...activeSourceIds];
    let hasLaterVisibleReply = false;
    for (const checkItemId of checkItemIds) {
      if (hasLaterVisibleReply) break;
      const laterStream = ctx.db
        .query("feedbackComments")
        .withIndex("by_item_and_created_at", (q) =>
          q.eq("feedbackItemId", checkItemId).gte("createdAt", comment.createdAt),
        )
        .order("asc");
      for await (const candidate of laterStream) {
        const candidateId = convexId(candidate);
        if (candidateId === selfId) continue;
        if (candidate.createdAt === comment.createdAt && candidateId <= selfId) continue;
        if (
          getCommentVisibility(candidate) === "public" &&
          (!isCommentWithdrawn(candidate) || candidate.retainPlaceholder === true)
        ) {
          hasLaterVisibleReply = true;
          break;
        }
      }
    }

    const nextVersion = currentVersion + 1;
    await deleteAttachmentsForComment(ctx, selfId);
    await ctx.db.patch(selfId, {
      body: "",
      withdrawnAt: now,
      retainPlaceholder: hasLaterVisibleReply,
      visibility: hasLaterVisibleReply ? "public" : "removed",
      version: nextVersion,
      updatedAt: now,
    });

    const ownerItem =
      comment.feedbackItemId === canonicalItemId ? item : await ctx.db.get(comment.feedbackItemId);
    if (ownerItem) {
      await ctx.db.patch(convexId(ownerItem), {
        commentCount: Math.max(0, ownerItem.commentCount - 1),
        updatedAt: now,
      });
    }

    return {
      id: selfId,
      withdrawn: true as const,
      retainPlaceholder: hasLaterVisibleReply,
      version: nextVersion,
      withdrawnAt: now,
    };
  },
});
