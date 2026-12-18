import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation, mutation, query } from "./_generated/server";
import {
  attachmentBindingInputValidator,
  bindStagedUploadsToParent,
  deleteAttachmentsForFeedbackItem,
  loadAttachmentsForFeedbackItem,
  normalizeAttachmentBindings,
} from "./attachments";
import {
  enforceWriteRateLimit,
  ensureParticipantRecord,
  recordAuditLog,
  requireBoardManager,
  requireBoardParticipation,
  resolveActor,
  sha256Hex,
  type ResolvedActor,
} from "./authz";
import {
  getActiveMergeSourceIds,
  hasActiveMergeForItem,
  resolveCanonicalFeedbackItemById,
  resolveCanonicalFeedbackItemBySlug,
  resolveCanonicalFeedbackItemForBoard,
} from "./canonical";
import {
  deleteModerationRecordsForFeedbackItem,
  enforceContentBurstLimit,
  flagSuspectedSpamIfNeeded,
} from "./moderation";
import { deleteNotificationsForFeedbackItem } from "./notifications";
import {
  boardValidator,
  boardVotingModeValidator,
  exampleBoards,
  exampleFeedbackItems,
  feedbackItemValidator,
  feedbackKindValidator,
  feedbackSortValidator,
  feedbackStatusValidator,
  similarFeedbackItemValidator,
  viewerVoteValidator,
  type FeedbackKind,
  type FeedbackSort,
  type FeedbackStatus,
  type PublicAttachment,
  type ViewerVote,
} from "./exampleContent";
import { convexId } from "./participantsHelpers";
import {
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_QUERY_LIMITS,
  COMMUNITY_VOTING_LIMITS,
  assertNoUnsupportedMarkup,
  buildFeedbackSearchText,
  canManageBoard,
  canReadBoard,
  canReadFeedbackItem,
  communityError,
  computeEffectiveVoteCounts,
  computeNetScoreForPolicy,
  getBoardVotingMode,
  getCommentVisibility,
  getEffectiveVoteDirection,
  getFeedbackItemVisibility,
  getRawItemDownvotes,
  getRawItemUpvotes,
  isActorSuspendedOnBoard,
  isBoardPublished,
  isCommentWithdrawn,
  isDiscussionLocked,
  isFeedbackItemPublished,
  matchesSearchTokens,
  mergeDescendingByCreatedAt,
  normalizeSearchQuery,
  scoreSimilarFeedback,
  slugifyFeedbackTitle,
  tokenizeSearchText,
  validateBoundedText,
  validateFeedbackCategoryForBoard,
  validateRateLimitNumber,
  validateRequestId,
  type VisibilityBoardLike,
} from "./policy";

const RECEIPT_PRUNE_BATCH = 32;
const SLUG_GENERATION_ATTEMPTS = 5;

function toPortalBoard(board: Doc<"boards">) {
  return {
    slug: board.slug,
    name: board.name,
    summary: board.summary,
    ...(board.brandMarkUrl !== undefined ? { brandMarkUrl: board.brandMarkUrl } : {}),
    ...(board.accentColor !== undefined ? { accentColor: board.accentColor } : {}),
    ...(board.categories !== undefined ? { categories: [...board.categories] } : {}),
    ...(board.votingMode !== undefined ? { votingMode: board.votingMode } : {}),
    ...(board.publishedItemCount !== undefined
      ? { publishedItemCount: board.publishedItemCount }
      : {}),
  };
}

// Single public projection for Community requests. Never exposes private author IDs, handles, voter lists, or internal fields.
function toPublicFeedbackItem(
  item: Doc<"feedbackItems">,
  board: VisibilityBoardLike,
  viewerVote: ViewerVote = null,
  attachments?: readonly PublicAttachment[],
  meta?: {
    readonly redirectedFromSlug?: string | undefined;
    readonly mergeInProgress?: boolean | undefined;
    readonly commentCountOverride?: number | undefined;
  },
) {
  const counts = computeEffectiveVoteCounts(item, board);
  return {
    id: convexId(item),
    ...(item.boardId !== undefined ? { boardId: item.boardId } : {}),
    projectSlug: item.projectSlug,
    slug: item.slug,
    title: item.title,
    summary: item.summary,
    kind: item.kind ?? ("feature" as const),
    status: item.status,
    category: item.category,
    visibility: getFeedbackItemVisibility(item),
    ...(isDiscussionLocked(item) ? { discussionLocked: true } : {}),
    version: item.version ?? 1,
    votes: counts.netScore,
    upvotes: counts.upvotes,
    downvotes: counts.downvotes,
    affectedCount: counts.affectedCount,
    netScore: counts.netScore,
    trendingScore: counts.trendingScore,
    viewerVote,
    commentCount: meta?.commentCountOverride ?? item.commentCount,
    authorName: item.authorName,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt ?? item.createdAt,
    ...(item.releaseTag !== undefined ? { releaseTag: item.releaseTag } : {}),
    ...(meta?.redirectedFromSlug !== undefined
      ? { redirectedFromSlug: meta.redirectedFromSlug }
      : {}),
    ...(item.mergedSourceCount !== undefined && item.mergedSourceCount > 0
      ? { mergedSourceCount: item.mergedSourceCount }
      : {}),
    ...(meta?.mergeInProgress ? { mergeInProgress: true } : {}),
    ...(attachments !== undefined ? { attachments: [...attachments] } : {}),
    comments: item.comments.map((comment) => ({ ...comment })),
  };
}

function toSimilarFeedbackItem(item: Doc<"feedbackItems">, board: VisibilityBoardLike) {
  const projected = toPublicFeedbackItem(item, board);
  return {
    id: projected.id,
    projectSlug: projected.projectSlug,
    slug: projected.slug,
    title: projected.title,
    kind: projected.kind,
    status: projected.status,
    category: projected.category,
    votes: projected.votes,
    affectedCount: projected.affectedCount,
    netScore: projected.netScore,
    trendingScore: projected.trendingScore,
    commentCount: projected.commentCount,
    authorName: projected.authorName,
    createdAt: projected.createdAt,
    updatedAt: projected.updatedAt,
  };
}

async function resolveViewerVotesForItems(
  ctx: QueryCtx,
  actor: ResolvedActor,
  boardBySlug: ReadonlyMap<string, Doc<"boards">>,
  items: readonly Doc<"feedbackItems">[],
): Promise<Map<string, ViewerVote>> {
  const map = new Map<string, ViewerVote>();
  if (!actor.authenticated || actor.suspended || items.length === 0) {
    return map;
  }
  const lookups = items.map(async (item) => {
    const board = boardBySlug.get(item.projectSlug);
    if (!board || getBoardVotingMode(board) === "disabled") return;
    if (isActorSuspendedOnBoard(actor, convexId(board))) return;
    const itemId = convexId(item);
    const vote = await ctx.db
      .query("feedbackVotes")
      .withIndex("by_item_and_user", (q) =>
        q.eq("feedbackItemId", itemId).eq("authUserId", actor.authUserId),
      )
      .unique();
    const effective = getEffectiveVoteDirection(vote, board, item.kind ?? "feature");
    if (effective !== null) {
      map.set(itemId, effective);
    }
  });
  await Promise.all(lookups);
  return map;
}

