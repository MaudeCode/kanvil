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
  // Public participant profiles stay separated from Better Auth's private email, provider IDs, and sessions.
  participants: defineTable({
    authUserId: v.string(),
    handle: v.string(),
    displayName: v.string(),
    avatarUrl: v.optional(v.string()),
    emailCodeEnabled: v.boolean(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_auth_user_id", ["authUserId"])
    .index("by_handle", ["handle"]),
  // Sliding-window rate-limit buckets keyed by SHA-256 hashes (never raw emails or tokens).
  authRateLimits: defineTable({
    bucketKey: v.string(),
    timestamps: v.array(v.number()),
    updatedAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_bucket_key", ["bucketKey"])
    .index("by_expires_at", ["expiresAt"]),
});
