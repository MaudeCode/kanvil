import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { COMMUNITY_ATTACHMENT_LIMITS, COMMUNITY_NOTIFICATION_LIMITS } from "./policy";

const crons = cronJobs();

crons.interval(
  "expire due trending feedback votes",
  { minutes: 15 },
  internal.portal.expireDueTrendingVotes,
  {},
);

crons.interval(
  "reclaim expired staged uploads and orphaned attachments",
  { minutes: COMMUNITY_ATTACHMENT_LIMITS.cleanupCronIntervalMinutes },
  internal.attachments.reclaimExpiredAndOrphaned,
  {},
);

crons.interval(
  "sweep pending notification fanout, retries, and expired unsubscribe tokens",
  { minutes: COMMUNITY_NOTIFICATION_LIMITS.cronSweepIntervalMinutes },
  internal.notifications.sweepNotificationPipeline,
  {},
);

export default crons;