function randomSlugSuffix(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function itemRankScore(
  item: Doc<"feedbackItems">,
  sort: Exclude<FeedbackSort, "recent">,
  board: VisibilityBoardLike,
): number {
  const counts = computeEffectiveVoteCounts(item, board);
  return sort === "top" ? counts.netScore : counts.trendingScore;
}

function isBeforeCursor(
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

function isBeforeRankedCursor(
  row: Doc<"feedbackItems">,
  rowScore: number,
  rowId: string,
  beforeScore: number | undefined,
  beforeCreatedAt: number | undefined,
  beforeId: string | undefined,
): boolean {
  if (beforeScore === undefined) return true;
  if (rowScore < beforeScore) return true;
  if (rowScore > beforeScore) return false;
  if (beforeCreatedAt === undefined) return false;
  if (row.createdAt < beforeCreatedAt) return true;
  if (row.createdAt > beforeCreatedAt) return false;
  return beforeId !== undefined && rowId < beforeId;
}

function compareNewestFirst(a: Doc<"feedbackItems">, b: Doc<"feedbackItems">): number {
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  const aId = convexId(a);
  const bId = convexId(b);
  if (aId === bId) return 0;
  return aId > bId ? -1 : 1;
}

function compareRanked(
  a: Doc<"feedbackItems">,
  b: Doc<"feedbackItems">,
  sort: FeedbackSort,
  board: VisibilityBoardLike,
): number {
  if (sort !== "recent") {
    const scoreDiff = itemRankScore(b, sort, board) - itemRankScore(a, sort, board);
    if (scoreDiff !== 0) return scoreDiff;
  }
  return compareNewestFirst(a, b);
}

async function queryBoardItemsPage(
  ctx: QueryCtx,
  options: {
    readonly board: Doc<"boards">;
    readonly isManager: boolean;
    readonly sort: FeedbackSort;
    readonly searchQuery: string;
    readonly status?: FeedbackStatus | undefined;
    readonly kind?: FeedbackKind | undefined;
    readonly categoryKey?: string | undefined;
    readonly limit: number;
    readonly beforeScore?: number | undefined;
    readonly beforeCreatedAt?: number | undefined;
    readonly beforeId?: string | undefined;
  },
): Promise<Doc<"feedbackItems">[]> {
  const {
    board,
    isManager,
    sort,
    searchQuery,
    status,
    kind,
    categoryKey,
    limit,
    beforeScore,
    beforeCreatedAt,
    beforeId,
  } = options;

  const isSearch = searchQuery.length > 0;
  if (isSearch && !isBoardPublished(board)) {
    return [];
  }
  const queryTokens = isSearch ? tokenizeSearchText(searchQuery) : [];

  // On upgraded deployments before backfillRequestMetadata finishes, unbackfilled items lack
  // stored netScore/trendingScore index keys even though itemRankScore derives their effective score.
  // A 1-row index probe detects this in O(1) so backfilled boards stay on the pure indexed stream.
  const hasUnbackfilledRankedItems =
    sort !== "recent" &&
    (
      await ctx.db
        .query("feedbackItems")
        .withIndex(
          sort === "top" ? "by_project_and_net_score" : "by_project_and_trending_score",
          (q) =>
            sort === "top"
              ? q.eq("projectSlug", board.slug).eq("netScore", undefined)
              : q.eq("projectSlug", board.slug).eq("trendingScore", undefined),
        )
        .take(1)
    ).length > 0;

  if (hasUnbackfilledRankedItems) {
    const legacyBase = status
      ? ctx.db
          .query("feedbackItems")
          .withIndex("by_project_status_and_created_at", (q) =>
            q.eq("projectSlug", board.slug).eq("status", status),
          )
          .order("desc")
      : ctx.db
          .query("feedbackItems")
          .withIndex("by_project_and_created_at", (q) => q.eq("projectSlug", board.slug))
          .order("desc");
    const legacyStream = legacyBase.filter((q) => {
      const conditions = [
        q.neq(q.field("visibility"), "removed"),
        q.eq(q.field("mergedIntoFeedbackItemId"), undefined),
      ];
      if (isSearch || !isManager) {
        conditions.push(q.neq(q.field("published"), false));
        conditions.push(q.neq(q.field("visibility"), "hidden"));
      }
      if (kind) {
        if (kind === "feature") {
          conditions.push(q.or(q.eq(q.field("kind"), "feature"), q.eq(q.field("kind"), undefined)));
        } else {
          conditions.push(q.eq(q.field("kind"), kind));
        }
      }
      return conditions.length === 1 ? conditions[0]! : q.and(...conditions);
    });
    const matched: Doc<"feedbackItems">[] = [];
    let scannedLegacy = 0;
    for await (const item of legacyStream) {
      scannedLegacy += 1;
      if (isSearch && !isFeedbackItemPublished(board, item)) {
        if (scannedLegacy >= COMMUNITY_QUERY_LIMITS.maxBoardScan) break;
        continue;
      }
      if (categoryKey) {
        const itemCategoryKey = item.categoryKey ?? item.category.trim().toLowerCase();
        if (itemCategoryKey !== categoryKey) {
          if (scannedLegacy >= COMMUNITY_QUERY_LIMITS.maxBoardScan) break;
          continue;
        }
      }
      if (queryTokens.length > 0 && !matchesSearchTokens(item, queryTokens)) {
        if (scannedLegacy >= COMMUNITY_QUERY_LIMITS.maxBoardScan) break;
        continue;
      }
      const score = itemRankScore(item, sort, board);
      if (
        isBeforeRankedCursor(item, score, convexId(item), beforeScore, beforeCreatedAt, beforeId)
      ) {
        matched.push(item);
      }
      if (scannedLegacy >= COMMUNITY_QUERY_LIMITS.maxBoardScan) break;
    }
    matched.sort((a, b) => compareRanked(a, b, sort, board));
    return matched.slice(0, limit + 1);
  }

  const buildFilteredStream = (
    segment: "all" | "sameScore" | "lowerScore",
  ): AsyncIterable<Doc<"feedbackItems">> => {
    const base = (() => {
      if (sort === "recent") {
        if (status) {
          return ctx.db
            .query("feedbackItems")
            .withIndex("by_project_status_and_created_at", (q) => {
              const scoped = q.eq("projectSlug", board.slug).eq("status", status);
              if (beforeCreatedAt === undefined) return scoped;
              return beforeId !== undefined
                ? scoped.lte("createdAt", beforeCreatedAt)
                : scoped.lt("createdAt", beforeCreatedAt);
            })
            .order("desc");
        }
        return ctx.db
          .query("feedbackItems")
          .withIndex("by_project_and_created_at", (q) => {
            const scoped = q.eq("projectSlug", board.slug);
            if (beforeCreatedAt === undefined) return scoped;
            return beforeId !== undefined
              ? scoped.lte("createdAt", beforeCreatedAt)
              : scoped.lt("createdAt", beforeCreatedAt);
          })
          .order("desc");
      }

      if (sort === "top") {
        if (status) {
          return ctx.db
            .query("feedbackItems")
            .withIndex("by_project_status_and_net_score", (q) => {
              const scoped = q.eq("projectSlug", board.slug).eq("status", status);
              if (segment === "sameScore" && beforeScore !== undefined) {
                const same = scoped.eq("netScore", beforeScore);
                if (beforeCreatedAt === undefined) return same;
                return beforeId !== undefined
                  ? same.lte("createdAt", beforeCreatedAt)
                  : same.lt("createdAt", beforeCreatedAt);
              }
              if (segment === "lowerScore" && beforeScore !== undefined) {
                return scoped.lt("netScore", beforeScore);
              }
              return scoped;
            })
            .order("desc");
        }
        return ctx.db
          .query("feedbackItems")
          .withIndex("by_project_and_net_score", (q) => {
            const scoped = q.eq("projectSlug", board.slug);
            if (segment === "sameScore" && beforeScore !== undefined) {
              const same = scoped.eq("netScore", beforeScore);
              if (beforeCreatedAt === undefined) return same;
              return beforeId !== undefined
                ? same.lte("createdAt", beforeCreatedAt)
                : same.lt("createdAt", beforeCreatedAt);
            }
            if (segment === "lowerScore" && beforeScore !== undefined) {
              return scoped.lt("netScore", beforeScore);
            }
            return scoped;
          })
          .order("desc");
      }

      // sort === "trending"
      if (status) {
        return ctx.db
          .query("feedbackItems")
          .withIndex("by_project_status_and_trending_score", (q) => {
            const scoped = q.eq("projectSlug", board.slug).eq("status", status);
            if (segment === "sameScore" && beforeScore !== undefined) {
              const same = scoped.eq("trendingScore", beforeScore);
              if (beforeCreatedAt === undefined) return same;
              return beforeId !== undefined
                ? same.lte("createdAt", beforeCreatedAt)
                : same.lt("createdAt", beforeCreatedAt);
            }
            if (segment === "lowerScore" && beforeScore !== undefined) {
              return scoped.lt("trendingScore", beforeScore);
            }
            return scoped;
          })
          .order("desc");
      }
      return ctx.db
        .query("feedbackItems")
        .withIndex("by_project_and_trending_score", (q) => {
          const scoped = q.eq("projectSlug", board.slug);
          if (segment === "sameScore" && beforeScore !== undefined) {
            const same = scoped.eq("trendingScore", beforeScore);
            if (beforeCreatedAt === undefined) return same;
            return beforeId !== undefined
              ? same.lte("createdAt", beforeCreatedAt)
              : same.lt("createdAt", beforeCreatedAt);
          }
          if (segment === "lowerScore" && beforeScore !== undefined) {
            return scoped.lt("trendingScore", beforeScore);
          }
          return scoped;
        })
        .order("desc");
    })();

    return base.filter((q) => {
      const conditions = [
        q.neq(q.field("visibility"), "removed"),
        q.eq(q.field("mergedIntoFeedbackItemId"), undefined),
      ];
      if (isSearch || !isManager) {
        conditions.push(q.neq(q.field("published"), false));
        conditions.push(q.neq(q.field("visibility"), "hidden"));
      }
      if (kind) {
        if (kind === "feature") {
          conditions.push(q.or(q.eq(q.field("kind"), "feature"), q.eq(q.field("kind"), undefined)));
        } else {
          conditions.push(q.eq(q.field("kind"), kind));
        }
      }
      return conditions.length === 1 ? conditions[0]! : q.and(...conditions);
    });
  };

  const segments: readonly ("all" | "sameScore" | "lowerScore")[] =
    sort !== "recent" && beforeScore !== undefined
      ? beforeCreatedAt !== undefined
        ? ["sameScore", "lowerScore"]
        : ["lowerScore"]
      : ["all"];

  const collected: Doc<"feedbackItems">[] = [];
  let scanned = 0;
  let boundaryScore: number | undefined;
  let boundaryCreatedAt: number | undefined;
  let done = false;

  for (const segment of segments) {
    if (done) break;
    for await (const item of buildFilteredStream(segment)) {
      scanned += 1;
      const score = sort === "recent" ? 0 : itemRankScore(item, sort, board);
      if (boundaryCreatedAt !== undefined) {
        if (sort === "recent") {
          if (item.createdAt < boundaryCreatedAt) {
            done = true;
            break;
          }
        } else if (
          boundaryScore !== undefined &&
          (score < boundaryScore || (score === boundaryScore && item.createdAt < boundaryCreatedAt))
        ) {
          done = true;
          break;
        }
      }

      const itemId = convexId(item);
      const passesCursor =
        sort === "recent"
          ? isBeforeCursor(item, itemId, beforeCreatedAt, beforeId)
          : isBeforeRankedCursor(item, score, itemId, beforeScore, beforeCreatedAt, beforeId);
      if (!passesCursor) {
        if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) {
          done = true;
          break;
        }
        continue;
      }
      if (isSearch && !isFeedbackItemPublished(board, item)) {
        if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) {
          done = true;
          break;
        }
        continue;
      }
      if (categoryKey) {
        const itemCategoryKey = item.categoryKey ?? item.category.trim().toLowerCase();
        if (itemCategoryKey !== categoryKey) {
          if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) {
            done = true;
            break;
          }
          continue;
        }
      }
      if (queryTokens.length > 0 && !matchesSearchTokens(item, queryTokens)) {
        if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) {
          done = true;
          break;
        }
        continue;
      }

      collected.push(item);
      if (collected.length > limit && boundaryCreatedAt === undefined) {
        // Finish scanning the current (score, createdAt) tie group so id-desc tie-breakers stay deterministic.
        boundaryScore = score;
        boundaryCreatedAt = item.createdAt;
      }
      if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) {
        done = true;
        break;
      }
    }
  }

  collected.sort((a, b) => compareRanked(a, b, sort, board));
  return collected;
}

