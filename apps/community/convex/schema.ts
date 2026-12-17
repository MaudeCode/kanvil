import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { feedbackCommentValidator, feedbackStatusValidator } from "./exampleContent";

export default defineSchema({
  boards: defineTable({
    slug: v.string(),
    name: v.string(),
    summary: v.string(),
    brandMarkUrl: v.optional(v.string()),
    accentColor: v.optional(v.string()),
  }).index("by_slug", ["slug"]),
  feedbackItems: defineTable({
    projectSlug: v.string(),
    slug: v.string(),
    title: v.string(),
    summary: v.string(),
    status: feedbackStatusValidator,
    category: v.string(),
    votes: v.number(),
    commentCount: v.number(),
    authorName: v.string(),
    createdAt: v.number(),
    releaseTag: v.optional(v.string()),
    comments: v.array(feedbackCommentValidator),
  })
    .index("by_project", ["projectSlug"])
    .index("by_project_and_slug", ["projectSlug", "slug"]),
});
