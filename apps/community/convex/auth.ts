import { setupConvexAuth } from "@convex-dev/auth/server";
import { createFunctionHandle } from "convex/server";
import { v } from "convex/values";
import { z } from "zod";
import { components, internal } from "./_generated/api";
import type { MutationCtx } from "./_generated/server";
import { mutation, query } from "./_generated/server";
import {
  readCommunityAuthConfig,
  validateCommunityRedirectUrl,
  type CommunitySocialProviderId,
} from "./authEnv";
import { OAUTH_ONLY_NOTICE_SUBJECT, OAUTH_ONLY_NOTICE_TEXT } from "./authMail";
import {
  enforceWriteRateLimit,
  ensureParticipantRecord,
  getBootstrapAvailability,
  requireAuthenticatedActor,
  resolveActor,
  sha256Hex,
} from "./authz";
import {
  convexId,
  publicParticipantValidator,
  toPublicParticipant,
  type PublicParticipant,
} from "./participantsHelpers";
import { communityError } from "./policy";

export const COMMUNITY_PASSKEY_MAX_NAME_LENGTH = 80;
export const COMMUNITY_MAX_PASSKEYS_PER_USER = 20;

const EMAIL_MAGIC_LINK_PURPOSE = "community/emailMagicLink/signIn";
const EMAIL_MAGIC_LINK_OAUTH_NOTICE_PURPOSE = "community/emailMagicLink/oauthOnlyNotice";
const EMAIL_MAGIC_LINK_TTL_MS = 10 * 60 * 1000;
const OAUTH_LINK_REQUEST_TTL_MS = 10 * 60 * 1000;
const PASSKEY_SIGN_IN_PURPOSE = "community/passkey/signIn";
const PASSKEY_TIMEOUT_MS = 9 * 60 * 1000;
const PASSKEY_SUPPORTED_ALGORITHMS = [-7, -257] as const;

const SESSION_TTL = {
  accessTokenTtlSeconds: 60,
  refreshInactivityTimeoutSeconds: 30 * 24 * 60 * 60,
  sessionMaxLifetimeSeconds: 30 * 24 * 60 * 60,
} as const;

const auth = setupConvexAuth({
  component: components.auth,
  usersTable: "participants",
  ...SESSION_TTL,
});

export const { signOut, refreshSession, isAuthenticated } = auth;

const tokenBundleValidator = v.object({
  accessToken: v.string(),
  refreshToken: v.string(),
  refreshTokenExpiresAt: v.number(),
  userId: v.string(),
});

const oauthErrorCodeValidator = v.union(
  v.literal("INVALID_CODE"),
  v.literal("EMAIL_NOT_VERIFIED"),
  v.literal("ACCOUNT_NOT_LINKED"),
  v.literal("ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER"),
  v.literal("ACCOUNT_SUSPENDED"),
  v.literal("UNAUTHORIZED"),
  v.literal("PROVIDER_NOT_CONFIGURED"),
);

const oauthCompleteResultValidator = v.union(
  v.object({
    status: v.literal("complete"),
    tokens: tokenBundleValidator,
  }),
  v.object({
    status: v.literal("error"),
    userError: v.object({ error: oauthErrorCodeValidator }),
  }),
);

const oauthLinkCompleteResultValidator = v.union(
  v.object({
    status: v.literal("complete"),
  }),
  v.object({
    status: v.literal("error"),
    userError: v.object({ error: oauthErrorCodeValidator }),
  }),
);

const passkeyDescriptorValidator = v.object({
  id: v.string(),
  type: v.literal("public-key"),
  transports: v.optional(v.array(v.string())),
});

const passkeyRequestOptionsValidator = v.object({
  challenge: v.string(),
  timeout: v.number(),
  rpId: v.string(),
  allowCredentials: v.array(passkeyDescriptorValidator),
  userVerification: v.literal("required"),
});

const passkeyCreationOptionsValidator = v.object({
  rp: v.object({ id: v.string(), name: v.string() }),
  user: v.object({ id: v.string(), name: v.string(), displayName: v.string() }),
  challenge: v.string(),
  pubKeyCredParams: v.array(
    v.object({
      type: v.literal("public-key"),
      alg: v.number(),
    }),
  ),
  timeout: v.number(),
  excludeCredentials: v.array(passkeyDescriptorValidator),
  authenticatorSelection: v.object({
    residentKey: v.literal("required"),
    requireResidentKey: v.literal(true),
    userVerification: v.literal("required"),
  }),
  attestation: v.literal("none"),
  extensions: v.object({}),
});

const passkeyRegistrationResponseValidator = v.object({
  id: v.string(),
  rawId: v.string(),
  type: v.literal("public-key"),
  response: v.object({
    clientDataJSON: v.string(),
    attestationObject: v.string(),
    transports: v.optional(v.array(v.string())),
  }),
  clientExtensionResults: v.object({}),
});