export const status = query({
  args: {},
  returns: v.object({
    state: v.literal("ready"),
    configured: v.boolean(),
    boards: v.array(boardValidator),
    items: v.array(feedbackItemValidator),
  }),
  handler: async (ctx) => {
    const [actor, storedBoards] = await Promise.all([
      resolveActor(ctx),
      ctx.db.query("boards").take(COMMUNITY_QUERY_LIMITS.maxBoards),
    ]);
    const configured = storedBoards.length > 0;
    if (!configured) {
      return {
        state: "ready" as const,
        configured: false,
        boards: exampleBoards.map((board) => ({
          ...board,
          ...(board.categories ? { categories: [...board.categories] } : {}),
        })),
        items: exampleFeedbackItems.map((item) => ({
          ...item,
          comments: item.comments.map((comment) => ({ ...comment })),
        })),
      };
    }

    // Guests and public discovery read published, non-archived boards and bounded published items only.
    const publishedBoards = storedBoards.filter((board) => isBoardPublished(board));
    const boardBySlug = new Map(publishedBoards.map((board) => [board.slug, board]));
    const perBoardCap = Math.max(
      1,
      Math.min(
        COMMUNITY_QUERY_LIMITS.maxPortalStatusItemsPerBoard,
        Math.ceil(
          COMMUNITY_QUERY_LIMITS.maxPortalStatusItemsTotal / Math.max(1, publishedBoards.length),
        ),
      ),
    );
    const perBoardItems = await Promise.all(
      publishedBoards.map(async (board) =>
        ctx.db
          .query("feedbackItems")
          .withIndex("by_project_and_created_at", (q) => q.eq("projectSlug", board.slug))
          .order("desc")
          .filter((q) =>
            q.and(
              q.neq(q.field("published"), false),
              q.neq(q.field("visibility"), "hidden"),
              q.neq(q.field("visibility"), "removed"),
              q.eq(q.field("mergedIntoFeedbackItemId"), undefined),
            ),
          )
          .take(perBoardCap),
      ),
    );

    const visibleItems = mergeDescendingByCreatedAt(
      perBoardItems,
      COMMUNITY_QUERY_LIMITS.maxPortalStatusItemsTotal,
    );
    const viewerVotes = await resolveViewerVotesForItems(ctx, actor, boardBySlug, visibleItems);

    return {
      state: "ready" as const,
      configured: true,
      boards: publishedBoards.map(toPortalBoard),
      items: visibleItems.map((item) =>
        toPublicFeedbackItem(
          item,
          boardBySlug.get(item.projectSlug) ?? {},
          viewerVotes.get(convexId(item)) ?? null,
        ),
      ),
    };
  },
});

