import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import {
  enforceWriteRateLimit,
  ensureParticipantRecord,
  recordAuditLog,
  requireBoardManager,
  requireBoardParticipation,
  resolveActor,
} from "./authz";
import {
  boardValidator,
  exampleBoards,
  exampleFeedbackItems,
  feedbackItemValidator,
} from "./exampleContent";
import { convexId } from "./participantsHelpers";
import {
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_QUERY_LIMITS,
  canManageBoard,
  canReadBoard,
  canReadFeedbackItem,
  communityError,
  isBoardPublished,
  mergeDescendingByCreatedAt,
  slugifyFeedbackTitle,
  validateBoundedText,
  validateRateLimitNumber,
} from "./policy";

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

function toFeedbackItem(item: Doc<"feedbackItems">) {
  return {
    projectSlug: item.projectSlug,
    slug: item.slug,
    title: item.title,
    summary: item.summary,
    status: item.status,
    category: item.category,
    votes: item.votes,
    commentCount: item.commentCount,
    authorName: item.authorName,
    createdAt: item.createdAt,
    ...(item.releaseTag !== undefined ? { releaseTag: item.releaseTag } : {}),
    comments: item.comments.map((comment) => ({ ...comment })),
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
        boards: exampleBoards.map((board) => ({ ...board })),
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
          .filter((q) => q.neq(q.field("published"), false))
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
      items: visibleItems.map(toFeedbackItem),
    };
  },
});

export const getBoard = query({
  args: {
    slug: v.string(),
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

    const beforeCreatedAt = args.beforeCreatedAt;
    const beforeId = args.beforeId;
    const isManager = canManageBoard(actor, convexId(board));

    // Apply published visibility BEFORE bounding the result set so unpublished records never stall guest pagination.
    const indexed = ctx.db
      .query("feedbackItems")
      .withIndex("by_project_and_created_at", (q) => {
        const scoped = q.eq("projectSlug", board.slug);
        if (beforeCreatedAt === undefined) return scoped;
        return beforeId !== undefined
          ? scoped.lte("createdAt", beforeCreatedAt)
          : scoped.lt("createdAt", beforeCreatedAt);
      })
      .order("desc");

    const rawBatch = isManager
      ? await indexed.take(limit + 32)
      : await indexed.filter((q) => q.neq(q.field("published"), false)).take(limit + 32);

    const ordered = mergeDescendingByCreatedAt([rawBatch], rawBatch.length);
    const filtered = ordered.filter(
      (item) =>
        isBeforeCursor(item, convexId(item), beforeCreatedAt, beforeId) &&
        canReadFeedbackItem(actor, board, item),
    );
    const hasMore = filtered.length > limit;
    const page = filtered.slice(0, limit);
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
      items: page.map(toFeedbackItem),
      hasMore,
      ...(hasMore && last
        ? { nextBeforeCreatedAt: last.createdAt, nextBeforeId: convexId(last) }
        : {}),
    };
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
    return toFeedbackItem(item);
  },
});

export const submitFeedback = mutation({
  args: {
    boardId: v.string(),
    title: v.string(),
    summary: v.string(),
    category: v.string(),
  },
  returns: feedbackItemValidator,
  handler: async (ctx, args) => {
    const now = Date.now();
    const { actor, board } = await requireBoardParticipation(ctx, args.boardId, "submission");
    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });

    const participant = await ensureParticipantRecord(ctx, actor, now);
    const isManager = canManageBoard(actor, convexId(board));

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

    const title = validateBoundedText(args.title, {
      field: "title",
      min: COMMUNITY_INPUT_LIMITS.feedbackTitleMin,
      max: COMMUNITY_INPUT_LIMITS.feedbackTitleMax,
      collapseSpaces: true,
    });
    const summary = validateBoundedText(args.summary, {
      field: "summary",
      min: COMMUNITY_INPUT_LIMITS.feedbackSummaryMin,
      max: COMMUNITY_INPUT_LIMITS.feedbackSummaryMax,
      allowNewlines: true,
    });
    const category = validateBoundedText(args.category, {
      field: "category",
      min: COMMUNITY_INPUT_LIMITS.feedbackCategoryMin,
      max: COMMUNITY_INPUT_LIMITS.feedbackCategoryMax,
      collapseSpaces: true,
    });

    const slug = slugifyFeedbackTitle(title, randomSlugSuffix());

    await ctx.db.insert("feedbackItems", {
      boardId: convexId(board),
      projectSlug: board.slug,
      slug,
      title,
      summary,
      status: "under_review",
      category,
      votes: 1,
      commentCount: 0,
      authorName: participant.displayName,
      authorHandle: participant.handle,
      published: true,
      createdAt: now,
      comments: [],
    });

    const nextPublishedCount =
      board.publishedItemCount !== undefined
        ? board.publishedItemCount + 1
        : existing.filter((item) => item.published !== false).length + 1;
    await ctx.db.patch(convexId(board), {
      publishedItemCount: nextPublishedCount,
      updatedAt: now,
    });

    return {
      projectSlug: board.slug,
      slug,
      title,
      summary,
      status: "under_review" as const,
      category,
      votes: 1,
      commentCount: 0,
      authorName: participant.displayName,
      createdAt: now,
      comments: [],
    };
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

    await ctx.db.delete(convexId(item));

    if (item.published !== false) {
      let nextPublishedCount: number;
      if (board.publishedItemCount !== undefined) {
        nextPublishedCount = Math.max(0, board.publishedItemCount - 1);
      } else {
        const remainingPublished = await ctx.db
          .query("feedbackItems")
          .withIndex("by_project", (q) => q.eq("projectSlug", board.slug))
          .filter((q) => q.neq(q.field("published"), false))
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
