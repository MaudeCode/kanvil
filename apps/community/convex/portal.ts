import { v } from "convex/values";
import { query } from "./_generated/server";
import {
  boardValidator,
  exampleBoards,
  exampleFeedbackItems,
  feedbackItemValidator,
} from "./exampleContent";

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
    const boards =
      storedBoards.length > 0
        ? storedBoards.map(({ _id: _ignoredId, _creationTime: _ignoredTime, ...board }) => board)
        : exampleBoards.map((board) => ({ ...board }));
    const items =
      storedItems.length > 0
        ? storedItems.map(({ _id: _ignoredId, _creationTime: _ignoredTime, ...item }) => item)
        : exampleFeedbackItems.map((item) => ({
            ...item,
            comments: item.comments.map((comment) => ({ ...comment })),
          }));
    return {
      state: "ready" as const,
      configured: storedBoards.length > 0,
      boards,
      items,
    };
  },
});