export const getBoard = query({
  args: {
    slug: v.string(),
    sort: v.optional(feedbackSortValidator),
    q: v.optional(v.string()),
    status: v.optional(feedbackStatusValidator),
    kind: v.optional(feedbackKindValidator),
    category: v.optional(v.string()),
    limit: v.optional(v.number()),
    beforeScore: v.optional(v.number()),
    beforeCreatedAt: v.optional(v.number()),
    beforeId: v.optional(v.string()),
  },
  returns: v.union(
    v.null(),
    v.object({
      id: v.string(),
      board: boardValidator,
      published: v.boolean(),
      archived: v.boolean(),
      submissionsEnabled: v.boolean(),
      discussionsEnabled: v.boolean(),
      votingEnabled: v.boolean(),
      votingMode: boardVotingModeValidator,
      version: v.number(),
      items: v.array(feedbackItemValidator),
      hasMore: v.boolean(),
      nextBeforeScore: v.optional(v.number()),
      nextBeforeCreatedAt: v.optional(v.number()),
      nextBeforeId: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const sort: FeedbackSort = args.sort ?? "recent";
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_QUERY_LIMITS.maxBoardItemsLimit,
          })
        : COMMUNITY_QUERY_LIMITS.defaultBoardItemsLimit;
    const rawSearch = args.q !== undefined ? args.q.trim() : "";
    const searchQuery = args.q !== undefined ? normalizeSearchQuery(args.q) : "";
    const rawCategory =
      args.category !== undefined && args.category.trim().length > 0
        ? validateBoundedText(args.category, {
            field: "category",
            min: COMMUNITY_INPUT_LIMITS.feedbackCategoryMin,
            max: COMMUNITY_INPUT_LIMITS.feedbackCategoryMax,
            collapseSpaces: true,
          })
        : undefined;
    const categoryKey = rawCategory?.toLowerCase();

    const [actor, board] = await Promise.all([
      resolveActor(ctx),
      ctx.db
        .query("boards")
        .withIndex("by_slug", (q) => q.eq("slug", args.slug.trim().toLowerCase()))
        .unique(),
    ]);
    if (!board || !canReadBoard(actor, board)) {
      return null;
    }

    const isManager = canManageBoard(actor, convexId(board));
    const matched =
      rawSearch.length > 0 && searchQuery.length === 0
        ? []
        : await queryBoardItemsPage(ctx, {
            board,
            isManager,
            sort,
            searchQuery,
            status: args.status,
            kind: args.kind,
            categoryKey,
            limit,
            beforeScore: args.beforeScore,
            beforeCreatedAt: args.beforeCreatedAt,
            beforeId: args.beforeId,
          });
    const visible = matched.filter((item) => canReadFeedbackItem(actor, board, item));
    const hasMore = visible.length > limit;
    const page = visible.slice(0, limit);
    const last = page[page.length - 1];
    const votingMode = getBoardVotingMode(board);
    const viewerVotes = await resolveViewerVotesForItems(
      ctx,
      actor,
      new Map([[board.slug, board]]),
      page,
    );

    return {
      id: convexId(board),
      board: toPortalBoard(board),
      published: board.published !== false,
      archived: board.archived === true,
      submissionsEnabled: board.submissionsEnabled !== false,
      discussionsEnabled: board.discussionsEnabled !== false,
      votingEnabled: votingMode !== "disabled",
      votingMode,
      version: board.version ?? 1,
      items: page.map((item) =>
        toPublicFeedbackItem(item, board, viewerVotes.get(convexId(item)) ?? null),
      ),
      hasMore,
      ...(hasMore && last
        ? {
            ...(sort !== "recent" ? { nextBeforeScore: itemRankScore(last, sort, board) } : {}),
            nextBeforeCreatedAt: last.createdAt,
            nextBeforeId: convexId(last),
          }
        : {}),
    };
  },
});

export const suggestSimilar = query({
  args: {
    boardSlug: v.string(),
    query: v.string(),
    limit: v.optional(v.number()),
  },
  returns: v.array(similarFeedbackItemValidator),
  handler: async (ctx, args) => {
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_QUERY_LIMITS.maxSimilarLimit,
          })
        : COMMUNITY_QUERY_LIMITS.defaultSimilarLimit;
    const normalizedQuery = normalizeSearchQuery(args.query);
    const tokens = tokenizeSearchText(normalizedQuery).filter((token) => token.length >= 2);
    if (normalizedQuery.length < COMMUNITY_INPUT_LIMITS.feedbackTitleMin || tokens.length === 0) {
      return [];
    }

    const board = await ctx.db
      .query("boards")
      .withIndex("by_slug", (q) => q.eq("slug", args.boardSlug.trim().toLowerCase()))
      .unique();
    if (!board || !isBoardPublished(board)) {
      return [];
    }

    const [indexedCandidates, legacyCandidates] = await Promise.all([
      ctx.db
        .query("feedbackItems")
        .withSearchIndex("search_board_items", (sq) =>
          sq
            .search("searchText", tokens.join(" "))
            .eq("projectSlug", board.slug)
            .eq("visibility", "public"),
        )
        .take(COMMUNITY_QUERY_LIMITS.maxSimilarScan),
      // Retain bounded visibility for legacy unbackfilled requests until backfillRequestMetadata completes.
      ctx.db
        .query("feedbackItems")
        .withIndex("by_project_and_created_at", (q) => q.eq("projectSlug", board.slug))
        .order("desc")
        .filter((q) =>
          q.and(
            q.or(q.eq(q.field("searchText"), undefined), q.eq(q.field("visibility"), undefined)),
            q.neq(q.field("published"), false),
            q.neq(q.field("visibility"), "hidden"),
            q.neq(q.field("visibility"), "removed"),
            q.eq(q.field("mergedIntoFeedbackItemId"), undefined),
          ),
        )
        .take(COMMUNITY_QUERY_LIMITS.maxSimilarScan),
    ]);

    const seenIds = new Set<string>();
    const combined: Doc<"feedbackItems">[] = [];
    for (const item of [...indexedCandidates, ...legacyCandidates]) {
      const id = convexId(item);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      combined.push(item);
    }

    const scored = combined
      .filter((item) => isFeedbackItemPublished(board, item))
      .map((item) => ({
        item,
        score: scoreSimilarFeedback(item, tokens),
      }))
      .filter((entry) => entry.score > 0);
    scored.sort((a, b) => b.score - a.score || compareNewestFirst(a.item, b.item));

    return scored.slice(0, limit).map((entry) => toSimilarFeedbackItem(entry.item, board));
  },
});

