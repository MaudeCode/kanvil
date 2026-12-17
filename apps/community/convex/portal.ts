import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { internalMutation, mutation, query } from "./_generated/server";
import {
  enforceWriteRateLimit,
  ensureParticipantRecord,
  recordAuditLog,
  requireBoardManager,
  requireBoardParticipation,
  resolveActor,
  sha256Hex,
} from "./authz";
import {
  boardValidator,
  exampleBoards,
  exampleFeedbackItems,
  feedbackItemValidator,
  feedbackKindValidator,
  feedbackStatusValidator,
  similarFeedbackItemValidator,
  type FeedbackKind,
  type FeedbackStatus,
} from "./exampleContent";
import { convexId } from "./participantsHelpers";
import {
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_QUERY_LIMITS,
  assertNoUnsupportedMarkup,
  buildFeedbackSearchText,
  canManageBoard,
  canReadBoard,
  canReadFeedbackItem,
  communityError,
  getFeedbackItemVisibility,
  isBoardPublished,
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
    ...(board.publishedItemCount !== undefined
      ? { publishedItemCount: board.publishedItemCount }
      : {}),
  };
}

// Single public projection for Community requests. Never exposes private author IDs, handles, or internal fields.
function toPublicFeedbackItem(item: Doc<"feedbackItems">) {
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
    version: item.version ?? 1,
    votes: item.votes,
    commentCount: item.commentCount,
    authorName: item.authorName,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt ?? item.createdAt,
    ...(item.releaseTag !== undefined ? { releaseTag: item.releaseTag } : {}),
    comments: item.comments.map((comment) => ({ ...comment })),
  };
}

function toSimilarFeedbackItem(item: Doc<"feedbackItems">) {
  const projected = toPublicFeedbackItem(item);
  return {
    id: projected.id,
    projectSlug: projected.projectSlug,
    slug: projected.slug,
    title: projected.title,
    kind: projected.kind,
    status: projected.status,
    category: projected.category,
    votes: projected.votes,
    commentCount: projected.commentCount,
    authorName: projected.authorName,
    createdAt: projected.createdAt,
    updatedAt: projected.updatedAt,
  };
}

function randomSlugSuffix(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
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

function compareNewestFirst(a: Doc<"feedbackItems">, b: Doc<"feedbackItems">): number {
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  const aId = convexId(a);
  const bId = convexId(b);
  if (aId === bId) return 0;
  return aId > bId ? -1 : 1;
}

async function queryBoardItemsPage(
  ctx: QueryCtx,
  options: {
    readonly board: Doc<"boards">;
    readonly isManager: boolean;
    readonly searchQuery: string;
    readonly status?: FeedbackStatus | undefined;
    readonly kind?: FeedbackKind | undefined;
    readonly categoryKey?: string | undefined;
    readonly limit: number;
    readonly beforeCreatedAt?: number | undefined;
    readonly beforeId?: string | undefined;
  },
): Promise<Doc<"feedbackItems">[]> {
  const {
    board,
    isManager,
    searchQuery,
    status,
    kind,
    categoryKey,
    limit,
    beforeCreatedAt,
    beforeId,
  } = options;

  const isSearch = searchQuery.length > 0;
  if (isSearch && !isBoardPublished(board)) {
    return [];
  }
  const queryTokens = isSearch ? tokenizeSearchText(searchQuery) : [];

  // Always stream from the board's createdAt-desc index starting at the cursor so:
  // 1) pagination advances cleanly past 200+ matches in exact (createdAt desc, id desc) order,
  // 2) pre-existing unbackfilled requests without searchText/visibility/categoryKey remain reachable.
  const baseQuery = status
    ? ctx.db
        .query("feedbackItems")
        .withIndex("by_project_status_and_created_at", (q) => {
          const scoped = q.eq("projectSlug", board.slug).eq("status", status);
          if (beforeCreatedAt === undefined) return scoped;
          return beforeId !== undefined
            ? scoped.lte("createdAt", beforeCreatedAt)
            : scoped.lt("createdAt", beforeCreatedAt);
        })
        .order("desc")
    : ctx.db
        .query("feedbackItems")
        .withIndex("by_project_and_created_at", (q) => {
          const scoped = q.eq("projectSlug", board.slug);
          if (beforeCreatedAt === undefined) return scoped;
          return beforeId !== undefined
            ? scoped.lte("createdAt", beforeCreatedAt)
            : scoped.lt("createdAt", beforeCreatedAt);
        })
        .order("desc");

  const filteredQuery = baseQuery.filter((q) => {
    const conditions = [q.neq(q.field("visibility"), "removed")];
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

  const collected: Doc<"feedbackItems">[] = [];
  let scanned = 0;
  let boundaryCreatedAt: number | undefined;

  for await (const item of filteredQuery) {
    scanned += 1;
    if (boundaryCreatedAt !== undefined && item.createdAt < boundaryCreatedAt) {
      break;
    }
    if (!isBeforeCursor(item, convexId(item), beforeCreatedAt, beforeId)) {
      if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) break;
      continue;
    }
    if (isSearch && !isFeedbackItemPublished(board, item)) {
      if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) break;
      continue;
    }
    if (categoryKey) {
      const itemCategoryKey = item.categoryKey ?? item.category.trim().toLowerCase();
      if (itemCategoryKey !== categoryKey) {
        if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) break;
        continue;
      }
    }
    if (queryTokens.length > 0 && !matchesSearchTokens(item, queryTokens)) {
      if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) break;
      continue;
    }
    collected.push(item);
    if (collected.length > limit && boundaryCreatedAt === undefined) {
      // Finish scanning the current millisecond group so equal-timestamp tie-breakers stay deterministic.
      boundaryCreatedAt = item.createdAt;
    }
    if (scanned >= COMMUNITY_QUERY_LIMITS.maxBoardScan) {
      break;
    }
  }

  collected.sort(compareNewestFirst);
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
    const storedBoards = await ctx.db.query("boards").take(COMMUNITY_QUERY_LIMITS.maxBoards);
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
            ),
          )
          .take(perBoardCap),
      ),
    );

    const visibleItems = mergeDescendingByCreatedAt(
      perBoardItems,
      COMMUNITY_QUERY_LIMITS.maxPortalStatusItemsTotal,
    );

    return {
      state: "ready" as const,
      configured: true,
      boards: publishedBoards.map(toPortalBoard),
      items: visibleItems.map(toPublicFeedbackItem),
    };
  },
});

