import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { readCommunityAuthConfig } from "./authEnv";
import { CommunityMailDeliveryError } from "./mail";
import { buildNotificationEmailMessage, type ClaimedDeliveryDispatch } from "./notifications";
import { COMMUNITY_NOTIFICATION_LIMITS } from "./policy";
import { redactSensitiveText } from "./redaction";

export { buildNotificationEmailMessage };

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
    const batchLimit = Math.min(
      Math.max(1, Math.trunc(args.limit ?? COMMUNITY_NOTIFICATION_LIMITS.deliveryBatchSize)),
      COMMUNITY_NOTIFICATION_LIMITS.deliveryBatchSize,
    );
    const batchArgs = args.limit !== undefined ? { limit: args.limit } : {};
    const config = readCommunityAuthConfig();

    let attempted = 0;
    let sent = 0;
    let failed = 0;
    let hasMoreDue = false;

    for (let index = 0; index < batchLimit; index += 1) {
      // Claim one due delivery right before its provider request so its lease only covers
      // this single send attempt and cannot expire while waiting behind earlier slow sends.
      const step: {
        readonly claimed: ClaimedDeliveryDispatch | null;
        readonly hasMoreDue: boolean;
      } = await ctx.runMutation(internal.notifications.claimNextDelivery, {
        reclaimStuck: index === 0,
      });
      hasMoreDue = step.hasMoreDue;
      const dispatch = step.claimed;
      if (!dispatch) {
        break;
      }

      attempted += 1;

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

    if (hasMoreDue) {
      await ctx.scheduler.runAfter(0, internal.notificationActions.deliverDueBatch, batchArgs);
    }

    return {
      attempted,
      sent,
      failed,
    };
  },
});