export const getItem = query({
  args: {
    boardSlug: v.string(),
    itemSlug: v.string(),
  },
  returns: v.union(v.null(), feedbackItemValidator),
  handler: async (ctx, args) => {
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
    const itemId = resolved.canonicalItemId;
    const [viewerVotes, attachments, activeSourceIds] = await Promise.all([
      resolveViewerVotesForItems(ctx, actor, new Map([[board.slug, board]]), [item]),
      loadAttachmentsForFeedbackItem(ctx, itemId),
      getActiveMergeSourceIds(ctx, itemId),
    ]);

    let viewerVote: ViewerVote = viewerVotes.get(itemId) ?? null;
    let commentCountOverride: number | undefined;
    if (activeSourceIds.length > 0) {
      if (
        viewerVote === null &&
        actor.authenticated &&
        !actor.suspended &&
        getBoardVotingMode(board) !== "disabled" &&
        !isActorSuspendedOnBoard(actor, convexId(board))
      ) {
        const itemKind = item.kind ?? "feature";
        for (const sourceId of activeSourceIds) {
          const srcVote = await ctx.db
            .query("feedbackVotes")
            .withIndex("by_item_and_user", (q) =>
              q.eq("feedbackItemId", sourceId).eq("authUserId", actor.authUserId),
            )
            .unique();
          const eff = getEffectiveVoteDirection(srcVote, board, itemKind);
          if (eff !== null) {
            viewerVote = eff;
            break;
          }
        }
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
      commentCountOverride = item.commentCount + pendingPublicComments;
    }

    return toPublicFeedbackItem(item, board, viewerVote, attachments, {
      ...(resolved.redirected ? { redirectedFromSlug: resolved.requestedItem.slug } : {}),
      ...(activeSourceIds.length > 0 ? { mergeInProgress: true } : {}),
      ...(commentCountOverride !== undefined ? { commentCountOverride } : {}),
    });
  },
});

export const submitFeedback = mutation({
  args: {
    boardId: v.string(),
    title: v.string(),
    summary: v.string(),
    kind: feedbackKindValidator,
    category: v.string(),
    requestId: v.optional(v.string()),
    attachments: v.optional(v.array(attachmentBindingInputValidator)),
  },
  returns: feedbackItemValidator,
  handler: async (ctx, args) => {
    const now = Date.now();
    const { actor, board } = await requireBoardParticipation(ctx, args.boardId, "submission");
    const boardId = convexId(board);

    const title = validateBoundedText(args.title, {
      field: "title",
      min: COMMUNITY_INPUT_LIMITS.feedbackTitleMin,
      max: COMMUNITY_INPUT_LIMITS.feedbackTitleMax,
      collapseSpaces: true,
    });
    assertNoUnsupportedMarkup(title, "title");

    const summary = validateBoundedText(args.summary, {
      field: "summary",
      min: COMMUNITY_INPUT_LIMITS.feedbackSummaryMin,
      max: COMMUNITY_INPUT_LIMITS.feedbackSummaryMax,
      allowNewlines: true,
    });
    assertNoUnsupportedMarkup(summary, "summary");

    const category = validateFeedbackCategoryForBoard(args.category, board.categories);
    const attachmentBindings = normalizeAttachmentBindings(args.attachments, "submission");
    const requestId = args.requestId !== undefined ? validateRequestId(args.requestId) : undefined;
    const requestHash =
      requestId !== undefined
        ? await sha256Hex(
            JSON.stringify({
              boardId,
              title,
              summary,
              kind: args.kind,
              category,
              attachments: attachmentBindings,
            }),
          )
        : undefined;

    if (requestId !== undefined && requestHash !== undefined) {
      const existingReceipt = await ctx.db
        .query("submissionReceipts")
        .withIndex("by_scope_and_request_id", (q) =>
          q
            .eq("boardId", boardId)
            .eq("authorAuthUserId", actor.authUserId)
            .eq("requestId", requestId),
        )
        .unique();
      if (existingReceipt) {
        if (existingReceipt.requestHash !== requestHash) {
          throw communityError(
            "conflict",
            "This request ID was already used for a different submission.",
            { field: "requestId" },
          );
        }
        const resolvedExisting = await resolveCanonicalFeedbackItemById(
          ctx,
          existingReceipt.feedbackItemId,
        );
        const existingItem = resolvedExisting?.canonicalItem ?? null;
        if (!existingItem) {
          throw communityError(
            "conflict",
            "The original submission for this request ID is no longer available.",
            { field: "requestId" },
          );
        }
        const [existingVote, existingAttachments] = await Promise.all([
          ctx.db
            .query("feedbackVotes")
            .withIndex("by_item_and_user", (q) =>
              q.eq("feedbackItemId", convexId(existingItem)).eq("authUserId", actor.authUserId),
            )
            .unique(),
          loadAttachmentsForFeedbackItem(ctx, convexId(existingItem)),
        ]);
        return toPublicFeedbackItem(
          existingItem,
          board,
          getEffectiveVoteDirection(existingVote, board, existingItem.kind ?? "feature"),
          existingAttachments,
        );
      }
    }

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });
    const { recentBurstCount } = await enforceContentBurstLimit(ctx, {
      actor,
      board,
      targetKind: "submission",
      nowMs: now,
    });

    const participant = await ensureParticipantRecord(ctx, actor, now);
    const isManager = canManageBoard(actor, boardId);

    // Prevent a single participant from filling a board's entire capacity quota.
    if (!isManager) {
      const accountBoardItems = await ctx.db
        .query("feedbackItems")
        .withIndex("by_project_and_author", (q) =>
          q.eq("projectSlug", board.slug).eq("authorHandle", participant.handle),
        )
        .take(COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerAccountPerBoard);
      if (accountBoardItems.length >= COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerAccountPerBoard) {
        throw communityError(
          "board_capacity_reached",
          "This account has reached its submission limit on this board.",
          { scope: "account" },
        );
      }
    }

    const existing = await ctx.db
      .query("feedbackItems")
      .withIndex("by_project", (q) => q.eq("projectSlug", board.slug))
      .take(COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard);
    if (existing.length >= COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard) {
      throw communityError(
        "board_capacity_reached",
        "This board has reached its feedback item limit.",
        { scope: "board" },
      );
    }

    let slug = slugifyFeedbackTitle(title, randomSlugSuffix());
    for (let attempt = 0; attempt < SLUG_GENERATION_ATTEMPTS; attempt += 1) {
      const collision = await ctx.db
        .query("feedbackItems")
        .withIndex("by_project_and_slug", (q) => q.eq("projectSlug", board.slug).eq("slug", slug))
        .unique();
      if (!collision) break;
      slug = slugifyFeedbackTitle(title, randomSlugSuffix());
    }

    const categoryKey = category.toLowerCase();
    const searchText = buildFeedbackSearchText(title, summary, category);
    const votingMode = getBoardVotingMode(board);
    const initialPositiveVote = votingMode !== "disabled";
    const insertedId = await ctx.db.insert("feedbackItems", {
      boardId,
      projectSlug: board.slug,
      slug,
      title,
      summary,
      kind: args.kind,
      status: "under_review",
      category,
      categoryKey,
      visibility: "public",
      version: 1,
      votes: initialPositiveVote ? 1 : 0,
      upvotes: initialPositiveVote ? 1 : 0,
      downvotes: 0,
      netScore: initialPositiveVote ? 1 : 0,
      trendingUpvotes: initialPositiveVote ? 1 : 0,
      trendingDownvotes: 0,
      trendingScore: initialPositiveVote ? 1 : 0,
      commentCount: 0,
      authorAuthUserId: actor.authUserId,
      authorName: participant.displayName,
      authorHandle: participant.handle,
      published: true,
      createdAt: now,
      updatedAt: now,
      searchText,
      comments: [],
    });

    const boundAttachments = await bindStagedUploadsToParent(ctx, {
      actor,
      board,
      parentKind: "submission",
      feedbackItemId: insertedId,
      bindings: attachmentBindings,
      nowMs: now,
    });

    if (initialPositiveVote) {
      const trendingExpiresAt = now + COMMUNITY_VOTING_LIMITS.trendingWindowMs;
      const voteId = await ctx.db.insert("feedbackVotes", {
        boardId,
        feedbackItemId: insertedId,
        authUserId: actor.authUserId,
        direction: "up",
        policyEpoch: board.positivePolicyEpoch ?? 0,
        castAt: now,
        trendingExpiresAt,
        updatedAt: now,
      });
      const jobId = await ctx.scheduler.runAt(
        trendingExpiresAt,
        internal.portal.expireTrendingVote,
        { voteId, expectedCastAt: now },
      );
      await ctx.db.patch(voteId, { trendingExpiryJobId: jobId });
    }

    if (requestId !== undefined && requestHash !== undefined) {
      const expiredReceipts = await ctx.db
        .query("submissionReceipts")
        .withIndex("by_expires_at", (q) => q.lte("expiresAt", now))
        .take(RECEIPT_PRUNE_BATCH);
      for (const expired of expiredReceipts) {
        await ctx.db.delete(convexId(expired));
      }
      await ctx.db.insert("submissionReceipts", {
        boardId,
        authorAuthUserId: actor.authUserId,
        requestId,
        requestHash,
        feedbackItemId: insertedId,
        createdAt: now,
        expiresAt: now + COMMUNITY_INPUT_LIMITS.submissionReceiptTtlMs,
      });
    }

    const nextPublishedCount =
      board.publishedItemCount !== undefined
        ? board.publishedItemCount + 1
        : existing.filter((item) => isFeedbackItemPublished(board, item)).length + 1;
    await ctx.db.patch(boardId, {
      publishedItemCount: nextPublishedCount,
      updatedAt: now,
    });

    const created = await ctx.db.get(insertedId);
    if (!created) {
      throw communityError("not_found", "Feedback item could not be loaded after creation.");
    }
    await flagSuspectedSpamIfNeeded(ctx, {
      actor,
      participant,
      board,
      targetKind: "submission",
      feedbackItem: created,
      recentBurstCount,
      nowMs: now,
    });
    return toPublicFeedbackItem(
      created,
      board,
      initialPositiveVote ? "up" : null,
      boundAttachments,
    );
  },
});