export const getBoard = query({
  args: {
    slug: v.string(),
    q: v.optional(v.string()),
    status: v.optional(feedbackStatusValidator),
    kind: v.optional(feedbackKindValidator),
    category: v.optional(v.string()),
    limit: v.optional(v.number()),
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
      version: v.number(),
      items: v.array(feedbackItemValidator),
      hasMore: v.boolean(),
      nextBeforeCreatedAt: v.optional(v.number()),
      nextBeforeId: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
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
            searchQuery,
            status: args.status,
            kind: args.kind,
            categoryKey,
            limit,
            beforeCreatedAt: args.beforeCreatedAt,
            beforeId: args.beforeId,
          });
    const visible = matched.filter((item) => canReadFeedbackItem(actor, board, item));
    const hasMore = visible.length > limit;
    const page = visible.slice(0, limit);
    const last = page[page.length - 1];

    return {
      id: convexId(board),
      board: toPortalBoard(board),
      published: board.published !== false,
      archived: board.archived === true,
      submissionsEnabled: board.submissionsEnabled !== false,
      discussionsEnabled: board.discussionsEnabled !== false,
      votingEnabled: board.votingEnabled !== false,
      version: board.version ?? 1,
      items: page.map(toPublicFeedbackItem),
      hasMore,
      ...(hasMore && last
        ? { nextBeforeCreatedAt: last.createdAt, nextBeforeId: convexId(last) }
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

    return scored.slice(0, limit).map((entry) => toSimilarFeedbackItem(entry.item));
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
    const item = await ctx.db
      .query("feedbackItems")
      .withIndex("by_project_and_slug", (q) =>
        q.eq("projectSlug", board.slug).eq("slug", normalizedItemSlug),
      )
      .unique();
    if (!item || !canReadFeedbackItem(actor, board, item)) {
      return null;
    }
    return toPublicFeedbackItem(item);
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
        const existingItem = await ctx.db.get(existingReceipt.feedbackItemId);
        if (!existingItem) {
          throw communityError(
            "conflict",
            "The original submission for this request ID is no longer available.",
            { field: "requestId" },
          );
        }
        return toPublicFeedbackItem(existingItem);
      }
    }

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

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
      votes: 1,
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
    return toPublicFeedbackItem(created);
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

    const wasPublished = getFeedbackItemVisibility(item) === "public";
    await ctx.db.delete(convexId(item));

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

// Idempotent operator backfill for deployments upgrading from pre-KAN-139 feedbackItems
// that lacked kind, visibility, categoryKey, version, updatedAt, or searchText.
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
        ),
      )
      .take(limit + 1);
    const batch = candidates.slice(0, limit);
    for (const item of batch) {
      await ctx.db.patch(convexId(item), {
        kind: item.kind ?? "feature",
        visibility: getFeedbackItemVisibility(item),
        categoryKey: item.categoryKey ?? item.category.trim().toLowerCase(),
        version: item.version ?? 1,
        updatedAt: item.updatedAt ?? item.createdAt,
        searchText:
          item.searchText ?? buildFeedbackSearchText(item.title, item.summary, item.category),
      });
    }
    return {
      patched: batch.length,
      hasMore: candidates.length > limit,
    };
  },
});
