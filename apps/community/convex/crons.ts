import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "expire due trending feedback votes",
  { minutes: 15 },
  internal.portal.expireDueTrendingVotes,
  {},
);

export default crons;