const passkeyAuthenticationResponseValidator = v.object({
  id: v.string(),
  rawId: v.string(),
  type: v.literal("public-key"),
  response: v.object({
    clientDataJSON: v.string(),
    authenticatorData: v.string(),
    signature: v.string(),
    userHandle: v.optional(v.string()),
  }),
  clientExtensionResults: v.object({}),
});

const githubPayloadSchema = z.object({
  userInfoResponses: z.object({
    user: z.object({
      id: z.union([z.number(), z.string()]),
      login: z.string().min(1),
      name: z.string().nullish(),
      email: z.string().nullish(),
      avatar_url: z.string().nullish(),
    }),
    emails: z
      .array(
        z.object({
          email: z.string(),
          primary: z.boolean().optional(),
          verified: z.boolean().optional(),
        }),
      )
      .optional(),
  }),
});

const googlePayloadSchema = z.object({
  claims: z.object({
    sub: z.string().min(1),
    email: z.string().optional(),
    email_verified: z.boolean().optional(),
    name: z.string().optional(),
    picture: z.string().optional(),
  }),
});

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function generateRandomToken(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64UrlEncode(new Uint8Array(digest));
}

// Mirrors `@convex-dev/auth` 2.1.0 `lib/oauth/crypto.ts` (pinned exact in apps/community/package.json).
// Verified end-to-end against the real component callback route in `auth.test.ts`.
export async function decryptOAuthTicketPayload(
  ticketCode: string,
  encrypted: string,
): Promise<string> {
  const keyBytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`convex-auth-ticket-payload:${ticketCode}`),
  );
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const combined = base64UrlDecode(encrypted);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: combined.slice(0, 12) },
    key,
    combined.slice(12),
  );
  return new TextDecoder().decode(plaintext);
}

function normalizeEmailAddress(email: string): string {
  return email.trim().toLowerCase().normalize("NFC");
}

function requireConfiguredAuth() {
  const config = readCommunityAuthConfig();
  if (!config.siteUrlConfigured) {
    throw new Error("COMMUNITY_SITE_URL must be configured as an exact http or https origin");
  }
  // Fail closed when COMMUNITY_AUTH_SECRET is unset because notification unsubscribe links require it.
  if (!config.secretConfigured) {
    throw new Error("COMMUNITY_AUTH_SECRET must be at least 32 characters");
  }
  return config;
}

function resolvePasskeyRpAndOrigins(config: ReturnType<typeof requireConfiguredAuth>) {
  const rpId = new URL(config.siteUrl).hostname;
  const allowedOrigins = config.trustedOrigins.filter((origin) => {
    try {
      const host = new URL(origin).hostname;
      return host === rpId || host.endsWith(`.${rpId}`);
    } catch {
      return false;
    }
  });
  return {
    rpId,
    rpName: "Kanvil Community",
    expectedOrigin: allowedOrigins.length > 0 ? allowedOrigins : [config.siteUrl],
  };
}

async function buildEmailSenderConfig(config: ReturnType<typeof requireConfiguredAuth>): Promise<{
  kind: "resend";
  sendEmailHandle: string;
  from: string;
  apiKey: string;
  initialBackoffMs: number;
  retryAttempts: number;
}> {
  if (!config.methods.emailLink || !config.resendApiKey || !config.emailFrom) {
    throw communityError("email_links_unavailable", "Email sign-in links are not enabled.");
  }
  const sendEmailHandle = await createFunctionHandle(internal.authMail.sendAuthEmail);
  return {
    kind: "resend",
    sendEmailHandle,
    from: config.emailFrom,
    apiKey: config.resendApiKey,
    initialBackoffMs: 30_000,
    retryAttempts: 5,
  };
}

