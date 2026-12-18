import { v } from "convex/values";
import { z } from "zod";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { httpAction, internalMutation, mutation, query } from "./_generated/server";
import { readCommunityAuthConfig } from "./authEnv";
import {
  assertNotSuspendedOnBoard,
  enforceSlidingRateLimits,
  enforceWriteRateLimit,
  ensureParticipantRecord,
  recordAuditLog,
  requireAuthenticatedActor,
  requireRestrictedViewer,
  resolveActor,
  resolveExistingBoard,
  sha256Hex,
  type CommunityDbCtx,
} from "./authz";
import {
  getActiveMergeSourceIds,
  hasActiveIncomingMerge,
  resolveCanonicalFeedbackItemById,
  resolveCanonicalFeedbackItemBySlug,
  resolveCanonicalFeedbackItemForBoard,
} from "./canonical";
import {
  feedbackKindValidator,
  feedbackStatusValidator,
  notificationDeliveryStatusValidator,
  notificationEventKindValidator,
  notificationSuppressionReasonValidator,
  notificationUnsubscribeScopeValidator,
  type FeedbackStatus,
  type NotificationDeliveryStatus,
  type NotificationEventKind,
  type NotificationSuppressionReason,
  type NotificationUnsubscribeScope,
} from "./exampleContent";
import { convexCreationTime, convexId } from "./participantsHelpers";
import {
  COMMUNITY_NOTIFICATIONS_BASE_PATH,
  COMMUNITY_NOTIFICATION_LIMITS,
  buildSafeNotificationSummary,
  canManageBoard,
  canReadFeedbackItem,
  communityError,
  computeNotificationRetryDelayMs,
  getCommentVisibility,
  isActorSuspendedOnBoard,
  isBoardPublished,
  isCommentWithdrawn,
  isFeedbackItemPublished,
  normalizeSearchQuery,
  tokenizeSearchText,
  validateBoundedText,
  validateRateLimitNumber,
} from "./policy";
import type { CommunityMailMessage } from "./mail";
import { redactSensitiveText } from "./redaction";

const STATUS_LABELS: Record<FeedbackStatus, string> = {
  under_review: "Under consideration",
  planned: "Planned",
  in_progress: "In progress",
  shipped: "Shipped",
};

