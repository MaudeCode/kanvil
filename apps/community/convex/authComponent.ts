import { createClient, type AuthFunctions } from "@convex-dev/better-auth";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import {
  convexId,
  generatePublicHandle,
  sanitizeAvatarUrl,
  sanitizePublicDisplayName,
} from "./participantsHelpers";

const authFunctions: AuthFunctions = internal.auth;

export const authComponent = createClient<DataModel>(components.betterAuth, {
  authFunctions,
  triggers: {
    user: {
      onCreate: async (ctx, doc) => {
        const authUserId = convexId(doc);
        const existing = await ctx.db
          .query("participants")
          .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
          .unique();
        if (existing) return;
        const avatarUrl = sanitizeAvatarUrl(doc.image);
        const now = Date.now();
        await ctx.db.insert("participants", {
          authUserId,
          handle: generatePublicHandle(),
          displayName: sanitizePublicDisplayName(doc.name),
          ...(avatarUrl ? { avatarUrl } : {}),
          emailCodeEnabled: false,
          createdAt: now,
          updatedAt: now,
        });
      },
    },
  },
});
