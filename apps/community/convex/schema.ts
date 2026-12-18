import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  attachmentContentTypeValidator,
  attachmentParentKindValidator,
  boardVotingModeValidator,
  feedbackCommentValidator,
  feedbackKindValidator,
  feedbackStatusValidator,
  feedbackVisibilityValidator,
  moderationDispositionValidator,
  moderationOutcomeValidator,
  moderationQueueSourceValidator,
  moderationTargetKindValidator,
  notificationDeliveryStatusValidator,
  notificationEventKindValidator,
  notificationSuppressionReasonValidator,
  notificationUnsubscribeScopeValidator,
  reportReasonCategoryValidator,
  voteDirectionValidator,
} from "./exampleContent";

export default defineSchema({
  boards: defineTable({
    slug: v.string(),
    name: v.string(),
    summary: v.string(),
    brandMarkUrl: v.optional(v.string()),
    accentColor: v.optional(v.string()),
    categories: v.optional(v.array(v.string())),
    published: v.optional(v.boolean()),
    archived: v.optional(v.boolean()),
    submissionsEnabled: v.optional(v.boolean()),
    discussionsEnabled: v.optional(v.boolean()),
    votingEnabled: v.optional(v.boolean()),
    votingMode: v.optional(boardVotingModeValidator),
    positivePolicyEpoch: v.optional(v.number()),
    downvotePolicyEpoch: v.optional(v.number()),
    writeLimitMax: v.optional(v.number()),
    writeLimitWindowMs: v.optional(v.number()),
    publishedItemCount: v.optional(v.number()),
    version: v.optional(v.number()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
  }).index("by_slug", ["slug"]),
  feedbackItems: defineTable({
    boardId: v.optional(v.id("boards")),
    projectSlug: v.string(),
    slug: v.string(),
    title: v.string(),
    summary: v.string(),
    kind: v.optional(feedbackKindValidator),
    status: feedbackStatusValidator,
    category: v.string(),
    categoryKey: v.optional(v.string()),
    visibility: v.optional(feedbackVisibilityValidator),
    discussionLocked: v.optional(v.boolean()),
    discussionLockedAt: v.optional(v.number()),
    discussionLockedByAuthUserId: v.optional(v.string()),
    discussionLockReason: v.optional(v.string()),
    moderatedAt: v.optional(v.number()),
    moderatedByAuthUserId: v.optional(v.string()),
    moderationReason: v.optional(v.string()),
    version: v.optional(v.number()),
    votes: v.number(),
    upvotes: v.optional(v.number()),
    downvotes: v.optional(v.number()),
    netScore: v.optional(v.number()),
    trendingUpvotes: v.optional(v.number()),
    trendingDownvotes: v.optional(v.number()),
    trendingScore: v.optional(v.number()),
    commentCount: v.number(),
    authorAuthUserId: v.optional(v.string()),
    authorName: v.string(),
    authorHandle: v.optional(v.string()),
    published: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.optional(v.number()),
    releaseTag: v.optional(v.string()),
    searchText: v.optional(v.string()),
    mergedIntoFeedbackItemId: v.optional(v.id("feedbackItems")),
    mergedAt: v.optional(v.number()),
    mergedByAuthUserId: v.optional(v.string()),
    mergeOperationId: v.optional(v.id("feedbackMergeOperations")),
    mergedSourceCount: v.optional(v.number()),
    comments: v.array(feedbackCommentValidator),
  })
    .index("by_project", ["projectSlug"])
    .index("by_project_and_created_at", ["projectSlug", "createdAt"])
    .index("by_project_status_and_created_at", ["projectSlug", "status", "createdAt"])
    .index("by_project_and_net_score", ["projectSlug", "netScore", "createdAt"])
    .index("by_project_status_and_net_score", ["projectSlug", "status", "netScore", "createdAt"])
    .index("by_project_and_trending_score", ["projectSlug", "trendingScore", "createdAt"])
    .index("by_project_status_and_trending_score", [
      "projectSlug",
      "status",
      "trendingScore",
      "createdAt",
    ])
    .index("by_project_kind_and_created_at", ["projectSlug", "kind", "createdAt"])
    .index("by_project_category_and_created_at", ["projectSlug", "categoryKey", "createdAt"])
    .index("by_project_and_author", ["projectSlug", "authorHandle"])
    .index("by_project_and_slug", ["projectSlug", "slug"])
    .index("by_merged_into", ["mergedIntoFeedbackItemId"])
    .searchIndex("search_board_items", {
      searchField: "searchText",
      filterFields: ["projectSlug", "visibility", "status", "kind", "categoryKey"],
    }),
  // Idempotency receipts for deduplicating retried or concurrent submissions per board and actor.
  submissionReceipts: defineTable({
    boardId: v.id("boards"),
    authorAuthUserId: v.string(),
    requestId: v.string(),
    requestHash: v.string(),
    feedbackItemId: v.id("feedbackItems"),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_scope_and_request_id", ["boardId", "authorAuthUserId", "requestId"])
    .index("by_expires_at", ["expiresAt"]),
  // Private per-participant vote records keyed by canonical request and participant.
  // Never exposed as a voter list; only the signed-in viewer's own choice and aggregated totals are projected.
  feedbackVotes: defineTable({
    boardId: v.id("boards"),
    feedbackItemId: v.id("feedbackItems"),
    authUserId: v.string(),
    direction: voteDirectionValidator,
    policyEpoch: v.number(),
    castAt: v.number(),
    trendingExpiresAt: v.optional(v.number()),
    trendingExpiryJobId: v.optional(v.id("_scheduled_functions")),
    updatedAt: v.number(),
  })
    .index("by_item_and_user", ["feedbackItemId", "authUserId"])
    .index("by_board_and_user", ["boardId", "authUserId"])
    .index("by_trending_expires_at", ["trendingExpiresAt"]),
  // Chronological discussion comments owned by Community (never stored in private Kanvil).
  feedbackComments: defineTable({
    boardId: v.id("boards"),
    feedbackItemId: v.id("feedbackItems"),
    authorAuthUserId: v.string(),
    authorName: v.string(),
    authorHandle: v.optional(v.string()),
    body: v.string(),
    visibility: feedbackVisibilityValidator,
    withdrawnAt: v.optional(v.number()),
    retainPlaceholder: v.optional(v.boolean()),
    moderatedAt: v.optional(v.number()),
    moderatedByAuthUserId: v.optional(v.string()),
    moderationReason: v.optional(v.string()),
    version: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
    editedAt: v.optional(v.number()),
    originFeedbackItemId: v.optional(v.id("feedbackItems")),
    mergedFromFeedbackItemId: v.optional(v.id("feedbackItems")),
    mergedFromSlug: v.optional(v.string()),
    mergedFromTitle: v.optional(v.string()),
  })
    .index("by_item_and_created_at", ["feedbackItemId", "createdAt"])
    .index("by_board_and_created_at", ["boardId", "createdAt"])
    .index("by_item_and_author", ["feedbackItemId", "authorAuthUserId"])
    .index("by_merged_from_item", ["mergedFromFeedbackItemId"]),
  // Idempotency receipts for deduplicating retried or concurrent replies per request and actor.
  commentReceipts: defineTable({
    feedbackItemId: v.id("feedbackItems"),
    authorAuthUserId: v.string(),
    requestId: v.string(),
    requestHash: v.string(),
    commentId: v.id("feedbackComments"),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_scope_and_request_id", ["feedbackItemId", "authorAuthUserId", "requestId"])
    .index("by_expires_at", ["expiresAt"]),
  // Private, owner-bound staged screenshot uploads awaiting single-use binding to a submission or reply.
  stagedUploads: defineTable({
    boardId: v.id("boards"),
    ownerAuthUserId: v.string(),
    targetKind: attachmentParentKindValidator,
    status: v.union(
      v.literal("pending_upload"),
      v.literal("ready"),
      v.literal("consumed"),
      v.literal("expired"),
      v.literal("discarded"),
    ),
    rawStorageId: v.optional(v.id("_storage")),
    sanitizedStorageId: v.optional(v.id("_storage")),
    contentType: v.optional(attachmentContentTypeValidator),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    sizeBytes: v.optional(v.number()),
    sha256: v.optional(v.string()),
    filename: v.string(),
    altText: v.string(),
    consumedByParentKind: v.optional(attachmentParentKindValidator),
    consumedByParentId: v.optional(v.string()),
    consumedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_owner_and_status", ["ownerAuthUserId", "status"])
    .index("by_owner_and_created_at", ["ownerAuthUserId", "createdAt"])
    .index("by_status_and_expires_at", ["status", "expiresAt"])
    .index("by_sanitized_storage_id", ["sanitizedStorageId"])
    .index("by_raw_storage_id", ["rawStorageId"]),
  // Sanitized screenshot attachments bound to a Community submission or discussion comment.
  // Never exposed via permanent public storage URLs; served only through the visibility-checked HTTP endpoint.
  feedbackAttachments: defineTable({
    boardId: v.id("boards"),
    parentKind: attachmentParentKindValidator,
    feedbackItemId: v.id("feedbackItems"),
    commentId: v.optional(v.id("feedbackComments")),
    ownerAuthUserId: v.string(),
    stagedUploadId: v.id("stagedUploads"),
    storageId: v.id("_storage"),
    contentType: attachmentContentTypeValidator,
    width: v.number(),
    height: v.number(),
    sizeBytes: v.number(),
    sha256: v.string(),
    filename: v.string(),
    altText: v.string(),
    position: v.number(),
    deletedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_feedback_item", ["feedbackItemId", "position"])
    .index("by_feedback_item_and_parent", ["feedbackItemId", "parentKind", "position"])
    .index("by_comment", ["commentId", "position"])
    .index("by_owner", ["ownerAuthUserId", "createdAt"])
    .index("by_storage_id", ["storageId"])
    .index("by_staged_upload_id", ["stagedUploadId"])
    .index("by_board", ["boardId", "createdAt"])
    .index("by_deleted_at", ["deletedAt"]),
  // Deferred storage reclamation queue so unreferenced Convex File Storage blobs are safely cleaned up
  // without deleting any storage ID still referenced by a live attachment or active staging row.
  storageReclaimQueue: defineTable({
    storageId: v.id("_storage"),
    reason: v.string(),
    createdAt: v.number(),
  })
    .index("by_created_at", ["createdAt"])
    .index("by_storage_id", ["storageId"]),
  // Public participant profiles stay separated from Better Auth's private email, provider IDs, and sessions.
  participants: defineTable({
    authUserId: v.string(),
    handle: v.string(),
    displayName: v.string(),
    avatarUrl: v.optional(v.string()),
    emailCodeEnabled: v.boolean(),
    suspendedAt: v.optional(v.number()),
    suspendedReason: v.optional(v.string()),
    suspendedByAuthUserId: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_auth_user_id", ["authUserId"])
    .index("by_handle", ["handle"])
    .index("by_created_at", ["createdAt"]),
  // Singleton installation configuration: one-use owner bootstrap state and configurable write limits.
  installationConfig: defineTable({
    key: v.literal("singleton"),
    bootstrappedAt: v.optional(v.number()),
    bootstrappedByAuthUserId: v.optional(v.string()),
    bootstrapTokenHash: v.optional(v.string()),
    bootstrapTokenIssuedAt: v.optional(v.number()),
    bootstrapTokenExpiresAt: v.optional(v.number()),
    bootstrapTokenUsedAt: v.optional(v.number()),
    accountWriteLimitMax: v.number(),
    accountWriteLimitWindowMs: v.number(),
    boardWriteLimitMax: v.number(),
    boardWriteLimitWindowMs: v.number(),
    updatedAt: v.number(),
    updatedByAuthUserId: v.optional(v.string()),
  }).index("by_key", ["key"]),
  // Installation-wide owner grants, stored exclusively in Convex.
  installationRoles: defineTable({
    authUserId: v.string(),
    role: v.literal("owner"),
    grantedAt: v.number(),
    grantedByAuthUserId: v.optional(v.string()),
  })
    .index("by_auth_user_id", ["authUserId"])
    .index("by_role", ["role"]),
  // Board-scoped maintainer grants, rechecked live on every mutation and restricted query.
  boardGrants: defineTable({
    boardId: v.id("boards"),
    authUserId: v.string(),
    role: v.literal("maintainer"),
    grantedAt: v.number(),
    grantedByAuthUserId: v.string(),
  })
    .index("by_board_and_user", ["boardId", "authUserId"])
    .index("by_auth_user_id", ["authUserId"])
    .index("by_board", ["boardId"]),
  // Board-scoped participant suspensions managed by board maintainers or installation owners.
  // Never exposed in public payloads; enforced live on every board participation and visibility check.
  boardSuspensions: defineTable({
    boardId: v.id("boards"),
    authUserId: v.string(),
    reason: v.string(),
    suspendedAt: v.number(),
    suspendedByAuthUserId: v.string(),
    updatedAt: v.number(),
  })
    .index("by_board_and_user", ["boardId", "authUserId"])
    .index("by_auth_user_id", ["authUserId"])
    .index("by_board_and_suspended_at", ["boardId", "suspendedAt"]),
  // Private indexed moderation queue combining member abuse reports and automated suspected-spam reviews.
  moderationQueueItems: defineTable({
    boardId: v.id("boards"),
    boardSlug: v.string(),
    boardName: v.string(),
    targetKind: moderationTargetKindValidator,
    sourceKind: moderationQueueSourceValidator,
    disposition: moderationDispositionValidator,
    outcome: v.optional(moderationOutcomeValidator),
    feedbackItemId: v.id("feedbackItems"),
    commentId: v.optional(v.id("feedbackComments")),
    targetSlug: v.string(),
    targetTitle: v.string(),
    targetExcerpt: v.string(),
    targetAuthorAuthUserId: v.optional(v.string()),
    targetAuthorHandle: v.optional(v.string()),
    targetAuthorDisplayName: v.string(),
    reportCount: v.number(),
    spamSignals: v.array(v.string()),
    latestReasonCategory: v.optional(reportReasonCategoryValidator),
    latestReason: v.string(),
    resolutionReason: v.optional(v.string()),
    resolvedByAuthUserId: v.optional(v.string()),
    resolvedByHandle: v.optional(v.string()),
    resolvedByDisplayName: v.optional(v.string()),
    resolvedAt: v.optional(v.number()),
    version: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_created_at", ["createdAt"])
    .index("by_disposition_and_created_at", ["disposition", "createdAt"])
    .index("by_target_kind_and_created_at", ["targetKind", "createdAt"])
    .index("by_disposition_target_kind_and_created_at", ["disposition", "targetKind", "createdAt"])
    .index("by_source_and_created_at", ["sourceKind", "createdAt"])
    .index("by_disposition_source_and_created_at", ["disposition", "sourceKind", "createdAt"])
    .index("by_board_and_created_at", ["boardId", "createdAt"])
    .index("by_board_disposition_and_created_at", ["boardId", "disposition", "createdAt"])
    .index("by_board_target_kind_and_created_at", ["boardId", "targetKind", "createdAt"])
    .index("by_board_disposition_target_kind_and_created_at", [
      "boardId",
      "disposition",
      "targetKind",
      "createdAt",
    ])
    .index("by_board_source_and_created_at", ["boardId", "sourceKind", "createdAt"])
    .index("by_board_disposition_source_and_created_at", [
      "boardId",
      "disposition",
      "sourceKind",
      "createdAt",
    ])
    .index("by_feedback_item", ["feedbackItemId"])
    .index("by_feedback_item_kind_and_disposition", ["feedbackItemId", "targetKind", "disposition"])
    .index("by_comment_and_disposition", ["commentId", "disposition"]),
  // Individual private abuse reports associated with a moderation queue item.
  moderationReports: defineTable({
    boardId: v.id("boards"),
    queueItemId: v.id("moderationQueueItems"),
    targetKind: moderationTargetKindValidator,
    feedbackItemId: v.id("feedbackItems"),
    commentId: v.optional(v.id("feedbackComments")),
    reporterAuthUserId: v.string(),
    reporterHandle: v.string(),
    reporterDisplayName: v.string(),
    reasonCategory: reportReasonCategoryValidator,
    reason: v.string(),
    createdAt: v.number(),
  })
    .index("by_queue_item_and_created_at", ["queueItemId", "createdAt"])
    .index("by_queue_item_and_reporter", ["queueItemId", "reporterAuthUserId"])
    .index("by_feedback_item", ["feedbackItemId"])
    .index("by_board_and_created_at", ["boardId", "createdAt"]),
  // Sliding-window rate-limit buckets keyed by SHA-256 hashes (never raw emails or tokens).
  authRateLimits: defineTable({
    bucketKey: v.string(),
    timestamps: v.array(v.number()),
    updatedAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_bucket_key", ["bucketKey"])
    .index("by_expires_at", ["expiresAt"]),
  // Requester-scoped email-code sign-in challenges keyed by SHA-256 hashes (never raw emails, tokens, or codes).
  authOtpChallenges: defineTable({
    challengeHash: v.string(),
    emailHash: v.string(),
    purpose: v.literal("sign-in"),
    otpHash: v.optional(v.string()),
    attempts: v.number(),
    maxAttempts: v.number(),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_challenge_hash", ["challengeHash"])
    .index("by_expires_at", ["expiresAt"]),
  // Sliding-window per-account and per-board write rate limits.
  writeRateLimits: defineTable({
    bucketKey: v.string(),
    timestamps: v.array(v.number()),
    updatedAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_bucket_key", ["bucketKey"])
    .index("by_expires_at", ["expiresAt"]),
  // Restricted audit trail of privileged ownership, grant, suspension, board, and settings changes.
  auditLogs: defineTable({
    action: v.string(),
    actorAuthUserId: v.optional(v.string()),
    actorHandle: v.optional(v.string()),
    actorDisplayName: v.optional(v.string()),
    targetAuthUserId: v.optional(v.string()),
    targetHandle: v.optional(v.string()),
    targetDisplayName: v.optional(v.string()),
    boardId: v.optional(v.id("boards")),
    boardSlug: v.optional(v.string()),
    boardName: v.optional(v.string()),
    summary: v.string(),
    metadata: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_created_at", ["createdAt"])
    .index("by_action_and_created_at", ["action", "createdAt"])
    .index("by_board_and_created_at", ["boardId", "createdAt"])
    .index("by_board_action_and_created_at", ["boardId", "action", "createdAt"]),
  // Explicit per-participant request subscriptions. Never created silently on votes.
  feedbackSubscriptions: defineTable({
    boardId: v.id("boards"),
    feedbackItemId: v.id("feedbackItems"),
    authUserId: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_item_and_user", ["feedbackItemId", "authUserId"])
    .index("by_item_and_created_at", ["feedbackItemId", "createdAt"])
    .index("by_user_and_created_at", ["authUserId", "createdAt"])
    .index("by_user_board_and_created_at", ["authUserId", "boardId", "createdAt"])
    .index("by_board_and_user", ["boardId", "authUserId"]),
  // Per-account activity notification consent and preferences. Independent from sign-in OTP mail.
  notificationPreferences: defineTable({
    authUserId: v.string(),
    emailEnabled: v.boolean(),
    newReplyEnabled: v.boolean(),
    statusChangeEnabled: v.boolean(),
    releasePublishedEnabled: v.boolean(),
    updatedAt: v.number(),
  }).index("by_auth_user_id", ["authUserId"]),
  // Durable notification intent written atomically with the triggering change.
  notificationEvents: defineTable({
    eventKey: v.string(),
    eventKind: notificationEventKindValidator,
    boardId: v.id("boards"),
    feedbackItemId: v.id("feedbackItems"),
    commentId: v.optional(v.id("feedbackComments")),
    actorAuthUserId: v.string(),
    actorDisplayName: v.string(),
    summaryExcerpt: v.string(),
    fromStatus: v.optional(feedbackStatusValidator),
    toStatus: v.optional(feedbackStatusValidator),
    releaseTag: v.optional(v.string()),
    fanoutStatus: v.union(v.literal("pending"), v.literal("completed")),
    fanoutCursorCreatedAt: v.optional(v.number()),
    fanoutCursorCreationTime: v.optional(v.number()),
    fanoutCursorId: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_event_key", ["eventKey"])
    .index("by_fanout_status_and_created_at", ["fanoutStatus", "createdAt"])
    .index("by_feedback_item", ["feedbackItemId", "createdAt"])
    .index("by_board_and_created_at", ["boardId", "createdAt"]),
  // Per-event, per-recipient delivery tracking. Never stores raw email addresses or tokens.
  notificationDeliveries: defineTable({
    dedupeKey: v.string(),
    idempotencyKey: v.string(),
    eventId: v.id("notificationEvents"),
    eventKind: notificationEventKindValidator,
    boardId: v.id("boards"),
    boardSlug: v.string(),
    boardName: v.string(),
    feedbackItemId: v.id("feedbackItems"),
    itemSlug: v.string(),
    itemTitle: v.string(),
    summaryExcerpt: v.optional(v.string()),
    lastPayloadHash: v.optional(v.string()),
    commentId: v.optional(v.id("feedbackComments")),
    recipientAuthUserId: v.string(),
    status: notificationDeliveryStatusValidator,
    suppressionReason: v.optional(notificationSuppressionReasonValidator),
    attemptCount: v.number(),
    maxAttempts: v.number(),
    retryable: v.boolean(),
    nextAttemptAt: v.optional(v.number()),
    leaseExpiresAt: v.optional(v.number()),
    lastAttemptAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    lastHttpStatus: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_dedupe_key", ["dedupeKey"])
    .index("by_event_id", ["eventId"])
    .index("by_status_and_next_attempt_at", ["status", "nextAttemptAt"])
    .index("by_status_and_lease_expires_at", ["status", "leaseExpiresAt"])
    .index("by_created_at", ["createdAt"])
    .index("by_status_and_created_at", ["status", "createdAt"])
    .index("by_board_and_created_at", ["boardId", "createdAt"])
    .index("by_board_status_and_created_at", ["boardId", "status", "createdAt"])
    .index("by_feedback_item", ["feedbackItemId"]),
  // Hashed opaque scoped unsubscribe tokens with expiry. Never grants session or account access.
  notificationUnsubscribeTokens: defineTable({
    tokenHash: v.string(),
    authUserId: v.string(),
    scope: notificationUnsubscribeScopeValidator,
    boardId: v.optional(v.id("boards")),
    feedbackItemId: v.optional(v.id("feedbackItems")),
    createdAt: v.number(),
    expiresAt: v.number(),
    redeemedAt: v.optional(v.number()),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_expires_at", ["expiresAt"])
    .index("by_feedback_item", ["feedbackItemId"]),
  // Explicit per-request unfollow/unsubscribe opt-outs so duplicate merges never resubscribe opted-out users.
  feedbackSubscriptionOptOuts: defineTable({
    boardId: v.id("boards"),
    feedbackItemId: v.id("feedbackItems"),
    authUserId: v.string(),
    optedOutAt: v.number(),
  })
    .index("by_item_and_user", ["feedbackItemId", "authUserId"])
    .index("by_board_and_user", ["boardId", "authUserId"]),
  // Bounded resumable duplicate-consolidation operations within a board.
  feedbackMergeOperations: defineTable({
    boardId: v.id("boards"),
    boardSlug: v.string(),
    sourceItemId: v.id("feedbackItems"),
    sourceSlug: v.string(),
    sourceTitle: v.string(),
    destinationItemId: v.id("feedbackItems"),
    destinationSlug: v.string(),
    destinationTitle: v.string(),
    requestId: v.string(),
    requestHash: v.string(),
    reason: v.optional(v.string()),
    status: v.union(v.literal("in_progress"), v.literal("completed")),
    phase: v.union(
      v.literal("chains"),
      v.literal("source_post"),
      v.literal("comments"),
      v.literal("votes"),
      v.literal("followers"),
      v.literal("finalize"),
      v.literal("done"),
    ),
    batchSize: v.number(),
    batchesProcessed: v.number(),
    preservedSourceCommentId: v.optional(v.id("feedbackComments")),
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
    createdByAuthUserId: v.string(),
    createdByHandle: v.optional(v.string()),
    createdByDisplayName: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_board_and_request_id", ["boardId", "requestId"])
    .index("by_source_item", ["sourceItemId"])
    .index("by_destination_and_status", ["destinationItemId", "status"])
    .index("by_status_and_updated_at", ["status", "updatedAt"])
    .index("by_board_and_created_at", ["boardId", "createdAt"]),
});