export function buildNotificationEmailMessage(
  dispatch: ClaimedDeliveryDispatch,
  origins: { readonly siteUrl: string; readonly convexSiteUrl: string },
): CommunityMailMessage {
  const baseItemPath = `/${encodeURIComponent(dispatch.boardSlug)}/p/${encodeURIComponent(dispatch.itemSlug)}`;
  const publicPermalink =
    dispatch.eventKind === "comment_created" && dispatch.commentId
      ? `${origins.siteUrl}${baseItemPath}#comment-${encodeURIComponent(dispatch.commentId)}`
      : `${origins.siteUrl}${baseItemPath}`;

  const requestUnsubscribeUrl = `${origins.siteUrl}/unsubscribe?token=${encodeURIComponent(dispatch.requestUnsubscribeToken)}`;
  const allUnsubscribeUrl = `${origins.siteUrl}/unsubscribe?token=${encodeURIComponent(dispatch.allUnsubscribeToken)}`;
  const oneClickUnsubscribeUrl = `${origins.convexSiteUrl}${COMMUNITY_NOTIFICATIONS_BASE_PATH}/unsubscribe?token=${encodeURIComponent(dispatch.requestUnsubscribeToken)}`;

  let subject: string;
  let introLine: string;

  if (dispatch.eventKind === "comment_created") {
    subject = `[${dispatch.boardName}] New reply on "${dispatch.itemTitle}"`;
    introLine = `${dispatch.actorDisplayName} posted a reply on "${dispatch.itemTitle}":`;
  } else if (dispatch.eventKind === "status_changed") {
    const nextLabel = dispatch.toStatus ? STATUS_LABELS[dispatch.toStatus] : "Updated";
    subject = `[${dispatch.boardName}] Status updated to ${nextLabel}: "${dispatch.itemTitle}"`;
    introLine = `Status changed to ${nextLabel} on "${dispatch.itemTitle}".`;
  } else {
    const tag = dispatch.releaseTag ? ` (${dispatch.releaseTag})` : "";
    subject = `[${dispatch.boardName}] Released${tag}: "${dispatch.itemTitle}"`;
    introLine = `A release update${tag} was published for "${dispatch.itemTitle}".`;
  }

  const lines = [
    introLine,
    "",
    ...(dispatch.summaryExcerpt ? [dispatch.summaryExcerpt, ""] : []),
    `View update: ${publicPermalink}`,
    "",
    `Stop updates for this request: ${requestUnsubscribeUrl}`,
    `Turn off all activity emails: ${allUnsubscribeUrl}`,
  ];

  return {
    to: dispatch.recipientEmail,
    subject,
    text: lines.join("\n"),
    idempotencyKey: dispatch.idempotencyKey,
    headers: {
      "List-Unsubscribe": `<${oneClickUnsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

const betterAuthRecipientSchema = z
  .object({
    email: z.string(),
    emailVerified: z.boolean(),
  })
  .nullable();

const DEFAULT_NOTIFICATION_PREFERENCES = {
  emailEnabled: true,
  newReplyEnabled: true,
  statusChangeEnabled: true,
  releasePublishedEnabled: true,
} as const;

export const notificationPreferencesValidator = v.object({
  emailEnabled: v.boolean(),
  newReplyEnabled: v.boolean(),
  statusChangeEnabled: v.boolean(),
  releasePublishedEnabled: v.boolean(),
  mailConfigured: v.boolean(),
  updatedAt: v.optional(v.number()),
});

export const subscriptionItemValidator = v.object({
  id: v.string(),
  boardId: v.string(),
  boardSlug: v.string(),
  boardName: v.string(),
  boardBrandMarkUrl: v.optional(v.string()),
  boardAccentColor: v.optional(v.string()),
  feedbackItemId: v.string(),
  itemSlug: v.string(),
  itemTitle: v.string(),
  itemKind: feedbackKindValidator,
  itemStatus: feedbackStatusValidator,
  itemCategory: v.string(),
  commentCount: v.number(),
  followedAt: v.number(),
});

export const listSubscriptionsResultValidator = v.object({
  subscriptions: v.array(subscriptionItemValidator),
  boards: v.array(
    v.object({
      id: v.string(),
      slug: v.string(),
      name: v.string(),
    }),
  ),
  hasMore: v.boolean(),
  nextBeforeCreatedAt: v.optional(v.number()),
  nextBeforeCreationTime: v.optional(v.number()),
  nextBeforeId: v.optional(v.string()),
});

export const operatorDeliveryEntryValidator = v.object({
  id: v.string(),
  eventKind: notificationEventKindValidator,
  boardId: v.string(),
  boardSlug: v.string(),
  boardName: v.string(),
  feedbackItemId: v.string(),
  itemSlug: v.string(),
  itemTitle: v.string(),
  commentId: v.optional(v.string()),
  status: notificationDeliveryStatusValidator,
  suppressionReason: v.optional(notificationSuppressionReasonValidator),
  attemptCount: v.number(),
  maxAttempts: v.number(),
  retryable: v.boolean(),
  nextAttemptAt: v.optional(v.number()),
  lastAttemptAt: v.optional(v.number()),
  sentAt: v.optional(v.number()),
  lastError: v.optional(v.string()),
  lastHttpStatus: v.optional(v.number()),
  createdAt: v.number(),
  updatedAt: v.number(),
});

export const operatorDeliveryCountsValidator = v.object({
  queued: v.number(),
  sending: v.number(),
  sent: v.number(),
  retry_scheduled: v.number(),
  failed: v.number(),
  suppressed: v.number(),
});

export const listOperatorDeliveriesResultValidator = v.object({
  mailConfigured: v.boolean(),
  counts: operatorDeliveryCountsValidator,
  entries: v.array(operatorDeliveryEntryValidator),
  hasMore: v.boolean(),
  nextBeforeCreatedAt: v.optional(v.number()),
  nextBeforeCreationTime: v.optional(v.number()),
  nextBeforeId: v.optional(v.string()),
});

export const claimedDeliveryDispatchValidator = v.object({
  deliveryId: v.id("notificationDeliveries"),
  attemptCount: v.number(),
  idempotencyKey: v.string(),
  eventKind: notificationEventKindValidator,
  recipientEmail: v.string(),
  boardSlug: v.string(),
  boardName: v.string(),
  itemSlug: v.string(),
  itemTitle: v.string(),
  commentId: v.optional(v.string()),
  actorDisplayName: v.string(),
  summaryExcerpt: v.string(),
  fromStatus: v.optional(feedbackStatusValidator),
  toStatus: v.optional(feedbackStatusValidator),
  releaseTag: v.optional(v.string()),
  requestUnsubscribeToken: v.string(),
  allUnsubscribeToken: v.string(),
});

export type ClaimedDeliveryDispatch = {
  readonly deliveryId: Id<"notificationDeliveries">;
  readonly attemptCount: number;
  readonly idempotencyKey: string;
  readonly eventKind: NotificationEventKind;
  readonly recipientEmail: string;
  readonly boardSlug: string;
  readonly boardName: string;
  readonly itemSlug: string;
  readonly itemTitle: string;
  readonly commentId?: string;
  readonly actorDisplayName: string;
  readonly summaryExcerpt: string;
  readonly fromStatus?: FeedbackStatus;
  readonly toStatus?: FeedbackStatus;
  readonly releaseTag?: string;
  readonly requestUnsubscribeToken: string;
  readonly allUnsubscribeToken: string;
};

export type NotificationEventInput =
  | {
      readonly kind: "comment_created";
      readonly board: Doc<"boards">;
      readonly item: Doc<"feedbackItems">;
      readonly comment: Doc<"feedbackComments">;
      readonly actorAuthUserId: string;
      readonly actorDisplayName: string;
      readonly nowMs?: number;
    }
  | {
      readonly kind: "status_changed";
      readonly board: Doc<"boards">;
      readonly item: Doc<"feedbackItems">;
      readonly fromStatus: FeedbackStatus;
      readonly toStatus: FeedbackStatus;
      readonly actorAuthUserId: string;
      readonly actorDisplayName: string;
      readonly nowMs?: number;
    }
  | {
      readonly kind: "release_published";
      readonly board: Doc<"boards">;
      readonly item: Doc<"feedbackItems">;
      readonly releaseTag: string;
      readonly summaryExcerpt?: string;
      readonly actorAuthUserId: string;
      readonly actorDisplayName: string;
      readonly nowMs?: number;
    };

async function deriveDeterministicUnsubscribeToken(
  secret: string,
  baseIdempotencyKey: string,
  scope: NotificationUnsubscribeScope,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`kanvil-community-unsubscribe-v1:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${baseIdempotencyKey}:${scope}`),
  );
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

async function hashUnsubscribeToken(rawToken: string): Promise<string> {
  return await sha256Hex(`community-unsubscribe:${rawToken.trim()}`);
}

function isAfterAscendingCursor(
  row: { readonly createdAt: number; readonly _creationTime: number },
  rowId: string,
  afterCreatedAt: number | undefined,
  afterCreationTime: number | undefined,
  afterId: string | undefined,
): boolean {
  if (afterCreatedAt === undefined) return true;
  if (row.createdAt > afterCreatedAt) return true;
  if (row.createdAt < afterCreatedAt) return false;
  if (afterCreationTime !== undefined) {
    const rowCreationTime = convexCreationTime(row);
    if (rowCreationTime > afterCreationTime) return true;
    if (rowCreationTime < afterCreationTime) return false;
  }
  return afterId !== undefined && rowId > afterId;
}

function isBeforeDescendingCursor(
  row: { readonly createdAt: number; readonly _creationTime: number },
  rowId: string,
  beforeCreatedAt: number | undefined,
  beforeCreationTime: number | undefined,
  beforeId: string | undefined,
): boolean {
  if (beforeCreatedAt === undefined) return true;
  if (row.createdAt < beforeCreatedAt) return true;
  if (row.createdAt > beforeCreatedAt) return false;
  if (beforeCreationTime !== undefined) {
    const rowCreationTime = convexCreationTime(row);
    if (rowCreationTime < beforeCreationTime) return true;
    if (rowCreationTime > beforeCreationTime) return false;
  }
  return beforeId !== undefined && rowId < beforeId;
}

// Merges already index-sorted descending lists strictly matching Convex's (createdAt DESC, _creationTime DESC, _id DESC) order.
function mergeDescendingByIndexOrder<
  T extends { readonly createdAt: number; readonly _creationTime: number; readonly _id: string },
>(sortedLists: readonly (readonly T[])[], limit: number): T[] {
  const cursors = sortedLists.map(() => 0);
  const merged: T[] = [];
  while (merged.length < limit) {
    let bestList = -1;
    let bestItem: T | undefined;
    for (let i = 0; i < sortedLists.length; i += 1) {
      const list = sortedLists[i];
      const cursor = cursors[i] ?? 0;
      const candidate = list?.[cursor];
      if (!candidate) continue;
      if (!bestItem) {
        bestItem = candidate;
        bestList = i;
        continue;
      }
      const candidateCreationTime = convexCreationTime(candidate);
      const bestCreationTime = convexCreationTime(bestItem);
      const isBetter =
        candidate.createdAt > bestItem.createdAt ||
        (candidate.createdAt === bestItem.createdAt &&
          (candidateCreationTime > bestCreationTime ||
            (candidateCreationTime === bestCreationTime &&
              convexId(candidate) > convexId(bestItem))));
      if (isBetter) {
        bestItem = candidate;
        bestList = i;
      }
    }
    if (bestList === -1 || !bestItem) break;
    merged.push(bestItem);
    cursors[bestList] = (cursors[bestList] ?? 0) + 1;
  }
  return merged;
}

function isPreferenceEnabledForKind(
  prefs: {
    readonly emailEnabled: boolean;
    readonly newReplyEnabled: boolean;
    readonly statusChangeEnabled: boolean;
    readonly releasePublishedEnabled: boolean;
  },
  kind: NotificationEventKind,
): boolean {
  if (!prefs.emailEnabled) return false;
  if (kind === "comment_created") return prefs.newReplyEnabled;
  if (kind === "status_changed") return prefs.statusChangeEnabled;
  return prefs.releasePublishedEnabled;
}

async function loadEffectivePreferences(ctx: CommunityDbCtx, authUserId: string) {
  const row = await ctx.db
    .query("notificationPreferences")
    .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
    .unique();
  return {
    emailEnabled: row?.emailEnabled ?? DEFAULT_NOTIFICATION_PREFERENCES.emailEnabled,
    newReplyEnabled: row?.newReplyEnabled ?? DEFAULT_NOTIFICATION_PREFERENCES.newReplyEnabled,
    statusChangeEnabled:
      row?.statusChangeEnabled ?? DEFAULT_NOTIFICATION_PREFERENCES.statusChangeEnabled,
    releasePublishedEnabled:
      row?.releasePublishedEnabled ?? DEFAULT_NOTIFICATION_PREFERENCES.releasePublishedEnabled,
    ...(row?.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
  };
}

// Shared transactional chokepoint: writes durable notification intent atomically with the
// triggering change (new visible replies today, and typed status/release events for later phases).
export async function enqueueNotificationEvent(
  ctx: MutationCtx,
  input: NotificationEventInput,
): Promise<Id<"notificationEvents"> | null> {
  const now = input.nowMs ?? Date.now();
  if (!isBoardPublished(input.board) || !isFeedbackItemPublished(input.board, input.item)) {
    return null;
  }

  const boardId = convexId(input.board);
  const itemId = convexId(input.item);
  let eventKey: string;
  let commentId: Id<"feedbackComments"> | undefined;
  let summaryExcerpt: string;
  let fromStatus: FeedbackStatus | undefined;
  let toStatus: FeedbackStatus | undefined;
  let releaseTag: string | undefined;

  if (input.kind === "comment_created") {
    if (getCommentVisibility(input.comment) !== "public" || isCommentWithdrawn(input.comment)) {
      return null;
    }
    commentId = convexId(input.comment);
    eventKey = `comment_created:${commentId}`;
    summaryExcerpt = buildSafeNotificationSummary(input.comment.body);
  } else if (input.kind === "status_changed") {
    if (input.fromStatus === input.toStatus) return null;
    fromStatus = input.fromStatus;
    toStatus = input.toStatus;
    eventKey = `status_changed:${itemId}:v${input.item.version ?? 1}:${input.toStatus}`;
    summaryExcerpt = buildSafeNotificationSummary(input.item.title);
  } else {
    const normalizedTag = validateBoundedText(input.releaseTag, {
      field: "releaseTag",
      min: 1,
      max: 80,
      collapseSpaces: true,
    });
    releaseTag = normalizedTag;
    eventKey = `release_published:${itemId}:${normalizedTag}`;
    summaryExcerpt = buildSafeNotificationSummary(input.summaryExcerpt ?? input.item.title);
  }

  const existing = await ctx.db
    .query("notificationEvents")
    .withIndex("by_event_key", (q) => q.eq("eventKey", eventKey))
    .unique();
  if (existing) {
    if (existing.fanoutStatus === "pending") {
      await ctx.scheduler.runAfter(0, internal.notifications.processEventFanoutBatch, {
        eventId: convexId(existing),
      });
    }
    return convexId(existing);
  }

  const eventId = await ctx.db.insert("notificationEvents", {
    eventKey,
    eventKind: input.kind,
    boardId,
    feedbackItemId: itemId,
    ...(commentId !== undefined ? { commentId } : {}),
    actorAuthUserId: input.actorAuthUserId,
    actorDisplayName: buildSafeNotificationSummary(input.actorDisplayName, 80) || "Member",
    summaryExcerpt,
    ...(fromStatus !== undefined ? { fromStatus } : {}),
    ...(toStatus !== undefined ? { toStatus } : {}),
    ...(releaseTag !== undefined ? { releaseTag } : {}),
    fanoutStatus: "pending",
    createdAt: now,
    updatedAt: now,
  });

  await ctx.scheduler.runAfter(0, internal.notifications.processEventFanoutBatch, { eventId });
  return eventId;
}

// Typed internal entrypoint for public status and release events (reuses enqueueNotificationEvent).
export const recordTypedEvent = internalMutation({
  args: {
    eventKind: v.union(v.literal("status_changed"), v.literal("release_published")),
    feedbackItemId: v.id("feedbackItems"),
    actorAuthUserId: v.string(),
    actorDisplayName: v.string(),
    fromStatus: v.optional(feedbackStatusValidator),
    toStatus: v.optional(feedbackStatusValidator),
    releaseTag: v.optional(v.string()),
    summaryExcerpt: v.optional(v.string()),
  },
  returns: v.union(v.null(), v.id("notificationEvents")),
  handler: async (ctx, args) => {
    const item = await ctx.db.get(args.feedbackItemId);
    if (!item) return null;
    const board = item.boardId
      ? await ctx.db.get(item.boardId)
      : await ctx.db
          .query("boards")
          .withIndex("by_slug", (q) => q.eq("slug", item.projectSlug))
          .unique();
    if (!board) return null;

    if (args.eventKind === "status_changed") {
      if (!args.fromStatus || !args.toStatus) {
        throw communityError(
          "invalid_input",
          "Status change events require fromStatus and toStatus.",
        );
      }
      return await enqueueNotificationEvent(ctx, {
        kind: "status_changed",
        board,
        item,
        fromStatus: args.fromStatus,
        toStatus: args.toStatus,
        actorAuthUserId: args.actorAuthUserId,
        actorDisplayName: args.actorDisplayName,
      });
    }

    if (!args.releaseTag) {
      throw communityError("invalid_input", "Release events require a releaseTag.");
    }
    return await enqueueNotificationEvent(ctx, {
      kind: "release_published",
      board,
      item,
      releaseTag: args.releaseTag,
      ...(args.summaryExcerpt !== undefined ? { summaryExcerpt: args.summaryExcerpt } : {}),
      actorAuthUserId: args.actorAuthUserId,
      actorDisplayName: args.actorDisplayName,
    });
  },
});

// Cleans up subscriptions and unsubscribe tokens in bounded batches when a feedback item is deleted.
export async function deleteNotificationsForFeedbackItem(
  ctx: MutationCtx,
  feedbackItemId: Id<"feedbackItems">,
): Promise<void> {
  const subs = await ctx.db
    .query("feedbackSubscriptions")
    .withIndex("by_item_and_created_at", (q) => q.eq("feedbackItemId", feedbackItemId))
    .take(COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize + 1);
  for (const sub of subs.slice(0, COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize)) {
    await ctx.db.delete(convexId(sub));
  }

  const tokens = await ctx.db
    .query("notificationUnsubscribeTokens")
    .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", feedbackItemId))
    .take(COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize + 1);
  for (const token of tokens.slice(0, COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize)) {
    await ctx.db.delete(convexId(token));
  }

  const optOuts = await ctx.db
    .query("feedbackSubscriptionOptOuts")
    .withIndex("by_item_and_user", (q) => q.eq("feedbackItemId", feedbackItemId))
    .take(COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize + 1);
  for (const optOut of optOuts.slice(0, COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize)) {
    await ctx.db.delete(convexId(optOut));
  }

  const now = Date.now();
  const deliveries = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", feedbackItemId))
    .take(COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize + 1);
  for (const delivery of deliveries.slice(0, COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize)) {
    if (delivery.status === "queued" || delivery.status === "retry_scheduled") {
      await ctx.db.patch(convexId(delivery), {
        status: "suppressed",
        suppressionReason: "content_unavailable",
        retryable: false,
        nextAttemptAt: undefined,
        leaseExpiresAt: undefined,
        updatedAt: now,
      });
    }
  }

  if (
    subs.length > COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize ||
    tokens.length > COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize ||
    optOuts.length > COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize
  ) {
    await ctx.scheduler.runAfter(0, internal.notifications.cleanupDeletedItemSubscriptions, {
      feedbackItemId,
    });
  }
}

export const cleanupDeletedItemSubscriptions = internalMutation({
  args: { feedbackItemId: v.id("feedbackItems") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await deleteNotificationsForFeedbackItem(ctx, args.feedbackItemId);
    return null;
  },
});

export const processEventFanoutBatch = internalMutation({
  args: { eventId: v.id("notificationEvents") },
  returns: v.object({
    queuedCount: v.number(),
    completed: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const event = await ctx.db.get(args.eventId);
    if (!event || event.fanoutStatus === "completed") {
      return { queuedCount: 0, completed: true };
    }

    const [board, resolvedItem] = await Promise.all([
      ctx.db.get(event.boardId),
      resolveCanonicalFeedbackItemById(ctx, event.feedbackItemId),
    ]);
    const item = resolvedItem?.canonicalItem ?? null;
    if (!board || !item || !isFeedbackItemPublished(board, item)) {
      await ctx.db.patch(args.eventId, {
        fanoutStatus: "completed",
        updatedAt: now,
      });
      return { queuedCount: 0, completed: true };
    }

    const canonicalItemId = convexId(item);
    // Defer fanout while an incoming duplicate merge is still unioning followers onto the canonical item
    // so every current follower receives exactly one notification and concurrent opt-outs are honored.
    if (await hasActiveIncomingMerge(ctx, canonicalItemId)) {
      return { queuedCount: 0, completed: false };
    }

    if (event.eventKind === "comment_created") {
      const comment = event.commentId ? await ctx.db.get(event.commentId) : null;
      if (!comment || getCommentVisibility(comment) !== "public" || isCommentWithdrawn(comment)) {
        await ctx.db.patch(args.eventId, {
          fanoutStatus: "completed",
          updatedAt: now,
        });
        return { queuedCount: 0, completed: true };
      }
    }

    const batchSize = COMMUNITY_NOTIFICATION_LIMITS.fanoutBatchSize;
    const stream = ctx.db
      .query("feedbackSubscriptions")
      .withIndex("by_item_and_created_at", (q) => {
        const scoped = q.eq("feedbackItemId", canonicalItemId);
        if (event.fanoutCursorCreatedAt === undefined) return scoped;
        return scoped.gte("createdAt", event.fanoutCursorCreatedAt);
      })
      .order("asc");

    const batch: Doc<"feedbackSubscriptions">[] = [];
    let hasMore = false;
    for await (const sub of stream) {
      const subId = convexId(sub);
      if (
        !isAfterAscendingCursor(
          sub,
          subId,
          event.fanoutCursorCreatedAt,
          event.fanoutCursorCreationTime,
          event.fanoutCursorId,
        )
      ) {
        continue;
      }
      if (batch.length < batchSize) {
        batch.push(sub);
      } else {
        hasMore = true;
        break;
      }
    }

    let queuedCount = 0;
    for (const sub of batch) {
      if (sub.authUserId === event.actorAuthUserId) {
        continue;
      }
      const dedupeKey = `${event.eventKey}:${sub.authUserId}`;
      const existingDelivery = await ctx.db
        .query("notificationDeliveries")
        .withIndex("by_dedupe_key", (q) => q.eq("dedupeKey", dedupeKey))
        .unique();
      if (existingDelivery) {
        continue;
      }
      const idempotencyKey = `kanvil-community-${(await sha256Hex(dedupeKey)).slice(0, 32)}`;
      await ctx.db.insert("notificationDeliveries", {
        dedupeKey,
        idempotencyKey,
        eventId: args.eventId,
        eventKind: event.eventKind,
        boardId: convexId(board),
        boardSlug: board.slug,
        boardName: board.name,
        feedbackItemId: convexId(item),
        itemSlug: item.slug,
        itemTitle: item.title,
        ...(event.commentId !== undefined ? { commentId: event.commentId } : {}),
        recipientAuthUserId: sub.authUserId,
        status: "queued",
        attemptCount: 0,
        maxAttempts: COMMUNITY_NOTIFICATION_LIMITS.maxDeliveryAttempts,
        retryable: true,
        nextAttemptAt: now,
        createdAt: now,
        updatedAt: now,
      });
      queuedCount += 1;
    }

    const lastSub = batch[batch.length - 1];
    if (hasMore && lastSub) {
      await ctx.db.patch(args.eventId, {
        fanoutCursorCreatedAt: lastSub.createdAt,
        fanoutCursorCreationTime: convexCreationTime(lastSub),
        fanoutCursorId: convexId(lastSub),
        updatedAt: now,
      });
      await ctx.scheduler.runAfter(0, internal.notifications.processEventFanoutBatch, {
        eventId: args.eventId,
      });
    } else {
      await ctx.db.patch(args.eventId, {
        fanoutStatus: "completed",
        updatedAt: now,
      });
    }

    if (queuedCount > 0) {
      await ctx.scheduler.runAfter(0, internal.notificationActions.deliverDueBatch, {});
    }

    return { queuedCount, completed: !hasMore };
  },
});

async function ensureScopedUnsubscribeToken(
  ctx: MutationCtx,
  input: {
    readonly rawToken: string;
    readonly authUserId: string;
    readonly scope: NotificationUnsubscribeScope;
    readonly boardId?: Id<"boards"> | undefined;
    readonly feedbackItemId?: Id<"feedbackItems"> | undefined;
    readonly nowMs: number;
  },
): Promise<string> {
  const tokenHash = await hashUnsubscribeToken(input.rawToken);
  const existing = await ctx.db
    .query("notificationUnsubscribeTokens")
    .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
    .unique();
  if (!existing) {
    await ctx.db.insert("notificationUnsubscribeTokens", {
      tokenHash,
      authUserId: input.authUserId,
      scope: input.scope,
      ...(input.boardId !== undefined ? { boardId: input.boardId } : {}),
      ...(input.feedbackItemId !== undefined ? { feedbackItemId: input.feedbackItemId } : {}),
      createdAt: input.nowMs,
      expiresAt: input.nowMs + COMMUNITY_NOTIFICATION_LIMITS.unsubscribeTokenTtlMs,
    });
  } else if (existing.expiresAt <= input.nowMs && existing.redeemedAt === undefined) {
    await ctx.db.patch(convexId(existing), {
      expiresAt: input.nowMs + COMMUNITY_NOTIFICATION_LIMITS.unsubscribeTokenTtlMs,
    });
  }
  return input.rawToken;
}

async function suppressDelivery(
  ctx: MutationCtx,
  deliveryId: Id<"notificationDeliveries">,
  reason: NotificationSuppressionReason,
  nowMs: number,
): Promise<void> {
  await ctx.db.patch(deliveryId, {
    status: "suppressed",
    suppressionReason: reason,
    retryable: false,
    nextAttemptAt: undefined,
    leaseExpiresAt: undefined,
    lastError: undefined,
    updatedAt: nowMs,
  });
}

async function reclaimStuckSendingDeliveries(ctx: MutationCtx, nowMs: number): Promise<void> {
  const stuck = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_status_and_lease_expires_at", (q) =>
      q.eq("status", "sending").lte("leaseExpiresAt", nowMs),
    )
    .take(COMMUNITY_NOTIFICATION_LIMITS.deliveryBatchSize);

  for (const delivery of stuck) {
    const canRetry = delivery.attemptCount < delivery.maxAttempts;
    if (canRetry) {
      const delay = computeNotificationRetryDelayMs(delivery.attemptCount);
      await ctx.db.patch(convexId(delivery), {
        status: "retry_scheduled",
        retryable: true,
        nextAttemptAt: nowMs + delay,
        leaseExpiresAt: undefined,
        lastError: "Delivery attempt timed out before completion",
        updatedAt: nowMs,
      });
      await ctx.scheduler.runAfter(delay, internal.notificationActions.deliverDueBatch, {});
    } else {
      await ctx.db.patch(convexId(delivery), {
        status: "failed",
        retryable: true,
        nextAttemptAt: undefined,
        leaseExpiresAt: undefined,
        lastError: "Delivery attempt timed out before completion",
        updatedAt: nowMs,
      });
    }
  }
}

// Atomically claims ONE due delivery immediately before its send after rechecking live
// consent, suspension, visibility, self-notification suppression, and verified email status.
// Preserves the complete provider payload (including deterministic unsubscribe tokens) across
// retries so provider Idempotency-Key reconciliation never fails with 409 payload mismatch.
export const claimNextDelivery = internalMutation({
  args: {
    reclaimStuck: v.optional(v.boolean()),
    maxScan: v.optional(v.number()),
  },
  returns: v.object({
    claimed: v.union(v.null(), claimedDeliveryDispatchValidator),
    hasMoreDue: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    if (args.reclaimStuck) {
      await reclaimStuckSendingDeliveries(ctx, now);
    }

    const scanLimit = Math.min(
      Math.max(1, Math.trunc(args.maxScan ?? COMMUNITY_NOTIFICATION_LIMITS.deliveryBatchSize)),
      COMMUNITY_NOTIFICATION_LIMITS.deliveryBatchSize,
    );

    const [dueQueued, dueRetry] = await Promise.all([
      ctx.db
        .query("notificationDeliveries")
        .withIndex("by_status_and_next_attempt_at", (q) =>
          q.eq("status", "queued").lte("nextAttemptAt", now),
        )
        .order("asc")
        .take(scanLimit + 1),
      ctx.db
        .query("notificationDeliveries")
        .withIndex("by_status_and_next_attempt_at", (q) =>
          q.eq("status", "retry_scheduled").lte("nextAttemptAt", now),
        )
        .order("asc")
        .take(scanLimit + 1),
    ]);

    const combined = [...dueQueued, ...dueRetry];
    combined.sort((a, b) => (a.nextAttemptAt ?? a.createdAt) - (b.nextAttemptAt ?? b.createdAt));
    const hasOverflow = combined.length > scanLimit;
    const candidates = combined.slice(0, scanLimit);
    const config = readCommunityAuthConfig();

    for (let index = 0; index < candidates.length; index += 1) {
      const delivery = candidates[index];
      if (!delivery) continue;
      const deliveryId = convexId(delivery);
      const event = await ctx.db.get(delivery.eventId);
      if (!event) {
        await suppressDelivery(ctx, deliveryId, "content_unavailable", now);
        continue;
      }

      if (delivery.recipientAuthUserId === event.actorAuthUserId) {
        await suppressDelivery(ctx, deliveryId, "self_action", now);
        continue;
      }

      const [board, resolvedItem, comment] = await Promise.all([
        ctx.db.get(delivery.boardId),
        resolveCanonicalFeedbackItemById(ctx, delivery.feedbackItemId),
        event.commentId ? ctx.db.get(event.commentId) : Promise.resolve(null),
      ]);
      const item = resolvedItem?.canonicalItem ?? null;

      if (!board || !item || !isFeedbackItemPublished(board, item)) {
        await suppressDelivery(ctx, deliveryId, "content_unavailable", now);
        continue;
      }

      if (event.eventKind === "comment_created") {
        if (!comment || getCommentVisibility(comment) !== "public" || isCommentWithdrawn(comment)) {
          await suppressDelivery(ctx, deliveryId, "content_unavailable", now);
          continue;
        }
      }

      const canonicalItemId = convexId(item);
      const [participant, ownerRoles, boardSuspension, subscription, optOut, preferences] =
        await Promise.all([
          ctx.db
            .query("participants")
            .withIndex("by_auth_user_id", (q) => q.eq("authUserId", delivery.recipientAuthUserId))
            .unique(),
          ctx.db
            .query("installationRoles")
            .withIndex("by_auth_user_id", (q) => q.eq("authUserId", delivery.recipientAuthUserId))
            .collect(),
          ctx.db
            .query("boardSuspensions")
            .withIndex("by_board_and_user", (q) =>
              q.eq("boardId", delivery.boardId).eq("authUserId", delivery.recipientAuthUserId),
            )
            .unique(),
          ctx.db
            .query("feedbackSubscriptions")
            .withIndex("by_item_and_user", (q) =>
              q
                .eq("feedbackItemId", canonicalItemId)
                .eq("authUserId", delivery.recipientAuthUserId),
            )
            .unique(),
          ctx.db
            .query("feedbackSubscriptionOptOuts")
            .withIndex("by_item_and_user", (q) =>
              q
                .eq("feedbackItemId", canonicalItemId)
                .eq("authUserId", delivery.recipientAuthUserId),
            )
            .unique(),
          loadEffectivePreferences(ctx, delivery.recipientAuthUserId),
        ]);

      let hasActiveSubscription = subscription !== null && optOut === null;
      if (!hasActiveSubscription && optOut === null) {
        const activeSourceIds = await getActiveMergeSourceIds(ctx, canonicalItemId);
        for (const sourceId of activeSourceIds) {
          const srcSub = await ctx.db
            .query("feedbackSubscriptions")
            .withIndex("by_item_and_user", (q) =>
              q.eq("feedbackItemId", sourceId).eq("authUserId", delivery.recipientAuthUserId),
            )
            .unique();
          if (srcSub) {
            hasActiveSubscription = true;
            break;
          }
        }
      }

      if (participant?.suspendedAt !== undefined) {
        await suppressDelivery(ctx, deliveryId, "account_suspended", now);
        continue;
      }
      const isOwner = ownerRoles.some((role) => role.role === "owner");
      if (!isOwner && boardSuspension !== null) {
        await suppressDelivery(ctx, deliveryId, "board_suspended", now);
        continue;
      }
      if (!hasActiveSubscription) {
        await suppressDelivery(ctx, deliveryId, "unsubscribed", now);
        continue;
      }
      if (!isPreferenceEnabledForKind(preferences, event.eventKind)) {
        await suppressDelivery(ctx, deliveryId, "preferences_disabled", now);
        continue;
      }

      const authUserRaw: unknown = await ctx.runQuery(components.betterAuth.adapter.findOne, {
        model: "user",
        where: [{ field: "_id", value: delivery.recipientAuthUserId }],
      });
      const parsedUser = betterAuthRecipientSchema.safeParse(authUserRaw);
      if (!parsedUser.success || !parsedUser.data || !parsedUser.data.email.trim()) {
        await suppressDelivery(ctx, deliveryId, "missing_email", now);
        continue;
      }
      if (!parsedUser.data.emailVerified) {
        await suppressDelivery(ctx, deliveryId, "email_unverified", now);
        continue;
      }

      const baseIdempotencyKey = delivery.idempotencyKey.replace(/-r\d+$/, "");
      const [rawRequestToken, rawAllToken] = await Promise.all([
        deriveDeterministicUnsubscribeToken(config.secret, baseIdempotencyKey, "request"),
        deriveDeterministicUnsubscribeToken(config.secret, baseIdempotencyKey, "all_activity"),
      ]);
      const [requestUnsubscribeToken, allUnsubscribeToken] = await Promise.all([
        ensureScopedUnsubscribeToken(ctx, {
          rawToken: rawRequestToken,
          authUserId: delivery.recipientAuthUserId,
          scope: "request",
          boardId: convexId(board),
          feedbackItemId: convexId(item),
          nowMs: now,
        }),
        ensureScopedUnsubscribeToken(ctx, {
          rawToken: rawAllToken,
          authUserId: delivery.recipientAuthUserId,
          scope: "all_activity",
          nowMs: now,
        }),
      ]);

      const nextAttemptCount = delivery.attemptCount + 1;
      const liveSummary =
        event.eventKind === "comment_created" && comment
          ? buildSafeNotificationSummary(comment.body)
          : event.summaryExcerpt;
      const frozenSummary = delivery.summaryExcerpt ?? liveSummary;

      const baseDispatch: ClaimedDeliveryDispatch = {
        deliveryId,
        attemptCount: nextAttemptCount,
        idempotencyKey: delivery.idempotencyKey,
        eventKind: event.eventKind,
        recipientEmail: parsedUser.data.email.trim(),
        boardSlug: board.slug,
        boardName: board.name,
        itemSlug: item.slug,
        itemTitle: item.title,
        ...(event.commentId !== undefined ? { commentId: event.commentId } : {}),
        actorDisplayName: event.actorDisplayName,
        summaryExcerpt: frozenSummary,
        ...(event.fromStatus !== undefined ? { fromStatus: event.fromStatus } : {}),
        ...(event.toStatus !== undefined ? { toStatus: event.toStatus } : {}),
        ...(event.releaseTag !== undefined ? { releaseTag: event.releaseTag } : {}),
        requestUnsubscribeToken,
        allUnsubscribeToken,
      };

      const rendered = buildNotificationEmailMessage(baseDispatch, {
        siteUrl: config.siteUrl,
        convexSiteUrl: config.convexSiteUrl,
      });
      const payloadHash = await sha256Hex(
        JSON.stringify({
          to: rendered.to,
          subject: rendered.subject,
          text: rendered.text,
          headers: rendered.headers ?? null,
        }),
      );
      const effectiveIdempotencyKey =
        delivery.lastPayloadHash !== undefined && delivery.lastPayloadHash !== payloadHash
          ? `${baseIdempotencyKey}-r${nextAttemptCount}`
          : delivery.idempotencyKey;

      await ctx.db.patch(deliveryId, {
        status: "sending",
        attemptCount: nextAttemptCount,
        idempotencyKey: effectiveIdempotencyKey,
        summaryExcerpt: frozenSummary,
        lastPayloadHash: payloadHash,
        lastAttemptAt: now,
        leaseExpiresAt: now + COMMUNITY_NOTIFICATION_LIMITS.sendingLeaseMs,
        updatedAt: now,
      });

      return {
        claimed: {
          ...baseDispatch,
          idempotencyKey: effectiveIdempotencyKey,
        },
        hasMoreDue: index + 1 < candidates.length || hasOverflow,
      };
    }

    return { claimed: null, hasMoreDue: hasOverflow };
  },
});

export const recordDeliveryOutcome = internalMutation({
  args: {
    deliveryId: v.id("notificationDeliveries"),
    attemptCount: v.number(),
    outcome: v.union(v.literal("sent"), v.literal("failed")),
    errorMessage: v.optional(v.string()),
    httpStatus: v.optional(v.number()),
    retryable: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const delivery = await ctx.db.get(args.deliveryId);
    if (!delivery || delivery.status !== "sending" || delivery.attemptCount !== args.attemptCount) {
      return null;
    }

    if (args.outcome === "sent") {
      await ctx.db.patch(args.deliveryId, {
        status: "sent",
        sentAt: now,
        retryable: false,
        nextAttemptAt: undefined,
        leaseExpiresAt: undefined,
        lastError: undefined,
        lastHttpStatus: undefined,
        updatedAt: now,
      });
      return null;
    }

    const safeError = redactSensitiveText(args.errorMessage ?? "Email delivery failed").slice(
      0,
      240,
    );
    const isRetryable = args.retryable !== false;
    if (isRetryable && delivery.attemptCount < delivery.maxAttempts) {
      const delay = computeNotificationRetryDelayMs(delivery.attemptCount);
      await ctx.db.patch(args.deliveryId, {
        status: "retry_scheduled",
        retryable: true,
        nextAttemptAt: now + delay,
        leaseExpiresAt: undefined,
        lastError: safeError,
        ...(args.httpStatus !== undefined ? { lastHttpStatus: args.httpStatus } : {}),
        updatedAt: now,
      });
      await ctx.scheduler.runAfter(delay, internal.notificationActions.deliverDueBatch, {});
    } else {
      await ctx.db.patch(args.deliveryId, {
        status: "failed",
        retryable: isRetryable,
        nextAttemptAt: undefined,
        leaseExpiresAt: undefined,
        lastError: safeError,
        ...(args.httpStatus !== undefined ? { lastHttpStatus: args.httpStatus } : {}),
        updatedAt: now,
      });
    }
    return null;
  },
});

export const sweepNotificationPipeline = internalMutation({
  args: {},
  returns: v.object({
    prunedTokens: v.number(),
    scheduledFanouts: v.number(),
    scheduledDeliveries: v.boolean(),
  }),
  handler: async (ctx) => {
    const now = Date.now();
    const expiredTokens = await ctx.db
      .query("notificationUnsubscribeTokens")
      .withIndex("by_expires_at", (q) => q.lte("expiresAt", now))
      .take(COMMUNITY_NOTIFICATION_LIMITS.cleanupBatchSize);
    for (const token of expiredTokens) {
      await ctx.db.delete(convexId(token));
    }

    const pendingEvents = await ctx.db
      .query("notificationEvents")
      .withIndex("by_fanout_status_and_created_at", (q) => q.eq("fanoutStatus", "pending"))
      .take(10);
    for (const event of pendingEvents) {
      await ctx.scheduler.runAfter(0, internal.notifications.processEventFanoutBatch, {
        eventId: convexId(event),
      });
    }

    await reclaimStuckSendingDeliveries(ctx, now);

    const [dueQueued, dueRetry] = await Promise.all([
      ctx.db
        .query("notificationDeliveries")
        .withIndex("by_status_and_next_attempt_at", (q) =>
          q.eq("status", "queued").lte("nextAttemptAt", now),
        )
        .take(1),
      ctx.db
        .query("notificationDeliveries")
        .withIndex("by_status_and_next_attempt_at", (q) =>
          q.eq("status", "retry_scheduled").lte("nextAttemptAt", now),
        )
        .take(1),
    ]);

    const scheduledDeliveries = dueQueued.length > 0 || dueRetry.length > 0;
    if (scheduledDeliveries) {
      await ctx.scheduler.runAfter(0, internal.notificationActions.deliverDueBatch, {});
    }

    return {
      prunedTokens: expiredTokens.length,
      scheduledFanouts: pendingEvents.length,
      scheduledDeliveries,
    };
  },
});

// Public query: returns only the signed-in viewer's own follow status for a request.
// Never exposes follower counts or other subscribers.
export const getItemSubscription = query({
  args: {
    boardSlug: v.string(),
    itemSlug: v.string(),
  },
  returns: v.object({
    following: v.boolean(),
    canFollow: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const actor = await resolveActor(ctx);
    const normalizedBoardSlug = args.boardSlug.trim().toLowerCase();
    const normalizedItemSlug = args.itemSlug.trim();
    const board = await ctx.db
      .query("boards")
      .withIndex("by_slug", (q) => q.eq("slug", normalizedBoardSlug))
      .unique();
    if (!board) {
      return { following: false, canFollow: false };
    }
    const resolved = await resolveCanonicalFeedbackItemBySlug(ctx, board, normalizedItemSlug);
    if (!resolved || !canReadFeedbackItem(actor, board, resolved.canonicalItem)) {
      return { following: false, canFollow: false };
    }
    const item = resolved.canonicalItem;
    if (!actor.authenticated) {
      return { following: false, canFollow: false };
    }
    const boardId = convexId(board);
    const itemId = resolved.canonicalItemId;
    const [existing, optOut, activeSourceIds] = await Promise.all([
      ctx.db
        .query("feedbackSubscriptions")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", itemId).eq("authUserId", actor.authUserId),
        )
        .unique(),
      ctx.db
        .query("feedbackSubscriptionOptOuts")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", itemId).eq("authUserId", actor.authUserId),
        )
        .unique(),
      getActiveMergeSourceIds(ctx, itemId),
    ]);
    let following = existing !== null && optOut === null;
    if (!following && optOut === null && activeSourceIds.length > 0) {
      for (const sourceId of activeSourceIds) {
        const srcSub = await ctx.db
          .query("feedbackSubscriptions")
          .withIndex("by_item_and_user", (q) =>
            q.eq("feedbackItemId", sourceId).eq("authUserId", actor.authUserId),
          )
          .unique();
        if (srcSub) {
          following = true;
          break;
        }
      }
    }
    const canFollow =
      !actor.suspended &&
      !isActorSuspendedOnBoard(actor, boardId) &&
      isFeedbackItemPublished(board, item);
    return {
      following,
      canFollow,
    };
  },
});

// Explicit follow / unfollow mutation. Voting never calls this.
export const setFollowing = mutation({
  args: {
    boardId: v.string(),
    feedbackItemId: v.string(),
    following: v.boolean(),
  },
  returns: v.object({
    boardId: v.string(),
    feedbackItemId: v.string(),
    following: v.boolean(),
    changed: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);
    const board = await resolveExistingBoard(ctx, args.boardId);
    const boardId = convexId(board);

    const resolved = await resolveCanonicalFeedbackItemForBoard(ctx, board, args.feedbackItemId);
    if (!resolved) {
      throw communityError("not_found", "Request not found.");
    }
    const item = resolved.canonicalItem;
    const canonicalItemId = resolved.canonicalItemId;

    const [existing, existingOptOut, activeSourceIds] = await Promise.all([
      ctx.db
        .query("feedbackSubscriptions")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", canonicalItemId).eq("authUserId", actor.authUserId),
        )
        .unique(),
      ctx.db
        .query("feedbackSubscriptionOptOuts")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", canonicalItemId).eq("authUserId", actor.authUserId),
        )
        .unique(),
      getActiveMergeSourceIds(ctx, canonicalItemId),
    ]);

    const sourceSubs: Doc<"feedbackSubscriptions">[] = [];
    for (const sourceId of activeSourceIds) {
      const srcSub = await ctx.db
        .query("feedbackSubscriptions")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", sourceId).eq("authUserId", actor.authUserId),
        )
        .unique();
      if (srcSub) sourceSubs.push(srcSub);
    }

    if (!args.following) {
      const hadAnySub = existing !== null || sourceSubs.length > 0;
      if (!hadAnySub && existingOptOut) {
        return {
          boardId,
          feedbackItemId: canonicalItemId,
          following: false,
          changed: false,
        };
      }
      await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });
      if (existing) {
        await ctx.db.delete(convexId(existing));
      }
      for (const srcSub of sourceSubs) {
        await ctx.db.delete(convexId(srcSub));
      }
      if (existingOptOut) {
        await ctx.db.patch(convexId(existingOptOut), { optedOutAt: now });
      } else {
        await ctx.db.insert("feedbackSubscriptionOptOuts", {
          boardId,
          feedbackItemId: canonicalItemId,
          authUserId: actor.authUserId,
          optedOutAt: now,
        });
      }
      return {
        boardId,
        feedbackItemId: canonicalItemId,
        following: false,
        changed: hadAnySub,
      };
    }

    assertNotSuspendedOnBoard(actor, boardId);
    if (!isFeedbackItemPublished(board, item)) {
      if (canManageBoard(actor, boardId) && item.visibility !== "removed") {
        throw communityError("participation_disabled", "Cannot follow an unpublished request.");
      }
      throw communityError("not_found", "Request not found.");
    }

    if (existing && !existingOptOut && sourceSubs.length === 0) {
      return {
        boardId,
        feedbackItemId: canonicalItemId,
        following: true,
        changed: false,
      };
    }

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });
    await ensureParticipantRecord(ctx, actor, now);

    if (existingOptOut) {
      await ctx.db.delete(convexId(existingOptOut));
    }
    for (const srcSub of sourceSubs) {
      await ctx.db.delete(convexId(srcSub));
    }

    if (!existing) {
      const currentSubs = await ctx.db
        .query("feedbackSubscriptions")
        .withIndex("by_user_and_created_at", (q) => q.eq("authUserId", actor.authUserId))
        .take(COMMUNITY_NOTIFICATION_LIMITS.maxSubscriptionsPerAccount);
      if (currentSubs.length >= COMMUNITY_NOTIFICATION_LIMITS.maxSubscriptionsPerAccount) {
        throw communityError(
          "subscription_limit_reached",
          "Your account has reached the maximum number of followed requests.",
          { scope: "account" },
        );
      }

      await ctx.db.insert("feedbackSubscriptions", {
        boardId,
        feedbackItemId: canonicalItemId,
        authUserId: actor.authUserId,
        createdAt: now,
        updatedAt: now,
      });
    }

    const existingPrefs = await ctx.db
      .query("notificationPreferences")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", actor.authUserId))
      .unique();
    if (!existingPrefs) {
      await ctx.db.insert("notificationPreferences", {
        authUserId: actor.authUserId,
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        updatedAt: now,
      });
    }

    return {
      boardId,
      feedbackItemId: canonicalItemId,
      following: true,
      changed: !existing,
    };
  },
});

export const listMySubscriptions = query({
  args: {
    boardSlug: v.optional(v.string()),
    q: v.optional(v.string()),
    limit: v.optional(v.number()),
    beforeCreatedAt: v.optional(v.number()),
    beforeCreationTime: v.optional(v.number()),
    beforeId: v.optional(v.string()),
  },
  returns: listSubscriptionsResultValidator,
  handler: async (ctx, args) => {
    const actor = await requireAuthenticatedActor(ctx);
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_NOTIFICATION_LIMITS.maxListLimit,
          })
        : COMMUNITY_NOTIFICATION_LIMITS.defaultListLimit;
    const filterBoardSlug = args.boardSlug?.trim().toLowerCase() || undefined;
    const normalizedSearch = args.q ? normalizeSearchQuery(args.q) : "";
    const searchTokens = tokenizeSearchText(normalizedSearch);

    let cursorCreationTime = args.beforeCreationTime;
    if (cursorCreationTime === undefined && args.beforeId !== undefined) {
      const normalizedBeforeId = ctx.db.normalizeId("feedbackSubscriptions", args.beforeId);
      const cursorDoc = normalizedBeforeId ? await ctx.db.get(normalizedBeforeId) : null;
      cursorCreationTime = cursorDoc ? convexCreationTime(cursorDoc) : undefined;
    }

    const allUserSubs = await ctx.db
      .query("feedbackSubscriptions")
      .withIndex("by_user_and_created_at", (q) => q.eq("authUserId", actor.authUserId))
      .order("desc")
      .take(COMMUNITY_NOTIFICATION_LIMITS.maxSubscriptionsPerAccount);

    const boardIds = new Set(allUserSubs.map((sub) => sub.boardId));
    const boardDocs = await Promise.all([...boardIds].map((id) => ctx.db.get(id)));
    const boardMap = new Map<string, Doc<"boards">>();
    for (const board of boardDocs) {
      if (board) boardMap.set(convexId(board), board);
    }

    const availableBoards = new Map<string, { id: string; slug: string; name: string }>();
    const matched: {
      readonly sub: Doc<"feedbackSubscriptions">;
      readonly board: Doc<"boards">;
      readonly item: Doc<"feedbackItems">;
    }[] = [];

    const seenCanonicalIds = new Set<string>();
    for (const sub of allUserSubs) {
      const board = boardMap.get(sub.boardId);
      if (!board) continue;
      const resolved = await resolveCanonicalFeedbackItemById(ctx, sub.feedbackItemId);
      const item = resolved?.canonicalItem ?? null;
      if (!item || !canReadFeedbackItem(actor, board, item)) continue;
      const canonicalId = convexId(item);
      if (seenCanonicalIds.has(canonicalId)) continue;
      const optOut = await ctx.db
        .query("feedbackSubscriptionOptOuts")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", canonicalId).eq("authUserId", actor.authUserId),
        )
        .unique();
      if (optOut) continue;
      seenCanonicalIds.add(canonicalId);
      const bId = convexId(board);
      if (!availableBoards.has(bId)) {
        availableBoards.set(bId, { id: bId, slug: board.slug, name: board.name });
      }
      if (filterBoardSlug && board.slug !== filterBoardSlug) continue;
      if (searchTokens.length > 0) {
        const haystack = `${item.title} ${item.category} ${board.name} ${board.slug}`.toLowerCase();
        if (!searchTokens.every((token) => haystack.includes(token))) continue;
      }
      if (
        !isBeforeDescendingCursor(
          sub,
          convexId(sub),
          args.beforeCreatedAt,
          cursorCreationTime,
          args.beforeId,
        )
      ) {
        continue;
      }
      matched.push({ sub, board, item });
    }

    const hasMore = matched.length > limit;
    const page = matched.slice(0, limit);
    const last = page[page.length - 1];

    const sortedBoards = [...availableBoards.values()];
    sortedBoards.sort((a, b) => a.name.localeCompare(b.name));

    return {
      subscriptions: page.map(({ sub, board, item }) => ({
        id: convexId(sub),
        boardId: convexId(board),
        boardSlug: board.slug,
        boardName: board.name,
        ...(board.brandMarkUrl !== undefined ? { boardBrandMarkUrl: board.brandMarkUrl } : {}),
        ...(board.accentColor !== undefined ? { boardAccentColor: board.accentColor } : {}),
        feedbackItemId: convexId(item),
        itemSlug: item.slug,
        itemTitle: item.title,
        itemKind: item.kind ?? ("feature" as const),
        itemStatus: item.status,
        itemCategory: item.category,
        commentCount: item.commentCount,
        followedAt: sub.createdAt,
      })),
      boards: sortedBoards,
      hasMore,
      ...(hasMore && last
        ? {
            nextBeforeCreatedAt: last.sub.createdAt,
            nextBeforeCreationTime: convexCreationTime(last.sub),
            nextBeforeId: convexId(last.sub),
          }
        : {}),
    };
  },
});

export const getPreferences = query({
  args: {},
  returns: notificationPreferencesValidator,
  handler: async (ctx) => {
    const actor = await requireAuthenticatedActor(ctx);
    const prefs = await loadEffectivePreferences(ctx, actor.authUserId);
    return {
      ...prefs,
      mailConfigured: readCommunityAuthConfig().mailAdapter !== null,
    };
  },
});

export const updatePreferences = mutation({
  args: {
    emailEnabled: v.optional(v.boolean()),
    newReplyEnabled: v.optional(v.boolean()),
    statusChangeEnabled: v.optional(v.boolean()),
    releasePublishedEnabled: v.optional(v.boolean()),
  },
  returns: notificationPreferencesValidator,
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });
    await ensureParticipantRecord(ctx, actor, now);

    const existing = await ctx.db
      .query("notificationPreferences")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", actor.authUserId))
      .unique();

    const next = {
      emailEnabled:
        args.emailEnabled ??
        existing?.emailEnabled ??
        DEFAULT_NOTIFICATION_PREFERENCES.emailEnabled,
      newReplyEnabled:
        args.newReplyEnabled ??
        existing?.newReplyEnabled ??
        DEFAULT_NOTIFICATION_PREFERENCES.newReplyEnabled,
      statusChangeEnabled:
        args.statusChangeEnabled ??
        existing?.statusChangeEnabled ??
        DEFAULT_NOTIFICATION_PREFERENCES.statusChangeEnabled,
      releasePublishedEnabled:
        args.releasePublishedEnabled ??
        existing?.releasePublishedEnabled ??
        DEFAULT_NOTIFICATION_PREFERENCES.releasePublishedEnabled,
      updatedAt: now,
    };

    if (existing) {
      await ctx.db.patch(convexId(existing), next);
    } else {
      await ctx.db.insert("notificationPreferences", {
        authUserId: actor.authUserId,
        ...next,
      });
    }

    return {
      ...next,
      mailConfigured: readCommunityAuthConfig().mailAdapter !== null,
    };
  },
});

// Public unauthenticated token inspection: reveals only safe public scope information,
// never exposes email addresses, handles, user IDs, hidden items, or session state.
export const inspectUnsubscribeToken = query({
  args: {
    token: v.string(),
  },
  returns: v.object({
    status: v.union(
      v.literal("valid"),
      v.literal("already_used"),
      v.literal("expired"),
      v.literal("invalid"),
    ),
    scope: v.optional(notificationUnsubscribeScopeValidator),
    boardSlug: v.optional(v.string()),
    boardName: v.optional(v.string()),
    itemSlug: v.optional(v.string()),
    itemTitle: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    const trimmed = args.token.trim();
    if (trimmed.length < 16 || trimmed.length > 256) {
      return { status: "invalid" as const };
    }
    const tokenHash = await hashUnsubscribeToken(trimmed);
    const record = await ctx.db
      .query("notificationUnsubscribeTokens")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    if (!record) {
      return { status: "invalid" as const };
    }
    if (record.expiresAt <= Date.now()) {
      return { status: "expired" as const };
    }

    let boardSlug: string | undefined;
    let boardName: string | undefined;
    let itemSlug: string | undefined;
    let itemTitle: string | undefined;

    let canonicalItemId: Id<"feedbackItems"> | undefined;
    if (record.scope === "request" && record.boardId && record.feedbackItemId) {
      const [board, resolved] = await Promise.all([
        ctx.db.get(record.boardId),
        resolveCanonicalFeedbackItemById(ctx, record.feedbackItemId),
      ]);
      const item = resolved?.canonicalItem ?? null;
      if (item) {
        canonicalItemId = convexId(item);
      }
      if (board && item && isFeedbackItemPublished(board, item)) {
        boardSlug = board.slug;
        boardName = board.name;
        itemSlug = item.slug;
        itemTitle = item.title;
      }
    }

    let stillActiveConsent = false;
    if (record.scope === "request" && record.feedbackItemId) {
      const targetItemId = canonicalItemId ?? record.feedbackItemId;
      const [existingSub, optOut] = await Promise.all([
        ctx.db
          .query("feedbackSubscriptions")
          .withIndex("by_item_and_user", (q) =>
            q.eq("feedbackItemId", targetItemId).eq("authUserId", record.authUserId),
          )
          .unique(),
        ctx.db
          .query("feedbackSubscriptionOptOuts")
          .withIndex("by_item_and_user", (q) =>
            q.eq("feedbackItemId", targetItemId).eq("authUserId", record.authUserId),
          )
          .unique(),
      ]);
      stillActiveConsent = existingSub !== null && optOut === null;
    } else if (record.scope === "all_activity") {
      const prefs = await loadEffectivePreferences(ctx, record.authUserId);
      stillActiveConsent = prefs.emailEnabled;
    }

    return {
      status:
        record.redeemedAt !== undefined && !stillActiveConsent
          ? ("already_used" as const)
          : ("valid" as const),
      scope: record.scope,
      ...(boardSlug !== undefined ? { boardSlug } : {}),
      ...(boardName !== undefined ? { boardName } : {}),
      ...(itemSlug !== undefined ? { itemSlug } : {}),
      ...(itemTitle !== undefined ? { itemTitle } : {}),
    };
  },
});

async function redeemUnsubscribeTokenCore(ctx: MutationCtx, rawToken: string) {
  const now = Date.now();
  const trimmed = rawToken.trim();
  if (trimmed.length < 16 || trimmed.length > 256) {
    throw communityError("unsubscribe_token_invalid", "This unsubscribe link is invalid.");
  }

  const tokenHash = await hashUnsubscribeToken(trimmed);
  const record = await ctx.db
    .query("notificationUnsubscribeTokens")
    .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
    .unique();
  if (!record) {
    throw communityError("unsubscribe_token_invalid", "This unsubscribe link is invalid.");
  }

  await enforceSlidingRateLimits(
    ctx,
    [
      {
        scope: "account",
        bucketKey: `unsubscribe:token:${tokenHash.slice(0, 24)}`,
        maxRequests: COMMUNITY_NOTIFICATION_LIMITS.unsubscribeRateLimitMax,
        windowMs: COMMUNITY_NOTIFICATION_LIMITS.unsubscribeRateLimitWindowMs,
      },
    ],
    { nowMs: now },
  );

  if (record.expiresAt <= now) {
    throw communityError("unsubscribe_token_expired", "This unsubscribe link has expired.");
  }

  let alreadyUnsubscribed = record.redeemedAt !== undefined;
  let boardSlug: string | undefined;
  let boardName: string | undefined;
  let itemSlug: string | undefined;
  let itemTitle: string | undefined;

  if (record.scope === "request" && record.feedbackItemId) {
    const resolved = await resolveCanonicalFeedbackItemById(ctx, record.feedbackItemId);
    const canonicalItem = resolved?.canonicalItem ?? null;
    const targetItemId = resolved?.canonicalItemId ?? record.feedbackItemId;
    const activeSourceIds = await getActiveMergeSourceIds(ctx, targetItemId);
    const candidateItemIds = [
      ...new Set([targetItemId, record.feedbackItemId, ...activeSourceIds]),
    ];

    let deletedAny = false;
    for (const candidateId of candidateItemIds) {
      const existingSub = await ctx.db
        .query("feedbackSubscriptions")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", candidateId).eq("authUserId", record.authUserId),
        )
        .unique();
      if (existingSub) {
        await ctx.db.delete(convexId(existingSub));
        deletedAny = true;
      }
    }

    if (record.boardId) {
      const existingOptOut = await ctx.db
        .query("feedbackSubscriptionOptOuts")
        .withIndex("by_item_and_user", (q) =>
          q.eq("feedbackItemId", targetItemId).eq("authUserId", record.authUserId),
        )
        .unique();
      if (existingOptOut) {
        await ctx.db.patch(convexId(existingOptOut), { optedOutAt: now });
      } else {
        await ctx.db.insert("feedbackSubscriptionOptOuts", {
          boardId: record.boardId,
          feedbackItemId: targetItemId,
          authUserId: record.authUserId,
          optedOutAt: now,
        });
      }
    }

    alreadyUnsubscribed = !deletedAny;
    if (record.boardId) {
      const board = await ctx.db.get(record.boardId);
      if (board && canonicalItem && isFeedbackItemPublished(board, canonicalItem)) {
        boardSlug = board.slug;
        boardName = board.name;
        itemSlug = canonicalItem.slug;
        itemTitle = canonicalItem.title;
      }
    }
  } else if (record.scope === "all_activity") {
    const existingPrefs = await ctx.db
      .query("notificationPreferences")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", record.authUserId))
      .unique();
    if (existingPrefs) {
      alreadyUnsubscribed = !existingPrefs.emailEnabled;
      if (existingPrefs.emailEnabled) {
        await ctx.db.patch(convexId(existingPrefs), {
          emailEnabled: false,
          updatedAt: now,
        });
      }
    } else {
      alreadyUnsubscribed = false;
      await ctx.db.insert("notificationPreferences", {
        authUserId: record.authUserId,
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        emailEnabled: false,
        updatedAt: now,
      });
    }
  }

  if (record.redeemedAt === undefined || !alreadyUnsubscribed) {
    await ctx.db.patch(convexId(record), { redeemedAt: now });
  }

  return {
    ok: true as const,
    scope: record.scope,
    alreadyUnsubscribed,
    ...(boardSlug !== undefined ? { boardSlug } : {}),
    ...(boardName !== undefined ? { boardName } : {}),
    ...(itemSlug !== undefined ? { itemSlug } : {}),
    ...(itemTitle !== undefined ? { itemTitle } : {}),
  };
}

// Public scoped unsubscribe mutation: grants zero session or account access.
export const redeemUnsubscribeToken = mutation({
  args: {
    token: v.string(),
  },
  returns: v.object({
    ok: v.literal(true),
    scope: notificationUnsubscribeScopeValidator,
    alreadyUnsubscribed: v.boolean(),
    boardSlug: v.optional(v.string()),
    boardName: v.optional(v.string()),
    itemSlug: v.optional(v.string()),
    itemTitle: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    return await redeemUnsubscribeTokenCore(ctx, args.token);
  },
});

export const redeemUnsubscribeTokenInternal = internalMutation({
  args: {
    token: v.string(),
  },
  returns: v.object({
    ok: v.literal(true),
    scope: notificationUnsubscribeScopeValidator,
    alreadyUnsubscribed: v.boolean(),
    boardSlug: v.optional(v.string()),
    boardName: v.optional(v.string()),
    itemSlug: v.optional(v.string()),
    itemTitle: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    return await redeemUnsubscribeTokenCore(ctx, args.token);
  },
});

// RFC 8058 one-click unsubscribe HTTP POST endpoint. Never sets cookies or creates a session.
export const handleOneClickUnsubscribe = httpAction(async (ctx, request) => {
  const url = new URL(request.url);
  let token = url.searchParams.get("token")?.trim() ?? "";
  if (!token) {
    try {
      const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("application/x-www-form-urlencoded")) {
        const params = new URLSearchParams(await request.text());
        token = params.get("token")?.trim() ?? "";
      }
    } catch {
      token = "";
    }
  }

  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };

  if (!token) {
    return new Response(JSON.stringify({ ok: false, code: "unsubscribe_token_invalid" }), {
      status: 400,
      headers,
    });
  }

  try {
    const result = await ctx.runMutation(internal.notifications.redeemUnsubscribeTokenInternal, {
      token,
    });
    return new Response(
      JSON.stringify({
        ok: true,
        scope: result.scope,
        alreadyUnsubscribed: result.alreadyUnsubscribed,
      }),
      { status: 200, headers },
    );
  } catch (error) {
    const rawData: unknown = error && typeof error === "object" ? Reflect.get(error, "data") : null;
    const code =
      rawData && typeof rawData === "object" && typeof Reflect.get(rawData, "code") === "string"
        ? String(Reflect.get(rawData, "code"))
        : "unsubscribe_token_invalid";
    const status = code === "unsubscribe_token_expired" ? 410 : code === "rate_limited" ? 429 : 400;
    return new Response(JSON.stringify({ ok: false, code }), { status, headers });
  }
});

// Operator-only notification delivery log & counts.
// Enforces owner/board-maintainer scoping and NEVER exposes recipient emails or private user IDs.
export const listOperatorDeliveries = query({
  args: {
    boardId: v.optional(v.string()),
    boardSlug: v.optional(v.string()),
    status: v.optional(notificationDeliveryStatusValidator),
    eventKind: v.optional(notificationEventKindValidator),
    limit: v.optional(v.number()),
    beforeCreatedAt: v.optional(v.number()),
    beforeCreationTime: v.optional(v.number()),
    beforeId: v.optional(v.string()),
  },
  returns: listOperatorDeliveriesResultValidator,
  handler: async (ctx, args) => {
    const actor = await requireRestrictedViewer(ctx);
    const limit =
      args.limit !== undefined
        ? validateRateLimitNumber(args.limit, {
            field: "limit",
            min: 1,
            max: COMMUNITY_NOTIFICATION_LIMITS.maxListLimit,
          })
        : COMMUNITY_NOTIFICATION_LIMITS.defaultListLimit;

    let cursorCreationTime = args.beforeCreationTime;
    if (cursorCreationTime === undefined && args.beforeId !== undefined) {
      const normalizedBeforeId = ctx.db.normalizeId("notificationDeliveries", args.beforeId);
      const cursorDoc = normalizedBeforeId ? await ctx.db.get(normalizedBeforeId) : null;
      cursorCreationTime = cursorDoc ? convexCreationTime(cursorDoc) : undefined;
    }

    let targetBoards: Doc<"boards">[];
    if (args.boardId !== undefined) {
      const board = await resolveExistingBoard(ctx, args.boardId);
      if (!canManageBoard(actor, convexId(board))) {
        throw communityError("forbidden", "You do not have access to this board's deliveries.");
      }
      targetBoards = [board];
    } else if (args.boardSlug !== undefined && args.boardSlug.trim().length > 0) {
      const slug = args.boardSlug.trim().toLowerCase();
      const board = await ctx.db
        .query("boards")
        .withIndex("by_slug", (q) => q.eq("slug", slug))
        .unique();
      if (!board) {
        if (!actor.isOwner) {
          throw communityError("forbidden", "You do not have access to this board's deliveries.");
        }
        throw communityError("not_found", "Board not found.");
      }
      if (!canManageBoard(actor, convexId(board))) {
        throw communityError("forbidden", "You do not have access to this board's deliveries.");
      }
      targetBoards = [board];
    } else {
      const allBoards = await ctx.db.query("boards").take(100);
      targetBoards = actor.isOwner
        ? allBoards
        : allBoards.filter((board) => actor.maintainerBoardIds.has(convexId(board)));
    }

    const counts: Record<NotificationDeliveryStatus, number> = {
      queued: 0,
      sending: 0,
      sent: 0,
      retry_scheduled: 0,
      failed: 0,
      suppressed: 0,
    };

    const perBoardLists: Doc<"notificationDeliveries">[][] = [];
    for (const board of targetBoards) {
      const boardId = convexId(board);
      const recentForCounts = await ctx.db
        .query("notificationDeliveries")
        .withIndex("by_board_and_created_at", (q) => q.eq("boardId", boardId))
        .order("desc")
        .take(200);
      for (const row of recentForCounts) {
        counts[row.status] += 1;
      }

      const stream =
        args.status !== undefined
          ? ctx.db
              .query("notificationDeliveries")
              .withIndex("by_board_status_and_created_at", (q) => {
                const scoped = q.eq("boardId", boardId).eq("status", args.status!);
                if (args.beforeCreatedAt === undefined) return scoped;
                return args.beforeId !== undefined
                  ? scoped.lte("createdAt", args.beforeCreatedAt)
                  : scoped.lt("createdAt", args.beforeCreatedAt);
              })
              .order("desc")
          : ctx.db
              .query("notificationDeliveries")
              .withIndex("by_board_and_created_at", (q) => {
                const scoped = q.eq("boardId", boardId);
                if (args.beforeCreatedAt === undefined) return scoped;
                return args.beforeId !== undefined
                  ? scoped.lte("createdAt", args.beforeCreatedAt)
                  : scoped.lt("createdAt", args.beforeCreatedAt);
              })
              .order("desc");

      const boardMatched: Doc<"notificationDeliveries">[] = [];
      for await (const row of stream) {
        if (args.eventKind && row.eventKind !== args.eventKind) continue;
        if (
          !isBeforeDescendingCursor(
            row,
            convexId(row),
            args.beforeCreatedAt,
            cursorCreationTime,
            args.beforeId,
          )
        ) {
          continue;
        }
        boardMatched.push(row);
        if (boardMatched.length >= limit + 1) break;
      }
      perBoardLists.push(boardMatched);
    }

    const merged = mergeDescendingByIndexOrder(perBoardLists, limit + 1);
    const hasMore = merged.length > limit;
    const page = merged.slice(0, limit);
    const last = page[page.length - 1];

    return {
      mailConfigured: readCommunityAuthConfig().mailAdapter !== null,
      counts,
      entries: page.map((row) => ({
        id: convexId(row),
        eventKind: row.eventKind,
        boardId: row.boardId,
        boardSlug: row.boardSlug,
        boardName: row.boardName,
        feedbackItemId: row.feedbackItemId,
        itemSlug: row.itemSlug,
        itemTitle: row.itemTitle,
        ...(row.commentId !== undefined ? { commentId: row.commentId } : {}),
        status: row.status,
        ...(row.suppressionReason !== undefined
          ? { suppressionReason: row.suppressionReason }
          : {}),
        attemptCount: row.attemptCount,
        maxAttempts: row.maxAttempts,
        retryable: row.retryable,
        ...(row.nextAttemptAt !== undefined ? { nextAttemptAt: row.nextAttemptAt } : {}),
        ...(row.lastAttemptAt !== undefined ? { lastAttemptAt: row.lastAttemptAt } : {}),
        ...(row.sentAt !== undefined ? { sentAt: row.sentAt } : {}),
        ...(row.lastError !== undefined ? { lastError: row.lastError } : {}),
        ...(row.lastHttpStatus !== undefined ? { lastHttpStatus: row.lastHttpStatus } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
      hasMore,
      ...(hasMore && last
        ? {
            nextBeforeCreatedAt: last.createdAt,
            nextBeforeCreationTime: convexCreationTime(last),
            nextBeforeId: convexId(last),
          }
        : {}),
    };
  },
});

export const retryDelivery = mutation({
  args: {
    deliveryId: v.string(),
  },
  returns: v.object({
    id: v.string(),
    status: notificationDeliveryStatusValidator,
    attemptCount: v.number(),
    maxAttempts: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireRestrictedViewer(ctx);
    const deliveryId = ctx.db.normalizeId("notificationDeliveries", args.deliveryId);
    const delivery = deliveryId ? await ctx.db.get(deliveryId) : null;
    if (!delivery) {
      throw communityError("not_found", "Delivery record not found.");
    }
    if (!canManageBoard(actor, delivery.boardId)) {
      throw communityError("forbidden", "You do not have access to retry this delivery.");
    }
    const board = await ctx.db.get(delivery.boardId);
    await enforceWriteRateLimit(ctx, { actor, board: board ?? undefined, nowMs: now });

    if (
      (delivery.status !== "failed" && delivery.status !== "retry_scheduled") ||
      !delivery.retryable
    ) {
      throw communityError(
        "delivery_not_retryable",
        "Only retryable failed or scheduled deliveries can be retried.",
      );
    }

    const nextMaxAttempts = Math.max(delivery.maxAttempts, delivery.attemptCount + 1);
    await ctx.db.patch(convexId(delivery), {
      status: "queued",
      maxAttempts: nextMaxAttempts,
      nextAttemptAt: now,
      leaseExpiresAt: undefined,
      updatedAt: now,
    });

    await recordAuditLog(ctx, {
      action: "notification.delivery_retry",
      actor,
      boardId: delivery.boardId,
      boardSlug: delivery.boardSlug,
      boardName: delivery.boardName,
      summary: `Queued retry for notification delivery on ${delivery.boardName}`,
      metadata: {
        deliveryId: convexId(delivery),
        eventKind: delivery.eventKind,
      },
      nowMs: now,
    });

    await ctx.scheduler.runAfter(0, internal.notificationActions.deliverDueBatch, {});

    return {
      id: convexId(delivery),
      status: "queued" as const,
      attemptCount: delivery.attemptCount,
      maxAttempts: nextMaxAttempts,
    };
  },
});