export const deleteFeedbackItem = mutation({
  args: {
    boardId: v.string(),
    itemSlug: v.string(),
  },
  returns: v.object({
    boardId: v.string(),
    itemSlug: v.string(),
    deleted: v.literal(true),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const { actor, board } = await requireBoardManager(ctx, args.boardId);
    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    const itemSlug = validateBoundedText(args.itemSlug, {
      field: "itemSlug",
      min: 1,
      max: 120,
    });
    const item = await ctx.db
      .query("feedbackItems")
      .withIndex("by_project_and_slug", (q) => q.eq("projectSlug", board.slug).eq("slug", itemSlug))
      .unique();
    if (!item) {
      throw communityError("not_found", "Feedback item not found.");
    }

    const itemId = convexId(item);
    if (await hasActiveMergeForItem(ctx, itemId)) {
      throw communityError(
        "merge_in_progress",
        "Wait for the active duplicate merge to finish before deleting this request.",
      );
    }
    const mergedChildren = await ctx.db
      .query("feedbackItems")
      .withIndex("by_merged_into", (q) => q.eq("mergedIntoFeedbackItemId", itemId))
      .collect();
    for (const child of mergedChildren) {
      await ctx.db.patch(convexId(child), {
        mergedIntoFeedbackItemId: undefined,
        visibility: "removed",
        published: false,
        updatedAt: now,
      });
    }
    const wasPublished = isFeedbackItemPublished(board, item);
    const itemComments = await ctx.db
      .query("feedbackComments")
      .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", itemId))
      .take(COMMUNITY_INPUT_LIMITS.maxCommentsPerItem);
    for (const comment of itemComments) {
      await ctx.db.delete(convexId(comment));
    }
    const itemCommentReceipts = await ctx.db
      .query("commentReceipts")
      .withIndex("by_scope_and_request_id", (q) => q.eq("feedbackItemId", itemId))
      .take(COMMUNITY_INPUT_LIMITS.maxCommentsPerItem);
    for (const receipt of itemCommentReceipts) {
      await ctx.db.delete(convexId(receipt));
    }
    await deleteAttachmentsForFeedbackItem(ctx, itemId);
    await deleteModerationRecordsForFeedbackItem(ctx, itemId);
    await deleteNotificationsForFeedbackItem(ctx, itemId);
    await ctx.db.delete(itemId);

    // Clean up associated vote records in bounded batches so deleted requests leave no dangling rows or jobs.
    const itemVotes = await ctx.db
      .query("feedbackVotes")
      .withIndex("by_item_and_user", (q) => q.eq("feedbackItemId", itemId))
      .take(COMMUNITY_VOTING_LIMITS.voteCleanupBatchSize + 1);
    const votesToDelete = itemVotes.slice(0, COMMUNITY_VOTING_LIMITS.voteCleanupBatchSize);
    for (const vote of votesToDelete) {
      if (vote.trendingExpiryJobId) {
        try {
          await ctx.scheduler.cancel(vote.trendingExpiryJobId);
        } catch {
          // Scheduled job may already have run or been canceled.
        }
      }
      await ctx.db.delete(convexId(vote));
    }
    if (itemVotes.length > COMMUNITY_VOTING_LIMITS.voteCleanupBatchSize) {
      await ctx.scheduler.runAfter(0, internal.portal.cleanupDeletedItemVotes, {
        feedbackItemId: itemId,
      });
    }

    if (wasPublished) {
      let nextPublishedCount: number;
      if (board.publishedItemCount !== undefined) {
        nextPublishedCount = Math.max(0, board.publishedItemCount - 1);
      } else {
        const remainingPublished = await ctx.db
          .query("feedbackItems")
          .withIndex("by_project", (q) => q.eq("projectSlug", board.slug))
          .filter((q) =>
            q.and(
              q.neq(q.field("published"), false),
              q.neq(q.field("visibility"), "hidden"),
              q.neq(q.field("visibility"), "removed"),
              q.eq(q.field("mergedIntoFeedbackItemId"), undefined),
            ),
          )
          .take(COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard);
        nextPublishedCount = remainingPublished.length;
      }
      await ctx.db.patch(convexId(board), {
        publishedItemCount: nextPublishedCount,
        updatedAt: now,
      });
    }

    await recordAuditLog(ctx, {
      action: "feedback.delete",
      actor,
      boardId: convexId(board),
      boardSlug: board.slug,
      boardName: board.name,
      summary: `Removed feedback item ${item.slug} from ${board.name}`,
      metadata: { itemSlug: item.slug },
      nowMs: now,
    });

    return {
      boardId: convexId(board),
      itemSlug: item.slug,
      deleted: true as const,
    };
  },
});

// Single transactional mutation for casting, switching, and removing a vote on a canonical request.
// Keyed by (feedbackItemId, authUserId); identical retries are no-ops and never consume rate limits.
export const setVote = mutation({
  args: {
    boardId: v.string(),
    itemId: v.string(),
    direction: viewerVoteValidator,
  },
  returns: v.object({
    boardId: v.string(),
    itemId: v.string(),
    changed: v.boolean(),
    viewerVote: viewerVoteValidator,
    upvotes: v.number(),
    downvotes: v.number(),
    affectedCount: v.number(),
    netScore: v.number(),
    trendingScore: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const { actor, board } = await requireBoardParticipation(ctx, args.boardId, "vote");
    const boardId = convexId(board);
    const votingMode = getBoardVotingMode(board);

    const resolved = await resolveCanonicalFeedbackItemForBoard(ctx, board, args.itemId);
    if (!resolved || !isFeedbackItemPublished(board, resolved.canonicalItem)) {
      throw communityError("not_found", "Feedback item not found on this board.");
    }
    const item = resolved.canonicalItem;
    const normalizedItemId = resolved.canonicalItemId;

    const itemKind: FeedbackKind = item.kind ?? "feature";
    if (args.direction === "down") {
      if (itemKind === "bug") {
        throw communityError("invalid_input", "Bug reports only support affected counts.", {
          field: "direction",
        });
      }
      if (votingMode !== "up_down") {
        throw communityError("invalid_input", "Downvoting is disabled on this board.", {
          field: "direction",
        });
      }
    }

    const [existingVote, activeSourceIds] = await Promise.all([
      ctx.db
        .query("feedbackVotes")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", normalizedItemId).eq("authUserId", actor.authUserId),
        )
        .unique(),
      getActiveMergeSourceIds(ctx, normalizedItemId),
    ]);
    const previousDirection = getEffectiveVoteDirection(existingVote, board, itemKind);

    // During a multi-batch merge, a voter whose vote is still on an active source item (including
    // an overlapping vote alongside an existing destination vote) may switch or remove their vote
    // before the vote batch reaches them. Consume all pending source votes atomically so concurrent
    // unvotes/switches never disappear, resurrect, or double count.
    const pendingSourceVotes: Array<{
      readonly sourceItem: Doc<"feedbackItems">;
      readonly vote: Doc<"feedbackVotes">;
      readonly direction: ViewerVote;
    }> = [];
    if (activeSourceIds.length > 0) {
      for (const sourceId of activeSourceIds) {
        const candidate = await ctx.db
          .query("feedbackVotes")
          .withIndex("by_item_and_user", (q) =>
            q.eq("feedbackItemId", sourceId).eq("authUserId", actor.authUserId),
          )
          .unique();
        if (candidate) {
          const sourceDoc = await ctx.db.get(sourceId);
          if (sourceDoc) {
            pendingSourceVotes.push({
              sourceItem: sourceDoc,
              vote: candidate,
              direction: getEffectiveVoteDirection(candidate, board, itemKind),
            });
          }
        }
      }
    }

    if (
      previousDirection === args.direction &&
      (previousDirection !== null || pendingSourceVotes.length === 0)
    ) {
      const counts = computeEffectiveVoteCounts(item, board);
      return {
        boardId,
        itemId: normalizedItemId,
        changed: false,
        viewerVote: previousDirection,
        upvotes: counts.upvotes,
        downvotes: counts.downvotes,
        affectedCount: counts.affectedCount,
        netScore: counts.netScore,
        trendingScore: counts.trendingScore,
      };
    }

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });
    await ensureParticipantRecord(ctx, actor, now);

    for (const pendingSourceVote of pendingSourceVotes) {
      if (pendingSourceVote.vote.trendingExpiryJobId) {
        try {
          await ctx.scheduler.cancel(pendingSourceVote.vote.trendingExpiryJobId);
        } catch {
          // Ignore already completed or canceled jobs.
        }
      }
      await ctx.db.delete(convexId(pendingSourceVote.vote));
      if (pendingSourceVote.direction !== null) {
        const srcUp = Math.max(
          0,
          getRawItemUpvotes(pendingSourceVote.sourceItem) -
            (pendingSourceVote.direction === "up" ? 1 : 0),
        );
        const srcDown = Math.max(
          0,
          getRawItemDownvotes(pendingSourceVote.sourceItem) -
            (pendingSourceVote.direction === "down" ? 1 : 0),
        );
        const wasSrcTrending = pendingSourceVote.vote.trendingExpiresAt !== undefined;
        const srcTUp = Math.max(
          0,
          (pendingSourceVote.sourceItem.trendingUpvotes ?? 0) -
            (wasSrcTrending && pendingSourceVote.direction === "up" ? 1 : 0),
        );
        const srcTDown = Math.max(
          0,
          (pendingSourceVote.sourceItem.trendingDownvotes ?? 0) -
            (wasSrcTrending && pendingSourceVote.direction === "down" ? 1 : 0),
        );
        const srcNet = computeNetScoreForPolicy(srcUp, srcDown, votingMode, itemKind);
        const srcTNet = computeNetScoreForPolicy(srcTUp, srcTDown, votingMode, itemKind);
        await ctx.db.patch(convexId(pendingSourceVote.sourceItem), {
          votes: srcNet,
          upvotes: srcUp,
          downvotes: srcDown,
          netScore: srcNet,
          trendingUpvotes: srcTUp,
          trendingDownvotes: srcTDown,
          trendingScore: srcTNet,
        });
      }
    }

    let upvotes = getRawItemUpvotes(item);
    let downvotes = votingMode === "up_down" && itemKind !== "bug" ? getRawItemDownvotes(item) : 0;
    let trendingUpvotes = Math.max(0, item.trendingUpvotes ?? 0);
    let trendingDownvotes =
      votingMode === "up_down" && itemKind !== "bug" ? Math.max(0, item.trendingDownvotes ?? 0) : 0;

    const wasCountedInTrending =
      previousDirection !== null &&
      existingVote !== null &&
      existingVote.trendingExpiresAt !== undefined;

    if (existingVote?.trendingExpiryJobId) {
      try {
        await ctx.scheduler.cancel(existingVote.trendingExpiryJobId);
      } catch {
        // Ignore if the previous expiry job already ran or was canceled.
      }
    }

    if (previousDirection === "up") {
      upvotes = Math.max(0, upvotes - 1);
      if (wasCountedInTrending) {
        trendingUpvotes = Math.max(0, trendingUpvotes - 1);
      }
    } else if (previousDirection === "down") {
      downvotes = Math.max(0, downvotes - 1);
      if (wasCountedInTrending) {
        trendingDownvotes = Math.max(0, trendingDownvotes - 1);
      }
    }

    if (args.direction !== null) {
      const trendingExpiresAt = now + COMMUNITY_VOTING_LIMITS.trendingWindowMs;
      const policyEpoch =
        args.direction === "down"
          ? (board.downvotePolicyEpoch ?? 0)
          : (board.positivePolicyEpoch ?? 0);
      if (args.direction === "up") {
        upvotes += 1;
        trendingUpvotes += 1;
      } else {
        downvotes += 1;
        trendingDownvotes += 1;
      }

      let voteId: Id<"feedbackVotes">;
      if (existingVote) {
        voteId = convexId(existingVote);
        await ctx.db.patch(voteId, {
          direction: args.direction,
          policyEpoch,
          castAt: now,
          trendingExpiresAt,
          trendingExpiryJobId: undefined,
          updatedAt: now,
        });
      } else {
        voteId = await ctx.db.insert("feedbackVotes", {
          boardId,
          feedbackItemId: normalizedItemId,
          authUserId: actor.authUserId,
          direction: args.direction,
          policyEpoch,
          castAt: now,
          trendingExpiresAt,
          updatedAt: now,
        });
      }
      const jobId = await ctx.scheduler.runAt(
        trendingExpiresAt,
        internal.portal.expireTrendingVote,
        { voteId, expectedCastAt: now },
      );
      await ctx.db.patch(voteId, { trendingExpiryJobId: jobId });
    } else if (existingVote) {
      await ctx.db.delete(convexId(existingVote));
    }

    const netScore = computeNetScoreForPolicy(upvotes, downvotes, votingMode, itemKind);
    const trendingScore = computeNetScoreForPolicy(
      trendingUpvotes,
      trendingDownvotes,
      votingMode,
      itemKind,
    );

    await ctx.db.patch(normalizedItemId, {
      votes: netScore,
      upvotes,
      downvotes,
      netScore,
      trendingUpvotes,
      trendingDownvotes,
      trendingScore,
    });

    return {
      boardId,
      itemId: normalizedItemId,
      changed: true,
      viewerVote: args.direction,
      upvotes,
      downvotes,
      affectedCount: itemKind === "bug" ? upvotes : 0,
      netScore,
      trendingScore,
    };
  },
});

