import { v } from "convex/values";
import { z } from "zod";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation } from "./_generated/server";
import { readCommunityAuthConfig } from "./authEnv";
import {
  generatePublicHandle,
  sanitizeAvatarUrl,
  sanitizePublicDisplayName,
} from "./participantsHelpers";
import { redactLogValue, redactSensitiveText } from "./redaction";

export const OAUTH_ONLY_NOTICE_SUBJECT = "Sign in to Kanvil Community";
export const OAUTH_ONLY_NOTICE_TEXT =
  "Your Kanvil Community account signs in with a connected provider (GitHub or Google). Sign in with that provider and enable email links in Account settings if you want to use email sign-in.";

const MAX_AUTH_EMAIL_RETRY_ATTEMPTS = 5;
const MAX_AUTH_EMAIL_BACKOFF_MS = 5 * 60_000;

function clampAuthEmailRetry(
  retryAttempts: number | undefined,
  initialBackoffMs: number | undefined,
) {
  return {
    maxAttempts: Math.max(
      1,
      Math.min(MAX_AUTH_EMAIL_RETRY_ATTEMPTS, Math.floor(retryAttempts ?? 1) || 1),
    ),
    initialBackoffMs: Math.max(
      1_000,
      Math.min(MAX_AUTH_EMAIL_BACKOFF_MS, Math.floor(initialBackoffMs ?? 30_000) || 30_000),
    ),
  };
}

const createParticipantProfileSchema = z.object({
  email: z.string().min(1),
  displayName: z.string().optional(),
  avatarUrl: z.string().optional(),
  emailLinkEnabled: z.boolean().default(false),
  providerId: z.enum(["github", "google"]).optional(),
});

// Creates the app-owned participant document atomically inside Convex Auth's sign-up transaction.
export const createParticipantUser = internalMutation({
  args: {
    method: v.object({
      name: v.string(),
      profile: v.any(),
    }),
  },
  returns: v.id("participants"),
  handler: async (ctx, args): Promise<Id<"participants">> => {
    const parsed = createParticipantProfileSchema.safeParse(args.method.profile);
    if (!parsed.success) {
      throw new Error("Invalid participant registration profile");
    }
    const now = Date.now();
    const normalizedEmail = parsed.data.email.trim().toLowerCase().normalize("NFC");
    const avatarUrl = sanitizeAvatarUrl(parsed.data.avatarUrl);
    const linkedProviders = parsed.data.providerId
      ? [{ providerId: parsed.data.providerId, linkedAt: now }]
      : [];
    const id = await ctx.db.insert("participants", {
      authUserId: "",
      handle: generatePublicHandle(),
      displayName: sanitizePublicDisplayName(parsed.data.displayName),
      ...(avatarUrl ? { avatarUrl } : {}),
      privateEmail: normalizedEmail,
      emailVerified: true,
      emailLinkEnabled: parsed.data.emailLinkEnabled,
      linkedProviders,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.patch(id, { authUserId: String(id) });
    return id;
  },
});

// Bridges `@convex-dev/auth`'s email component sender handle onto Community's replaceable
// mail adapter without requiring a separate `@convex-dev/resend` component installation.
export const sendAuthEmail = internalMutation({
  args: {
    options: v.object({
      apiKey: v.string(),
      testMode: v.boolean(),
      initialBackoffMs: v.number(),
      retryAttempts: v.number(),
    }),
    from: v.string(),
    to: v.array(v.string()),
    subject: v.string(),
    text: v.optional(v.string()),
    html: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    const recipient = args.to[0] ?? "";
    // OAuth-only accounts pass OAUTH_ONLY_NOTICE_SUBJECT so we consume the normal email-challenge
    // rate limits while stripping the non-redeemable magic-link URL before sending.
    const text =
      args.subject === OAUTH_ONLY_NOTICE_SUBJECT
        ? OAUTH_ONLY_NOTICE_TEXT
        : (args.text ?? args.html ?? "");
    const { maxAttempts, initialBackoffMs } = clampAuthEmailRetry(
      args.options.retryAttempts,
      args.options.initialBackoffMs,
    );
    await ctx.scheduler.runAfter(0, internal.authMail.deliverAuthEmail, {
      to: recipient,
      subject: args.subject,
      text,
      attempt: 1,
      maxAttempts,
      initialBackoffMs,
    });
    return `community_auth_email_${Date.now()}`;
  },
});

export const deliverAuthEmail = internalAction({
  args: {
    to: v.string(),
    subject: v.string(),
    text: v.string(),
    attempt: v.optional(v.number()),
    maxAttempts: v.optional(v.number()),
    initialBackoffMs: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const config = readCommunityAuthConfig();
    if (!config.mailAdapter) {
      return null;
    }
    const attempt = args.attempt ?? 1;
    const { maxAttempts, initialBackoffMs } = clampAuthEmailRetry(
      args.maxAttempts,
      args.initialBackoffMs,
    );
    try {
      await config.mailAdapter.send({
        to: args.to,
        subject: args.subject,
        text: args.text,
      });
    } catch (error) {
      console.error(
        `[community-auth] ${redactSensitiveText(`Auth email delivery attempt ${attempt}/${maxAttempts} failed`)}`,
        redactLogValue(error),
      );
      if (attempt < maxAttempts) {
        const delayMs = Math.min(MAX_AUTH_EMAIL_BACKOFF_MS, initialBackoffMs * 2 ** (attempt - 1));
        await ctx.scheduler.runAfter(delayMs, internal.authMail.deliverAuthEmail, {
          to: args.to,
          subject: args.subject,
          text: args.text,
          attempt: attempt + 1,
          maxAttempts,
          initialBackoffMs,
        });
      }
    }
    return null;
  },
});
