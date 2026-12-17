import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Minimal Community portal metadata. Empty on a fresh installation: no sample users or seeded boards.
export default defineSchema({
  portal: defineTable({
    name: v.string(),
  }),
});