async function expireSingleTrendingVote(
  ctx: MutationCtx,
  vote: Doc<"feedbackVotes">,
  now: number,
): Promise<boolean> {
  if (vote.trendingExpiresAt === undefined || vote.trendingExpiresAt > now) {
    return false;
  }
  await ctx.db.patch(convexId(vote), {
    trendingExpiresAt: undefined,
    trendingExpiryJobId: undefined,
  });

  const [item, board] = await Promise.all([
    ctx.db.get(vote.feedbackItemId),
    ctx.db.get(vote.boardId),
  ]);
  if (!item || !board) {
    return true;
  }

  const itemKind: FeedbackKind = item.kind ?? "feature";
  const effective = getEffectiveVoteDirection(vote, board, itemKind);
  if (effective !== vote.direction) {
    return true;
  }

  const votingMode = getBoardVotingMode(board);
  const nextTrendingUp =
    vote.direction === "up"
      ? Math.max(0, (item.trendingUpvotes ?? 0) - 1)
      : Math.max(0, item.trendingUpvotes ?? 0);
  const nextTrendingDown =
    vote.direction === "down"
      ? Math.max(0, (item.trendingDownvotes ?? 0) - 1)
      : Math.max(0, item.trendingDownvotes ?? 0);
  const nextTrendingScore = computeNetScoreForPolicy(
    nextTrendingUp,
    nextTrendingDown,
    votingMode,
    itemKind,
  );
  await ctx.db.patch(convexId(item), {
    trendingUpvotes: nextTrendingUp,
    trendingDownvotes: nextTrendingDown,
    trendingScore: nextTrendingScore,
  });
  return true;
}