async function startOAuthFlow(
  ctx: MutationCtx,
  provider: CommunitySocialProviderId,
  redirectTo: string,
  requireSession: boolean,
): Promise<{ redirect: string; state: string }> {
  const config = requireConfiguredAuth();
  if ((provider === "github" && !config.github) || (provider === "google" && !config.google)) {
    throw communityError("provider_not_configured", "This sign-in method is not enabled.");
  }
  let linkingAuthUserId: string | null = null;
  if (requireSession) {
    const actor = await requireAuthenticatedActor(ctx);
    linkingAuthUserId = actor.authUserId;
  }
  const safeRedirect = validateCommunityRedirectUrl(
    redirectTo,
    config.siteUrl,
    config.trustedOrigins,
  );
  if (!safeRedirect) {
    throw communityError("invalid_redirect", "Redirect target is not allowed.");
  }
  const state = generateRandomToken();
  const stateHash = await sha256Hex(state);
  const codeVerifier = generateRandomToken();
  const requestArgs = {
    stateHash,
    redirectTo: safeRedirect,
    codeVerifier,
  };
  if (linkingAuthUserId !== null) {
    const now = Date.now();
    // Opportunistically prune expired link-binding rows before inserting the new one.
    const expiredLinks = await ctx.db
      .query("oauthLinkRequests")
      .withIndex("by_expires_at", (q) => q.lt("expiresAt", now))
      .take(25);
    for (const row of expiredLinks) {
      await ctx.db.delete(convexId(row));
    }
    await ctx.db.insert("oauthLinkRequests", {
      stateHash,
      authUserId: linkingAuthUserId,
      provider,
      expiresAt: now + OAUTH_LINK_REQUEST_TTL_MS,
    });
  }

  const component = provider === "github" ? components.authGithub : components.authGoogle;
  const { clientId, callbackUrl } = await ctx.runMutation(
    component.provider["_internal_dangerous_createAuthorizationRequest"],
    requestArgs,
  );
  const endpoint =
    provider === "github"
      ? "https://github.com/login/oauth/authorize"
      : "https://accounts.google.com/o/oauth2/v2/auth";
  const scopes = provider === "github" ? "read:user user:email" : "openid email profile";

  const url = new URL(endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", callbackUrl);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", await sha256Base64Url(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", scopes);
  return { redirect: url.toString(), state };
}

interface NormalizedSocialIdentity {
  readonly id: string;
  readonly email: string | undefined;
  readonly emailVerified: boolean;
  readonly displayName: string | undefined;
  readonly avatarUrl: string | undefined;
}

async function claimAndNormalizeOAuthTicket(
  ctx: MutationCtx,
  provider: CommunitySocialProviderId,
  args: { code: string; state: string },
): Promise<NormalizedSocialIdentity | null> {
  const component = provider === "github" ? components.authGithub : components.authGoogle;
  const ticket = await ctx.runMutation(component.provider.claimTicket, {
    ticketCodeHash: await sha256Hex(args.code),
    stateHash: await sha256Hex(args.state),
  });
  if (!ticket) return null;
  const decrypted = await decryptOAuthTicketPayload(args.code, ticket.encryptedPayload);
  const rawPayload: unknown = JSON.parse(decrypted);

  if (provider === "github") {
    const parsed = githubPayloadSchema.parse(rawPayload);
    const { user, emails = [] } = parsed.userInfoResponses;
    const verifiedEntry =
      emails.find((entry) => entry.primary && entry.verified) ??
      emails.find((entry) => entry.verified);
    return {
      id: String(user.id),
      email: verifiedEntry?.email ?? user.email ?? undefined,
      emailVerified: verifiedEntry !== undefined,
      displayName: user.name ?? user.login,
      avatarUrl: user.avatar_url ?? undefined,
    };
  }

  const parsed = googlePayloadSchema.parse(rawPayload);
  return {
    id: parsed.claims.sub,
    email: parsed.claims.email,
    emailVerified: parsed.claims.email_verified === true,
    displayName: parsed.claims.name,
    avatarUrl: parsed.claims.picture,
  };
}

interface TokenBundle {
  accessToken: string;
  refreshToken: string;
  refreshTokenExpiresAt: number;
  userId: string;
}

type OAuthErrorCode =
  | "INVALID_CODE"
  | "EMAIL_NOT_VERIFIED"
  | "ACCOUNT_NOT_LINKED"
  | "ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER"
  | "ACCOUNT_SUSPENDED"
  | "UNAUTHORIZED"
  | "PROVIDER_NOT_CONFIGURED";

type OAuthCompleteResult =
  | { status: "complete"; tokens: TokenBundle }
  | { status: "error"; userError: { error: OAuthErrorCode } };

type MagicLinkCompleteResult =
  | { status: "complete"; tokens: TokenBundle }
  | { status: "error"; userError: { error: "INVALID_CHALLENGE" } | { error: "INCORRECT_CODE" } };

async function completeOAuthSignIn(
  ctx: MutationCtx,
  provider: CommunitySocialProviderId,
  args: { code: string; state: string },
): Promise<OAuthCompleteResult> {
  const config = requireConfiguredAuth();
  if ((provider === "github" && !config.github) || (provider === "google" && !config.google)) {
    return { status: "error" as const, userError: { error: "PROVIDER_NOT_CONFIGURED" as const } };
  }
  const identity = await claimAndNormalizeOAuthTicket(ctx, provider, args);
  if (!identity) {
    return { status: "error" as const, userError: { error: "INVALID_CODE" as const } };
  }

  const component = provider === "github" ? components.authGithub : components.authGoogle;
  const componentPath = provider === "github" ? "authGithub" : "authGoogle";
  const existingUserId = await ctx.runQuery(component.provider.getUserIdByAccount, {
    providerAccountId: identity.id,
  });

  if (existingUserId !== null) {
    const tokens = await ctx.runMutation(components.auth.public["_internal_dangerous_signIn"], {
      claims: { method: provider, profile: { id: identity.id } },
      componentPath,
      userId: existingUserId,
      ...SESSION_TTL,
    });
    return { status: "complete" as const, tokens };
  }

  // New sign-ups require a verified email; returning linked users already signed in above.
  if (!identity.email || !identity.emailVerified) {
    return { status: "error" as const, userError: { error: "EMAIL_NOT_VERIFIED" as const } };
  }

  // Enforce explicit linking: never silently merge into an existing account sharing this email.
  const normalizedEmail = normalizeEmailAddress(identity.email);
  const existingByEmail = await ctx.db
    .query("participants")
    .withIndex("by_private_email", (q) => q.eq("privateEmail", normalizedEmail))
    .unique();
  if (existingByEmail) {
    return { status: "error" as const, userError: { error: "ACCOUNT_NOT_LINKED" as const } };
  }

  const createUserHandle = await createFunctionHandle(internal.authMail.createParticipantUser);
  const tokens = await ctx.runMutation(components.auth.public["_internal_dangerous_signUp"], {
    claims: {
      method: provider,
      profile: {
        email: normalizedEmail,
        ...(identity.displayName ? { displayName: identity.displayName } : {}),
        ...(identity.avatarUrl ? { avatarUrl: identity.avatarUrl } : {}),
        emailLinkEnabled: false,
        providerId: provider,
      },
    },
    componentPath,
    createUserHandle,
    ...SESSION_TTL,
  });
  await ctx.runMutation(component.provider["_internal_dangerous_createAccount"], {
    providerAccountId: identity.id,
    userId: tokens.userId,
  });
  return { status: "complete" as const, tokens };
}

async function completeOAuthLink(
  ctx: MutationCtx,
  provider: CommunitySocialProviderId,
  args: { code: string; state: string },
) {
  const config = requireConfiguredAuth();
  if ((provider === "github" && !config.github) || (provider === "google" && !config.google)) {
    return { status: "error" as const, userError: { error: "PROVIDER_NOT_CONFIGURED" as const } };
  }
  const actor = await resolveActor(ctx);
  if (!actor.authenticated) {
    return { status: "error" as const, userError: { error: "UNAUTHORIZED" as const } };
  }
  if (actor.suspended) {
    return { status: "error" as const, userError: { error: "ACCOUNT_SUSPENDED" as const } };
  }

  const now = Date.now();
  const stateHash = await sha256Hex(args.state);
  const linkRequest = await ctx.db
    .query("oauthLinkRequests")
    .withIndex("by_state_hash", (q) => q.eq("stateHash", stateHash))
    .unique();
  if (!linkRequest || linkRequest.provider !== provider || linkRequest.expiresAt <= now) {
    if (linkRequest) {
      await ctx.db.delete(convexId(linkRequest));
    }
    return { status: "error" as const, userError: { error: "INVALID_CODE" as const } };
  }
  if (linkRequest.authUserId !== actor.authUserId) {
    await ctx.db.delete(convexId(linkRequest));
    return { status: "error" as const, userError: { error: "UNAUTHORIZED" as const } };
  }
  await ctx.db.delete(convexId(linkRequest));

  const identity = await claimAndNormalizeOAuthTicket(ctx, provider, args);
  if (!identity) {
    return { status: "error" as const, userError: { error: "INVALID_CODE" as const } };
  }
  // Explicit linking requires a verified email; returning sign-in trusts the already-linked account.
  if (!identity.email || !identity.emailVerified) {
    return { status: "error" as const, userError: { error: "EMAIL_NOT_VERIFIED" as const } };
  }

  const component = provider === "github" ? components.authGithub : components.authGoogle;
  const existingOwner = await ctx.runQuery(component.provider.getUserIdByAccount, {
    providerAccountId: identity.id,
  });
  if (existingOwner !== null && existingOwner !== actor.authUserId) {
    return {
      status: "error" as const,
      userError: { error: "ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER" as const },
    };
  }

  if (existingOwner === null) {
    await ctx.runMutation(component.provider["_internal_dangerous_createAccount"], {
      providerAccountId: identity.id,
      userId: actor.authUserId,
    });
  }
  const participant = await ensureParticipantRecord(ctx, actor, now);
  const currentLinks = participant.linkedProviders ?? [];
  if (!currentLinks.some((entry) => entry.providerId === provider)) {
    await ctx.db.patch(convexId(participant), {
      linkedProviders: [...currentLinks, { providerId: provider, linkedAt: now }],
      updatedAt: now,
    });
  }
  return { status: "complete" as const };
}

export const startSignInWithGithub = mutation({
  args: { redirectTo: v.string() },
  returns: v.object({ redirect: v.string(), state: v.string() }),
  handler: async (ctx, args) => await startOAuthFlow(ctx, "github", args.redirectTo, false),
});

export const completeSignInWithGithub = mutation({
  args: { code: v.string(), state: v.string() },
  returns: oauthCompleteResultValidator,
  handler: async (ctx, args) => await completeOAuthSignIn(ctx, "github", args),
});

export const startLinkWithGithub = mutation({
  args: { redirectTo: v.string() },
  returns: v.object({ redirect: v.string(), state: v.string() }),
  handler: async (ctx, args) => await startOAuthFlow(ctx, "github", args.redirectTo, true),
});

export const completeLinkWithGithub = mutation({
  args: { code: v.string(), state: v.string() },
  returns: oauthLinkCompleteResultValidator,
  handler: async (ctx, args) => await completeOAuthLink(ctx, "github", args),
});

export const startSignInWithGoogle = mutation({
  args: { redirectTo: v.string() },
  returns: v.object({ redirect: v.string(), state: v.string() }),
  handler: async (ctx, args) => await startOAuthFlow(ctx, "google", args.redirectTo, false),
});

export const completeSignInWithGoogle = mutation({
  args: { code: v.string(), state: v.string() },
  returns: oauthCompleteResultValidator,
  handler: async (ctx, args) => await completeOAuthSignIn(ctx, "google", args),
});

export const startLinkWithGoogle = mutation({
  args: { redirectTo: v.string() },
  returns: v.object({ redirect: v.string(), state: v.string() }),
  handler: async (ctx, args) => await startOAuthFlow(ctx, "google", args.redirectTo, true),
});

export const completeLinkWithGoogle = mutation({
  args: { code: v.string(), state: v.string() },
  returns: oauthLinkCompleteResultValidator,
  handler: async (ctx, args) => await completeOAuthLink(ctx, "google", args),
});

// Email Magic Link (passwordless single-use link bound to the requesting browser)
export const sendEmailMagicLink = mutation({
  args: { email: v.string() },
  returns: v.union(
    v.object({ success: v.literal(true), browserBinding: v.string() }),
    v.object({
      success: v.literal(false),
      userError: v.union(
        v.object({ error: v.literal("INVALID_EMAIL") }),
        v.object({ error: v.literal("RATE_LIMITED"), retryAfterMs: v.number() }),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const config = requireConfiguredAuth();
    const emailSender = await buildEmailSenderConfig(config);
    const trimmed = args.email.trim();
    const normalized = normalizeEmailAddress(trimmed);

    // Always invoke `custom.start` so OAuth-only accounts consume identical email + IP
    // rate-limit tokens (preventing a rate-limit enumeration side channel). For OAuth-only
    // accounts we use a non-redeemable purpose and send a helpful provider notice instead of
    // a sign-in link, so the user is never left waiting for an email that never arrives.
    const existingParticipant = await ctx.db
      .query("participants")
      .withIndex("by_private_email", (q) => q.eq("privateEmail", normalized))
      .unique();
    const isOAuthOnly = Boolean(existingParticipant && !existingParticipant.emailLinkEnabled);

    const started = await ctx.runMutation(components.authEmail.challenge.custom.start, {
      email: trimmed,
      purpose: isOAuthOnly ? EMAIL_MAGIC_LINK_OAUTH_NOTICE_PURPOSE : EMAIL_MAGIC_LINK_PURPOSE,
      expectedUserId: null,
      url: `${config.siteUrl}/sign-in-with-link`,
      emailSender,
      ttlMs: EMAIL_MAGIC_LINK_TTL_MS,
      subject: isOAuthOnly ? OAUTH_ONLY_NOTICE_SUBJECT : "Your Kanvil Community sign-in link",
      intro: isOAuthOnly
        ? OAUTH_ONLY_NOTICE_TEXT
        : "Open this link to sign in to Kanvil Community:",
    });
    if (!started.success) {
      return { success: false as const, userError: started.userError };
    }
    return { success: true as const, browserBinding: started.browserSecret };
  },
});

export const signInWithEmailMagicLink = mutation({
  args: {
    emailCode: v.string(),
    browserBinding: v.string(),
  },
  returns: v.union(
    v.object({
      status: v.literal("complete"),
      tokens: tokenBundleValidator,
    }),
    v.object({
      status: v.literal("error"),
      userError: v.union(
        v.object({ error: v.literal("INVALID_CHALLENGE") }),
        v.object({ error: v.literal("INCORRECT_CODE") }),
      ),
    }),
  ),
  handler: async (ctx, args): Promise<MagicLinkCompleteResult> => {
    requireConfiguredAuth();
    const claim = {
      emailCode: args.emailCode,
      browserSecret: args.browserBinding,
      purpose: EMAIL_MAGIC_LINK_PURPOSE,
    };
    const peek = await ctx.runQuery(components.authEmail.challenge.custom.peek, {
      ...claim,
      currentUserId: null,
    });
    if (!peek.success) {
      if (peek.userError.error === "WRONG_USER") {
        return { status: "error" as const, userError: { error: "INVALID_CHALLENGE" as const } };
      }
      return { status: "error" as const, userError: peek.userError };
    }

    if (peek.emailOwnerId === null) {
      const normalized = normalizeEmailAddress(peek.email);
      const existingOAuthOnly = await ctx.db
        .query("participants")
        .withIndex("by_private_email", (q) => q.eq("privateEmail", normalized))
        .unique();
      if (existingOAuthOnly && !existingOAuthOnly.emailLinkEnabled) {
        return { status: "error" as const, userError: { error: "INVALID_CHALLENGE" as const } };
      }

      const createUserHandle = await createFunctionHandle(internal.authMail.createParticipantUser);
      const { userId } = await ctx.runMutation(
        components.auth.public["_internal_dangerous_signUpWithoutSession"],
        {
          claims: {
            method: "emailMagicLink",
            profile: { email: normalized, emailLinkEnabled: true },
          },
          createUserHandle,
        },
      );
      const recorded = await ctx.runMutation(
        components.authEmail.challenge.custom["_internal_dangerous_completeForNewUser"],
        { ...claim, userId },
      );
      if (!recorded.success) {
        throw new Error(`Unexpected error recording magic-link email: ${recorded.userError.error}`);
      }
      const tokens = await ctx.runMutation(components.auth.public["_internal_dangerous_signIn"], {
        claims: { method: "emailMagicLink", profile: {} },
        componentPath: "authEmail",
        userId,
        ...SESSION_TTL,
      });
      return { status: "complete" as const, tokens };
    }

    const completed = await ctx.runMutation(components.authEmail.challenge.custom.complete, {
      ...claim,
      currentUserId: null,
    });
    if (!completed.success || completed.emailOwnerId === null) {
      return { status: "error" as const, userError: { error: "INVALID_CHALLENGE" as const } };
    }
    const tokens = await ctx.runMutation(components.auth.public["_internal_dangerous_signIn"], {
      claims: { method: "emailMagicLink", profile: {} },
      componentPath: "authEmail",
      userId: completed.emailOwnerId,
      ...SESSION_TTL,
    });
    return { status: "complete" as const, tokens };
  },
});

export const startLinkEmail = mutation({
  args: {},
  returns: v.union(
    v.object({ success: v.literal(true), browserBinding: v.string() }),
    v.object({
      success: v.literal(false),
      userError: v.union(
        v.object({ error: v.literal("INVALID_EMAIL") }),
        v.object({ error: v.literal("RATE_LIMITED"), retryAfterMs: v.number() }),
        v.object({ error: v.literal("EMAIL_TAKEN") }),
      ),
    }),
  ),
  handler: async (ctx) => {
    const config = requireConfiguredAuth();
    const emailSender = await buildEmailSenderConfig(config);
    const actor = await requireAuthenticatedActor(ctx);
    const email = actor.participant?.privateEmail?.trim();
    if (!email) {
      throw communityError("email_not_verified", "A verified email address is required.");
    }
    const started = await ctx.runMutation(
      components.authEmail.challenge.addEmail["_internal_dangerous_start"],
      {
        userId: actor.authUserId,
        email,
        url: `${config.siteUrl}/sign-in-with-link?mode=link`,
        emailSender,
      },
    );
    if (!started.success) {
      return { success: false as const, userError: started.userError };
    }
    return { success: true as const, browserBinding: started.browserSecret };
  },
});

export const completeLinkEmail = mutation({
  args: {
    emailCode: v.string(),
    browserBinding: v.string(),
  },
  returns: v.union(
    v.object({ status: v.literal("complete") }),
    v.object({
      status: v.literal("error"),
      userError: v.union(
        v.object({ error: v.literal("INVALID_CHALLENGE") }),
        v.object({ error: v.literal("INCORRECT_CODE") }),
        v.object({ error: v.literal("EMAIL_TAKEN") }),
        v.object({ error: v.literal("WRONG_USER") }),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    requireConfiguredAuth();
    const actor = await requireAuthenticatedActor(ctx);
    const completed = await ctx.runMutation(components.authEmail.challenge.addEmail.complete, {
      userId: actor.authUserId,
      emailCode: args.emailCode,
      browserSecret: args.browserBinding,
    });
    if (!completed.success) {
      return { status: "error" as const, userError: completed.userError };
    }
    const now = Date.now();
    const participant = await ensureParticipantRecord(ctx, actor, now);
    await ctx.db.patch(convexId(participant), {
      emailLinkEnabled: true,
      emailVerified: true,
      updatedAt: now,
    });
    return { status: "complete" as const };
  },
});

// Passkeys (WebAuthn via @convex-dev/auth/components/passkey, bound to accounts with a verified email)
export const startPasskeySignIn = mutation({
  args: {},
  returns: v.object({ options: passkeyRequestOptionsValidator }),
  handler: async (ctx) => {
    const config = requireConfiguredAuth();
    if (!config.methods.passkey) {
      throw communityError("passkeys_unavailable", "Passkey sign-in is not enabled.");
    }
    const { rpId } = resolvePasskeyRpAndOrigins(config);
    const { challenge } = await ctx.runMutation(
      components.authPasskey.authentication.startAuthentication,
      { purpose: PASSKEY_SIGN_IN_PURPOSE },
    );
    return {
      options: {
        challenge: base64UrlEncode(new Uint8Array(challenge)),
        timeout: PASSKEY_TIMEOUT_MS,
        rpId,
        allowCredentials: [],
        userVerification: "required" as const,
      },
    };
  },
});

export const finishPasskeySignIn = mutation({
  args: { response: passkeyAuthenticationResponseValidator },
  returns: v.union(
    v.object({
      status: v.literal("complete"),
      tokens: tokenBundleValidator,
    }),
    v.object({
      status: v.literal("error"),
      userError: v.union(
        v.object({ error: v.literal("UNKNOWN_CREDENTIAL") }),
        v.object({ error: v.literal("CHALLENGE_EXPIRED") }),
        v.object({ error: v.literal("PROTOCOL_ERROR") }),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const config = requireConfiguredAuth();
    if (!config.methods.passkey) {
      throw communityError("passkeys_unavailable", "Passkey sign-in is not enabled.");
    }
    const { rpId, expectedOrigin } = resolvePasskeyRpAndOrigins(config);
    const verified = await ctx.runMutation(
      components.authPasskey.authentication.finishAuthentication,
      {
        purpose: PASSKEY_SIGN_IN_PURPOSE,
        expectedRpId: rpId,
        expectedOrigin,
        response: args.response,
      },
    );
    if (!verified.success) {
      return { status: "error" as const, userError: verified.userError };
    }
    const tokens = await ctx.runMutation(components.auth.public["_internal_dangerous_signIn"], {
      claims: { method: "passkey", profile: {} },
      componentPath: "authPasskey",
      userId: verified.userId,
      ...SESSION_TTL,
    });
    return { status: "complete" as const, tokens };
  },
});

export const startAddPasskey = mutation({
  args: {},
  returns: v.object({ options: passkeyCreationOptionsValidator }),
  handler: async (ctx) => {
    const config = requireConfiguredAuth();
    if (!config.methods.passkey) {
      throw communityError("passkeys_unavailable", "Passkey sign-in is not enabled.");
    }
    const actor = await requireAuthenticatedActor(ctx);
    const email = actor.participant?.privateEmail?.trim();
    if (!actor.emailVerified || !email) {
      throw communityError("email_not_verified", "A verified email address is required.");
    }
    const existing = await ctx.runQuery(components.authPasskey.registration.listPasskeys, {
      userId: actor.authUserId,
    });
    if (existing.length >= COMMUNITY_MAX_PASSKEYS_PER_USER) {
      throw communityError("passkey_limit_reached", "Maximum number of passkeys reached.");
    }
    const { rpId, rpName } = resolvePasskeyRpAndOrigins(config);
    const started = await ctx.runMutation(
      components.authPasskey.registration.startRegistrationForExistingUser,
      { verifiedUserId: actor.authUserId },
    );
    return {
      options: {
        rp: { id: rpId, name: rpName },
        user: {
          id: base64UrlEncode(new Uint8Array(started.userHandle)),
          name: email,
          displayName: actor.participant?.displayName ?? email,
        },
        challenge: base64UrlEncode(new Uint8Array(started.challenge)),
        pubKeyCredParams: PASSKEY_SUPPORTED_ALGORITHMS.map((alg) => ({
          type: "public-key" as const,
          alg,
        })),
        timeout: PASSKEY_TIMEOUT_MS,
        excludeCredentials: started.excludeCredentials.map((cred) => ({
          id: base64UrlEncode(new Uint8Array(cred.id)),
          type: "public-key" as const,
          ...(cred.transports ? { transports: cred.transports } : {}),
        })),
        authenticatorSelection: {
          residentKey: "required" as const,
          requireResidentKey: true as const,
          userVerification: "required" as const,
        },
        attestation: "none" as const,
        extensions: {},
      },
    };
  },
});

export const finishAddPasskey = mutation({
  args: {
    response: passkeyRegistrationResponseValidator,
    name: v.optional(v.string()),
  },
  returns: v.union(
    v.object({ success: v.literal(true), passkeyId: v.string() }),
    v.object({
      success: v.literal(false),
      userError: v.union(
        v.object({ error: v.literal("CHALLENGE_EXPIRED") }),
        v.object({ error: v.literal("PROTOCOL_ERROR") }),
        v.object({ error: v.literal("INVALID_NAME") }),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const config = requireConfiguredAuth();
    if (!config.methods.passkey) {
      throw communityError("passkeys_unavailable", "Passkey sign-in is not enabled.");
    }
    const actor = await requireAuthenticatedActor(ctx);
    if (!actor.emailVerified || !actor.participant?.privateEmail?.trim()) {
      throw communityError("email_not_verified", "A verified email address is required.");
    }
    const existing = await ctx.runQuery(components.authPasskey.registration.listPasskeys, {
      userId: actor.authUserId,
    });
    if (existing.length >= COMMUNITY_MAX_PASSKEYS_PER_USER) {
      throw communityError("passkey_limit_reached", "Maximum number of passkeys reached.");
    }
    const trimmedName = args.name?.trim();
    if (trimmedName !== undefined && trimmedName.length > COMMUNITY_PASSKEY_MAX_NAME_LENGTH) {
      return { success: false as const, userError: { error: "INVALID_NAME" as const } };
    }
    const { rpId, expectedOrigin } = resolvePasskeyRpAndOrigins(config);
    const finished = await ctx.runMutation(
      components.authPasskey.registration["_internal_dangerous_finishRegistrationForExistingUser"],
      {
        expectedRpId: rpId,
        expectedOrigin,
        verifiedUserId: actor.authUserId,
        response: args.response,
        ...(trimmedName ? { name: trimmedName } : {}),
      },
    );
    if (!finished.success) {
      return { success: false as const, userError: finished.userError };
    }
    return { success: true as const, passkeyId: finished.passkeyId };
  },
});

export const renamePasskey = mutation({
  args: { passkeyId: v.string(), name: v.string() },
  returns: v.union(
    v.object({ success: v.literal(true) }),
    v.object({
      success: v.literal(false),
      userError: v.union(
        v.object({ error: v.literal("PASSKEY_NOT_FOUND") }),
        v.object({ error: v.literal("INVALID_NAME") }),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const actor = await requireAuthenticatedActor(ctx);
    const trimmed = args.name.trim();
    if (!trimmed || trimmed.length > COMMUNITY_PASSKEY_MAX_NAME_LENGTH) {
      return { success: false as const, userError: { error: "INVALID_NAME" as const } };
    }
    return await ctx.runMutation(components.authPasskey.registration.renamePasskey, {
      userId: actor.authUserId,
      passkeyId: args.passkeyId,
      name: trimmed,
    });
  },
});

export const deletePasskey = mutation({
  args: { passkeyId: v.string() },
  returns: v.union(
    v.object({ success: v.literal(true) }),
    v.object({
      success: v.literal(false),
      userError: v.object({ error: v.literal("PASSKEY_NOT_FOUND") }),
    }),
  ),
  handler: async (ctx, args) => {
    const actor = await requireAuthenticatedActor(ctx);
    return await ctx.runMutation(components.authPasskey.registration.deletePasskey, {
      userId: actor.authUserId,
      passkeyId: args.passkeyId,
    });
  },
});

export const methods = query({
  args: {},
  returns: v.object({
    providers: v.array(
      v.object({
        id: v.union(v.literal("github"), v.literal("google")),
      }),
    ),
    emailLink: v.boolean(),
    passkey: v.boolean(),
  }),
  handler: async () => {
    const config = readCommunityAuthConfig();
    return {
      providers: config.methods.providers.map((provider) => ({ id: provider.id })),
      emailLink: config.methods.emailLink,
      passkey: config.methods.passkey,
    };
  },
});

export const viewer = query({
  args: {},
  returns: v.union(
    v.object({
      authenticated: v.literal(false),
      participant: v.null(),
    }),
    v.object({
      authenticated: v.literal(true),
      participant: publicParticipantValidator,
      email: v.string(),
      emailLinkEnabled: v.boolean(),
      linkedProviders: v.array(
        v.object({
          providerId: v.union(v.literal("github"), v.literal("google")),
          linkedAt: v.number(),
        }),
      ),
      passkeys: v.array(
        v.object({
          id: v.string(),
          name: v.optional(v.string()),
          createdAt: v.number(),
        }),
      ),
      access: v.object({
        suspended: v.boolean(),
        suspendedBoardIds: v.array(v.string()),
        isOwner: v.boolean(),
        maintainerBoardIds: v.array(v.string()),
        hasOwner: v.boolean(),
        canClaimBootstrap: v.boolean(),
      }),
    }),
  ),
  handler: async (ctx) => {
    const actor = await resolveActor(ctx);
    if (!actor.authenticated || !actor.participant) {
      return {
        authenticated: false as const,
        participant: null,
      };
    }
    const [bootstrap, rawPasskeys] = await Promise.all([
      getBootstrapAvailability(ctx),
      ctx.runQuery(components.authPasskey.registration.listPasskeys, {
        userId: actor.authUserId,
      }),
    ]);
    const participant = toPublicParticipant(actor.participant);
    const passkeys = rawPasskeys.map((entry) => ({
      id: entry.passkeyId,
      ...(entry.name ? { name: entry.name } : {}),
      createdAt: entry.createdAt,
    }));
    passkeys.sort((a, b) => b.createdAt - a.createdAt);

    return {
      authenticated: true as const,
      participant,
      email: actor.participant.privateEmail ?? "",
      emailLinkEnabled: actor.participant.emailLinkEnabled,
      linkedProviders: (actor.participant.linkedProviders ?? []).map((entry) => ({
        providerId: entry.providerId,
        linkedAt: entry.linkedAt,
      })),
      passkeys,
      access: {
        suspended: actor.suspended,
        suspendedBoardIds: [...actor.suspendedBoardIds],
        isOwner: actor.isOwner,
        maintainerBoardIds: [...actor.maintainerBoardIds],
        hasOwner: bootstrap.hasOwner,
        canClaimBootstrap:
          !actor.suspended &&
          actor.emailVerified &&
          !bootstrap.hasOwner &&
          bootstrap.bootstrapArmed,
      },
    };
  },
});

export const ensureParticipant = mutation({
  args: {},
  returns: v.union(v.null(), publicParticipantValidator),
  handler: async (ctx): Promise<PublicParticipant | null> => {
    const now = Date.now();
    const actor = await resolveActor(ctx);
    if (!actor.authenticated) return null;
    if (actor.suspended) {
      throw communityError("account_suspended", "This account is suspended.");
    }
    await enforceWriteRateLimit(ctx, { actor, nowMs: now });
    const participant = await ensureParticipantRecord(ctx, actor, now);
    return toPublicParticipant(participant);
  },
});
