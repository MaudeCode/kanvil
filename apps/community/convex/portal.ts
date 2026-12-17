import { v } from "convex/values";
import { query } from "./_generated/server";

export const status = query({
  args: {},
  returns: v.object({
    state: v.literal("ready"),
    installationName: v.union(v.string(), v.null()),
    configured: v.boolean(),
  }),
  handler: async (ctx) => {
    const record = await ctx.db.query("portal").first();
    return {
      state: "ready" as const,
      installationName: record?.name ?? null,
      configured: record !== null,
    };
  },
});