export const expireTrendingVote = internalMutation({
  args: {
    voteId: v.id("feedbackVotes"),
    expectedCastAt: v.number(),
  },
  returns: v.object({
    expired: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const vote = await ctx.db.get(args.voteId);
    if (!vote || vote.castAt !== args.expectedCastAt) {
      return { expired: false };
    }
    const expired = await expireSingleTrendingVote(ctx, vote, now);
    return { expired };
  },
});

// Bounded safety-net sweep invoked by crons.ts (and operator maintenance) to expire any due trending votes.
export const expireDueTrendingVotes = internalMutation({
  args: {
    limit: v.optional(v.number()),
  },
  returns: v.object({
    expired: v.number(),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, { field: "limit", min: 1, max: 200 })
        : COMMUNITY_VOTING_LIMITS.trendingExpiryBatchSize;
    const due = await ctx.db
      .query("feedbackVotes")
      .withIndex("by_trending_expires_at", (q) =>
        q.gt("trendingExpiresAt", 0).lte("trendingExpiresAt", now),
      )
      .take(limit + 1);
    const batch = due.slice(0, limit);
    let expired = 0;
    for (const vote of batch) {
      if (await expireSingleTrendingVote(ctx, vote, now)) {
        expired += 1;
      }
    }
    const hasMore = due.length > limit;
    if (hasMore) {
      await ctx.scheduler.runAfter(0, internal.portal.expireDueTrendingVotes, { limit });
    }
    return { expired, hasMore };
  },
});

export const cleanupDeletedItemVotes = internalMutation({
  args: {
    feedbackItemId: v.id("feedbackItems"),
  },
  returns: v.object({
    deleted: v.number(),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const batchSize = COMMUNITY_VOTING_LIMITS.voteCleanupBatchSize;
    const votes = await ctx.db
      .query("feedbackVotes")
      .withIndex("by_item_and_user", (q) => q.eq("feedbackItemId", args.feedbackItemId))
      .take(batchSize + 1);
    const toDelete = votes.slice(0, batchSize);
    for (const vote of toDelete) {
      if (vote.trendingExpiryJobId) {
        try {
          await ctx.scheduler.cancel(vote.trendingExpiryJobId);
        } catch {
          // Ignore already completed or canceled jobs.
        }
      }
      await ctx.db.delete(convexId(vote));
    }
    const hasMore = votes.length > batchSize;
    if (hasMore) {
      await ctx.scheduler.runAfter(0, internal.portal.cleanupDeletedItemVotes, {
        feedbackItemId: args.feedbackItemId,
      });
    }
    return { deleted: toDelete.length, hasMore };
  },
});

// Idempotent operator backfill for deployments upgrading from pre-KAN-140 feedbackItems
// that lacked kind, visibility, categoryKey, version, updatedAt, searchText, or vote aggregates.
export const backfillRequestMetadata = internalMutation({
  args: {
    limit: v.optional(v.number()),
  },
  returns: v.object({
    patched: v.number(),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, { field: "limit", min: 1, max: 200 })
        : 100;
    const candidates = await ctx.db
      .query("feedbackItems")
      .filter((q) =>
        q.or(
          q.eq(q.field("kind"), undefined),
          q.eq(q.field("visibility"), undefined),
          q.eq(q.field("categoryKey"), undefined),
          q.eq(q.field("version"), undefined),
          q.eq(q.field("updatedAt"), undefined),
          q.eq(q.field("searchText"), undefined),
          q.eq(q.field("upvotes"), undefined),
          q.eq(q.field("downvotes"), undefined),
          q.eq(q.field("netScore"), undefined),
          q.eq(q.field("trendingUpvotes"), undefined),
          q.eq(q.field("trendingDownvotes"), undefined),
          q.eq(q.field("trendingScore"), undefined),
        ),
      )
      .take(limit + 1);
    const batch = candidates.slice(0, limit);
    for (const item of batch) {
      const board = await ctx.db
        .query("boards")
        .withIndex("by_slug", (q) => q.eq("slug", item.projectSlug))
        .unique();
      const counts = computeEffectiveVoteCounts(item, board ?? {});
      await ctx.db.patch(convexId(item), {
        kind: item.kind ?? "feature",
        visibility: getFeedbackItemVisibility(item),
        categoryKey: item.categoryKey ?? item.category.trim().toLowerCase(),
        version: item.version ?? 1,
        updatedAt: item.updatedAt ?? item.createdAt,
        searchText:
          item.searchText ?? buildFeedbackSearchText(item.title, item.summary, item.category),
        votes: counts.netScore,
        upvotes: counts.upvotes,
        downvotes: counts.downvotes,
        netScore: counts.netScore,
        trendingUpvotes: counts.trendingUpvotes,
        trendingDownvotes: counts.trendingDownvotes,
        trendingScore: counts.trendingScore,
      });
    }
    return {
      patched: batch.length,
      hasMore: candidates.length > limit,
    };
  },
});
