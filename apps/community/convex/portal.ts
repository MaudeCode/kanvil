import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import {
  enforceWriteRateLimit,
  ensureParticipantRecord,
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
  canReadBoard,
  canReadFeedbackItem,
  isBoardPublished,
  isFeedbackItemPublished,
  slugifyFeedbackTitle,
  validateBoundedText,
} from "./policy";

function toPortalBoard(board: Doc<"boards">) {
  return {
    slug: board.slug,
    name: board.name,
    summary: board.summary,
    ...(board.brandMarkUrl !== undefined ? { brandMarkUrl: board.brandMarkUrl } : {}),
    ...(board.accentColor !== undefined ? { accentColor: board.accentColor } : {}),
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

export const status = query({
  args: {},
  returns: v.object({
    state: v.literal("ready"),
    configured: v.boolean(),
    boards: v.array(boardValidator),
    items: v.array(feedbackItemValidator),
  }),
  handler: async (ctx) => {
    const [storedBoards, storedItems] = await Promise.all([
      ctx.db.query("boards").collect(),
      ctx.db.query("feedbackItems").collect(),
    ]);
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

    // Guests and public discovery read published, non-archived boards and published items only.
    const publishedBoards = storedBoards.filter((board) => isBoardPublished(board));
    const boardBySlug = new Map(publishedBoards.map((board) => [board.slug, board]));
    const visibleItems = storedItems.filter((item) => {
      const board = boardBySlug.get(item.projectSlug);
      return board ? isFeedbackItemPublished(board, item) : false;
    });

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
      items: v.array(feedbackItemValidator),
    }),
  ),
  handler: async (ctx, args) => {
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
    const storedItems = await ctx.db
      .query("feedbackItems")
      .withIndex("by_project", (q) => q.eq("projectSlug", board.slug))
      .collect();
    const visibleItems = storedItems.filter((item) => canReadFeedbackItem(actor, board, item));
    return {
      id: convexId(board),
      board: toPortalBoard(board),
      published: board.published !== false,
      archived: board.archived === true,
      submissionsEnabled: board.submissionsEnabled !== false,
      discussionsEnabled: board.discussionsEnabled !== false,
      votingEnabled: board.votingEnabled !== false,
      items: visibleItems.map(toFeedbackItem),
    };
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

    const participant = await ensureParticipantRecord(ctx, actor, now);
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
