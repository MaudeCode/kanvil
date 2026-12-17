import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { readCommunityAuthConfig } from "./authEnv";
import type { FeedbackStatus } from "./exampleContent";
import { CommunityMailDeliveryError, type CommunityMailMessage } from "./mail";
import type { ClaimedDeliveryDispatch } from "./notifications";
import { COMMUNITY_NOTIFICATIONS_BASE_PATH } from "./policy";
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

export const deliverDueBatch = internalAction({
  args: {
    limit: v.optional(v.number()),
  },
  returns: v.object({
    attempted: v.number(),
    sent: v.number(),
    failed: v.number(),
  }),
  handler: async (ctx, args) => {
    const batchArgs = args.limit !== undefined ? { limit: args.limit } : {};
    const claimedResult: {
      readonly claimed: ClaimedDeliveryDispatch[];
      readonly hasMoreDue: boolean;
    } = await ctx.runMutation(internal.notifications.claimDeliveryBatch, batchArgs);

    const config = readCommunityAuthConfig();
    let sent = 0;
    let failed = 0;

    for (const dispatch of claimedResult.claimed) {
      if (!config.mailAdapter) {
        failed += 1;
        await ctx.runMutation(internal.notifications.recordDeliveryOutcome, {
          deliveryId: dispatch.deliveryId,
          attemptCount: dispatch.attemptCount,
          outcome: "failed",
          retryable: true,
          errorMessage: "Email delivery transport is not configured",
        });
        continue;
      }

      const message = buildNotificationEmailMessage(dispatch, {
        siteUrl: config.siteUrl,
        convexSiteUrl: config.convexSiteUrl,
      });

      try {
        await config.mailAdapter.send(message);
        sent += 1;
        await ctx.runMutation(internal.notifications.recordDeliveryOutcome, {
          deliveryId: dispatch.deliveryId,
          attemptCount: dispatch.attemptCount,
          outcome: "sent",
        });
      } catch (error) {
        failed += 1;
        if (error instanceof CommunityMailDeliveryError) {
          await ctx.runMutation(internal.notifications.recordDeliveryOutcome, {
            deliveryId: dispatch.deliveryId,
            attemptCount: dispatch.attemptCount,
            outcome: "failed",
            retryable: error.retryable,
            ...(error.status !== undefined ? { httpStatus: error.status } : {}),
            errorMessage: error.message,
          });
        } else {
          await ctx.runMutation(internal.notifications.recordDeliveryOutcome, {
            deliveryId: dispatch.deliveryId,
            attemptCount: dispatch.attemptCount,
            outcome: "failed",
            retryable: true,
            errorMessage: redactSensitiveText(
              error instanceof Error ? error.message : String(error),
            ),
          });
        }
      }
    }

    if (claimedResult.hasMoreDue) {
      await ctx.scheduler.runAfter(0, internal.notificationActions.deliverDueBatch, batchArgs);
    }

    return {
      attempted: claimedResult.claimed.length,
      sent,
      failed,
    };
  },
});
