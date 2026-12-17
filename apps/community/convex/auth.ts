import type { GenericActionCtx } from "convex/server";
import type { GenericCtx } from "@convex-dev/better-auth";
import { convex, crossDomain } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth/minimal";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  formCsrfMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { parseUserOutput } from "better-auth/db";
import { emailOTP } from "better-auth/plugins/email-otp";
import type { OAuth2Tokens } from "better-auth/oauth2";
import { verifyGoogleIdToken } from "better-auth/social-providers";
import { v } from "convex/values";
import { z } from "zod";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { communityAuthBasePath, createCommunityAuthConfig } from "./auth.config";
import { authComponent } from "./authComponent";
import {
  readCommunityAuthConfig,
  validateCommunityRedirectUrl,
  type CommunityAuthEnvInput,
  type CommunitySocialProviderId,
} from "./authEnv";
import {
  enforceWriteRateLimit,
  ensureParticipantRecord,
  getBootstrapAvailability,
  resolveActor,
} from "./authz";
import type { CommunityMailAdapter } from "./mail";
import {
  convexId,
  publicParticipantValidator,
  sanitizeAvatarUrl,
  sanitizePublicDisplayName,
  toPublicParticipant,
  type PublicParticipant,
} from "./participantsHelpers";
import { communityError } from "./policy";
import { redactLogValue, redactSensitiveText } from "./redaction";

export { authComponent };
export const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();

export const COMMUNITY_COOKIE_PREFIX = "kanvil-community";
export const COMMUNITY_OTP_EXPIRES_SECONDS = 600;
export const COMMUNITY_OTP_MAX_ATTEMPTS = 3;
export const COMMUNITY_OTP_SEND_MAX_REQUESTS = 3;
export const COMMUNITY_OTP_SEND_SOURCE_MAX_REQUESTS = 10;
export const COMMUNITY_OTP_SEND_GLOBAL_MAX_REQUESTS = 30;
export const COMMUNITY_OTP_VERIFY_MAX_ATTEMPTS = 5;
export const COMMUNITY_OTP_VERIFY_SOURCE_MAX_ATTEMPTS = 20;
export const COMMUNITY_OTP_VERIFY_GLOBAL_MAX_ATTEMPTS = 60;
export const COMMUNITY_OTP_WINDOW_MS = 15 * 60_000;

const allowedEmailOtpPaths = new Set([
  "/email-otp/send-verification-otp",
  "/sign-in/email-otp",
  "/email-otp/verify-email",
]);

const googleProfileSchema = z.object({
  sub: z.string().min(1),
  aud: z.string(),
  azp: z.string().default(""),
  iss: z.string(),
  iat: z.number(),
  exp: z.number(),
  email: z.email(),
  email_verified: z.boolean(),
  name: z.string().default(""),
  given_name: z.string().default(""),
  family_name: z.string().default(""),
  picture: z.string().default(""),
});

const sendOtpBodySchema = z.object({
  email: z.email(),
  type: z.enum(["sign-in", "email-verification"]),
});

const verifyOtpBodySchema = z.object({
  email: z.email(),
  otp: z.string().min(1),
  challenge: z.string().min(1).max(256).optional(),
});

const signInEmailOtpEndpointBodySchema = z
  .object({
    email: z.string(),
    otp: z.string(),
    name: z.string().optional(),
    image: z.string().optional(),
  })
  .and(z.record(z.string(), z.unknown()));

const verifyEmailSuccessSchema = z.object({
  status: z.literal(true),
  user: z.object({ id: z.string() }),
});

const redirectBodySchema = z.object({
  provider: z.string().optional(),
  callbackURL: z.string().optional(),
  newUserCallbackURL: z.string().optional(),
  errorCallbackURL: z.string().optional(),
});

const linkedAccountRecordSchema = z.object({
  providerId: z.string(),
  createdAt: z.number(),
});

const linkedAccountsPageSchema = z.object({
  page: z.array(linkedAccountRecordSchema),
});

function isActionCtx(ctx: GenericCtx<DataModel>): ctx is GenericActionCtx<DataModel> {
  return "runAction" in ctx && typeof ctx.runAction === "function";
}

async function resolveSession(hookCtx: Parameters<typeof getSessionFromCtx>[0]) {
  const existingHeaders = hookCtx.request?.headers ?? hookCtx.headers;
  const crossDomainCookie = existingHeaders?.get("better-auth-cookie");
  if (crossDomainCookie && !existingHeaders?.get("cookie")) {
    const merged = new Headers(existingHeaders);
    merged.append("cookie", crossDomainCookie);
    return await getSessionFromCtx({ ...hookCtx, headers: merged });
  }
  return await getSessionFromCtx(hookCtx);
}

function extractClientSource(headers: Headers | undefined): string | null {
  if (!headers) return null;
  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwardedFor = headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) return first;
  }
  return null;
}

async function sha256Hex(raw: string): Promise<string> {
  const bytes = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashBucketValue(prefix: string, raw: string): Promise<string> {
  return `${prefix}:${await sha256Hex(raw.trim().toLowerCase())}`;
}

async function hashOpaqueToken(prefix: string, raw: string): Promise<string> {
  return `${prefix}:${await sha256Hex(`${prefix}:${raw}`)}`;
}

function generateOpaqueChallenge(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function generateSixDigitOtp(): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const value = buf[0] ?? 0;
    if (value < limit) {
      return String(value % 1_000_000).padStart(6, "0");
    }
  }
}

async function sendCommunityOtpEmail(
  mailAdapter: CommunityMailAdapter,
  input: { email: string; otp: string; purpose: "sign-in" | "email-verification" },
): Promise<void> {
  const subject =
    input.purpose === "email-verification"
      ? "Confirm email sign-in for Kanvil Community"
      : "Your Kanvil Community sign-in code";
  const actionText =
    input.purpose === "email-verification"
      ? "Your code to enable email sign-in"
      : "Your sign-in code";
  const minutes = Math.round(COMMUNITY_OTP_EXPIRES_SECONDS / 60);
  await mailAdapter.send({
    to: input.email,
    subject,
    text: `${actionText} is ${input.otp}. It works once for this email address and expires in ${minutes} minutes.\n\nIf you did not request this code, you can ignore this email.`,
  });
}

function otpIdentifier(type: "sign-in" | "email-verification", email: string): string {
  return `${type}-otp-${email.trim().toLowerCase()}`;
}

export interface CreateCommunityAuthOptions {
  env?: CommunityAuthEnvInput;
  mailAdapter?: CommunityMailAdapter | null;
  now?: () => number;
  logSink?: (level: string, message: string, args: unknown[]) => void;
}

export function createCommunityAuth(
  ctx: GenericCtx<DataModel>,
  options: CreateCommunityAuthOptions = {},
) {
  const config = readCommunityAuthConfig(
    options.env,
    options.mailAdapter !== undefined ? { mailAdapter: options.mailAdapter } : {},
  );
  if (!config.siteUrlConfigured) {
    throw new Error("COMMUNITY_SITE_URL must be configured as an exact http or https origin");
  }
  if (!config.secretConfigured) {
    throw new Error("COMMUNITY_AUTH_SECRET must be at least 32 characters");
  }
  const now = options.now ?? (() => Date.now());
  const pendingSendSlot = new Map<string, { bucketKeys: string[]; timestampMs: number }>();
  const pendingVerifySlot = new Map<string, { bucketKeys: string[]; timestampMs: number }>();
  let verifiedSignInEmail: string | null = null;
  let pendingEmailLinkUserId: string | null = null;
  let mailDeliveryFailed = false;

  const log = (level: string, message: string, ...args: unknown[]) => {
    const safeMessage = redactSensitiveText(message);
    const safeArgs = args.map((entry) => redactLogValue(entry));
    if (options.logSink) {
      options.logSink(level, safeMessage, safeArgs);
      return;
    }
    if (level === "error") {
      console.error(`[community-auth] ${safeMessage}`, ...safeArgs);
    }
  };

  const baseEmailOtpPlugin = emailOTP({
    disableSignUp: false,
    expiresIn: COMMUNITY_OTP_EXPIRES_SECONDS,
    otpLength: 6,
    allowedAttempts: COMMUNITY_OTP_MAX_ATTEMPTS,
    storeOTP: "hashed",
    resendStrategy: "rotate",
    sendVerificationOTP: async ({ email, otp, type }, requestCtx) => {
      if (!config.mailAdapter) {
        throw new APIError("FORBIDDEN", {
          code: "EMAIL_CODES_UNAVAILABLE",
          message: "Email sign-in codes are not enabled",
        });
      }
      const purpose = type === "email-verification" ? "email-verification" : "sign-in";
      try {
        await sendCommunityOtpEmail(config.mailAdapter, { email, otp, purpose });
      } catch (error) {
        mailDeliveryFailed = true;
        const normalized = email.trim().toLowerCase();
        const slot = pendingSendSlot.get(`${purpose}:${normalized}`);
        if (slot && isActionCtx(ctx)) {
          await ctx.runMutation(internal.participants.releaseRateLimit, slot);
        }
        if (requestCtx?.context?.internalAdapter) {
          await requestCtx.context.internalAdapter.deleteVerificationByIdentifier(
            otpIdentifier(purpose, normalized),
          );
        }
        log("error", "Community email code delivery failed", error);
      }
    },
  });

  const communityEmailOtpPlugin = {
    ...baseEmailOtpPlugin,
    endpoints: {
      ...baseEmailOtpPlugin.endpoints,
      signInEmailOTP: createAuthEndpoint(
        "/sign-in/email-otp",
        {
          method: "POST",
          body: signInEmailOtpEndpointBodySchema,
        },
        async (endpointCtx) => {
          const email = endpointCtx.body.email.trim().toLowerCase();
          if (verifiedSignInEmail !== email) {
            throw new APIError("BAD_REQUEST", {
              code: "INVALID_OTP",
              message: "Invalid or expired code",
            });
          }
          verifiedSignInEmail = null;

          let userRecord = await endpointCtx.context.internalAdapter.findUserByEmail(email);
          let verifiedUser = userRecord?.user ?? null;
          if (!verifiedUser) {
            try {
              verifiedUser = await endpointCtx.context.internalAdapter.createUser(
                {
                  email,
                  emailVerified: true,
                  name: endpointCtx.body.name || "",
                  ...(endpointCtx.body.image !== undefined
                    ? { image: endpointCtx.body.image }
                    : {}),
                },
                { method: "email-otp" },
              );
            } catch {
              userRecord = await endpointCtx.context.internalAdapter.findUserByEmail(email);
              verifiedUser = userRecord?.user ?? null;
              if (!verifiedUser) {
                throw new APIError("INTERNAL_SERVER_ERROR", {
                  code: "INTERNAL_SERVER_ERROR",
                  message: "Sign-in could not be completed",
                });
              }
              const hasSocialAccount = userRecord?.accounts.some(
                (account) => account.providerId === "github" || account.providerId === "google",
              );
              if (hasSocialAccount && isActionCtx(ctx)) {
                const participant = await ctx.runQuery(internal.participants.getByAuthUserId, {
                  authUserId: verifiedUser.id,
                });
                if (!participant?.emailCodeEnabled) {
                  throw new APIError("BAD_REQUEST", {
                    code: "INVALID_OTP",
                    message: "Invalid or expired code",
                  });
                }
              }
            }
          } else if (!verifiedUser.emailVerified) {
            const accounts = await endpointCtx.context.internalAdapter.findAccounts(
              verifiedUser.id,
            );
            for (const account of accounts) {
              await endpointCtx.context.internalAdapter.deleteAccount(account.id);
            }
            await endpointCtx.context.internalAdapter.deleteUserSessions(verifiedUser.id);
            const updated = await endpointCtx.context.internalAdapter.updateUser(verifiedUser.id, {
              emailVerified: true,
            });
            if (!updated) {
              throw new APIError("BAD_REQUEST", {
                code: "INVALID_OTP",
                message: "Invalid or expired code",
              });
            }
            verifiedUser = updated;
          }

          const session = await endpointCtx.context.internalAdapter.createSession(verifiedUser.id);
          await setSessionCookie(endpointCtx, { session, user: verifiedUser });
          return endpointCtx.json({
            token: session.token,
            user: parseUserOutput(endpointCtx.context.options, verifiedUser),
          });
        },
      ),
    },
  };

  return betterAuth({
    appName: "Kanvil Community",
    baseURL: config.convexSiteUrl,
    basePath: communityAuthBasePath,
    secret: config.secret,
    trustedOrigins: [...config.trustedOrigins],
    database: authComponent.adapter(ctx),
    advanced: {
      cookiePrefix: COMMUNITY_COOKIE_PREFIX,
    },
    logger: {
      level: "error",
      log,
    },
    emailAndPassword: {
      enabled: false,
    },
    socialProviders: {
      github: {
        enabled: config.github !== null,
        clientId: config.github?.clientId ?? "",
        clientSecret: config.github?.clientSecret ?? "",
        disableSignUp: false,
        disableIdTokenSignIn: true,
      },
      google: {
        enabled: config.google !== null,
        clientId: config.google?.clientId ?? "",
        clientSecret: config.google?.clientSecret ?? "",
        disableSignUp: false,
        disableIdTokenSignIn: true,
        // Verify Google ID token signature, issuer, audience, and expiry before trusting the identity.
        getUserInfo: async (tokens: OAuth2Tokens) => {
          const claims =
            tokens.idToken && config.google?.clientId
              ? await verifyGoogleIdToken({
                  token: tokens.idToken,
                  audience: config.google.clientId,
                })
              : null;
          const profile = googleProfileSchema.safeParse(claims);
          if (!profile.success) return null;
          return {
            user: {
              name: profile.data.name,
              email: profile.data.email,
              image: profile.data.picture || undefined,
              emailVerified: profile.data.email_verified,
            },
            data: profile.data,
          };
        },
      },
    },
    account: {
      accountLinking: {
        enabled: true,
        disableImplicitLinking: true,
        allowDifferentEmails: true,
      },
    },
    onAPIError: {
      errorURL: config.siteUrl,
    },
    user: {
      validateUserInfo: async ({ user, source }) => {
        if (source.method !== "oauth") return undefined;
        if (!user.email || user.emailVerified !== true) {
          return {
            error: "email_not_verified",
            errorDescription: "The identity provider must verify your email address",
          };
        }
        return undefined;
      },
    },
    hooks: {
      before: createAuthMiddleware(async (hookCtx) => {
        // Close all unused email-code and password endpoints.
        if (
          hookCtx.path.startsWith("/email-otp/") ||
          hookCtx.path === "/forget-password/email-otp" ||
          hookCtx.path === "/sign-up/email" ||
          hookCtx.path === "/sign-in/email"
        ) {
          if (!allowedEmailOtpPaths.has(hookCtx.path)) {
            throw new APIError("NOT_FOUND", { code: "NOT_FOUND", message: "Not found" });
          }
        }

        // Guard social sign-in and explicit linking: only configured providers and safe redirects.
        if (hookCtx.path === "/sign-in/social" || hookCtx.path === "/link-social") {
          const parsedBody = redirectBodySchema.safeParse(hookCtx.body);
          if (!parsedBody.success) {
            throw new APIError("BAD_REQUEST", {
              code: "INVALID_REQUEST",
              message: "Invalid sign-in request",
            });
          }
          const { provider, callbackURL, newUserCallbackURL, errorCallbackURL } = parsedBody.data;
          if (
            (provider !== "github" && provider !== "google") ||
            (provider === "github" && !config.github) ||
            (provider === "google" && !config.google)
          ) {
            throw new APIError("FORBIDDEN", {
              code: "PROVIDER_NOT_CONFIGURED",
              message: "This sign-in method is not enabled",
            });
          }

          if (hookCtx.path === "/link-social") {
            const session = await resolveSession(hookCtx);
            if (!session?.user) {
              throw new APIError("UNAUTHORIZED", {
                code: "UNAUTHORIZED",
                message: "Sign in before linking another provider",
              });
            }
          }

          const bodyObject =
            typeof hookCtx.body === "object" && hookCtx.body !== null ? hookCtx.body : null;
          for (const [field, value] of [
            ["callbackURL", callbackURL],
            ["newUserCallbackURL", newUserCallbackURL],
            ["errorCallbackURL", errorCallbackURL],
          ] as const) {
            if (value === undefined) continue;
            const safeUrl = validateCommunityRedirectUrl(
              value,
              config.siteUrl,
              config.trustedOrigins,
            );
            if (!safeUrl) {
              throw new APIError("BAD_REQUEST", {
                code: "INVALID_REDIRECT",
                message: "Redirect target is not allowed",
              });
            }
            if (bodyObject) {
              Reflect.set(bodyObject, field, safeUrl);
            }
          }
          return undefined;
        }

        // Email code endpoints require a configured mail adapter.
        if (allowedEmailOtpPaths.has(hookCtx.path)) {
          if (!config.mailAdapter) {
            throw new APIError("FORBIDDEN", {
              code: "EMAIL_CODES_UNAVAILABLE",
              message: "Email sign-in codes are not enabled",
            });
          }
        }

        if (hookCtx.path === "/email-otp/send-verification-otp") {
          const parsed = sendOtpBodySchema.safeParse(hookCtx.body);
          if (!parsed.success) {
            throw new APIError("BAD_REQUEST", {
              code: "INVALID_REQUEST",
              message: "Enter a valid email address",
            });
          }
          const normalizedEmail = parsed.data.email.trim().toLowerCase();
          if (typeof hookCtx.body === "object" && hookCtx.body !== null) {
            Reflect.set(hookCtx.body, "email", normalizedEmail);
          }

          if (parsed.data.type === "email-verification") {
            const session = await resolveSession(hookCtx);
            if (!session?.user || session.user.email.trim().toLowerCase() !== normalizedEmail) {
              throw new APIError("FORBIDDEN", {
                code: "FORBIDDEN",
                message: "Sign in to link email codes for your account",
              });
            }
          } else {
            await formCsrfMiddleware(hookCtx);
          }

          // Bound code requests per email, per source, and instance-wide before checking account existence.
          const timestampMs = now();
          let sendSlot: { bucketKeys: string[]; timestampMs: number } | null = null;
          if (isActionCtx(ctx)) {
            const emailBucketKey = await hashBucketValue(
              `otp-send:${parsed.data.type}`,
              normalizedEmail,
            );
            const buckets = [
              {
                bucketKey: emailBucketKey,
                maxRequests: COMMUNITY_OTP_SEND_MAX_REQUESTS,
                windowMs: COMMUNITY_OTP_WINDOW_MS,
              },
              {
                bucketKey: "otp-send:global",
                maxRequests: COMMUNITY_OTP_SEND_GLOBAL_MAX_REQUESTS,
                windowMs: COMMUNITY_OTP_WINDOW_MS,
              },
            ];
            const clientSource = extractClientSource(hookCtx.request?.headers ?? hookCtx.headers);
            if (clientSource) {
              buckets.push({
                bucketKey: await hashBucketValue("otp-send:source", clientSource),
                maxRequests: COMMUNITY_OTP_SEND_SOURCE_MAX_REQUESTS,
                windowMs: COMMUNITY_OTP_WINDOW_MS,
              });
            }
            const limit = await ctx.runMutation(internal.participants.consumeRateLimit, {
              buckets,
              nowMs: timestampMs,
            });
            if (!limit.allowed) {
              throw new APIError("TOO_MANY_REQUESTS", {
                code: "RATE_LIMITED",
                message: "Too many code requests. Try again later.",
              });
            }
            sendSlot = {
              bucketKeys: buckets.map((bucket) => bucket.bucketKey),
              timestampMs,
            };
            if (parsed.data.type === "email-verification") {
              pendingSendSlot.set(`${parsed.data.type}:${normalizedEmail}`, sendSlot);
            }
          }

          // Bind sign-in codes to a requester-scoped challenge so third-party guesses without
          // that challenge cannot exhaust a member's verification budget or burn their active code.
          if (parsed.data.type === "sign-in") {
            if (!isActionCtx(ctx) || !config.mailAdapter) {
              throw new APIError("INTERNAL_SERVER_ERROR", {
                code: "INTERNAL_SERVER_ERROR",
                message: "Sign-in could not be completed",
              });
            }
            const challenge = generateOpaqueChallenge();
            const challengeHash = await hashOpaqueToken("otp-challenge", challenge);
            const emailHash = await hashBucketValue("otp-email", normalizedEmail);
            const expiresAt = timestampMs + COMMUNITY_OTP_EXPIRES_SECONDS * 1000;

            const existing = await hookCtx.context.internalAdapter.findUserByEmail(normalizedEmail);
            if (existing) {
              const participant = await ctx.runQuery(internal.participants.getByAuthUserId, {
                authUserId: existing.user.id,
              });
              // Prevent email-only takeover of an existing OAuth-only account without leaking existence:
              // store a decoy challenge with identical response shape and attempt-lockout behavior.
              if (!participant?.emailCodeEnabled) {
                await ctx.runMutation(internal.participants.createOtpChallenge, {
                  challengeHash,
                  emailHash,
                  purpose: "sign-in",
                  maxAttempts: COMMUNITY_OTP_MAX_ATTEMPTS,
                  nowMs: timestampMs,
                  expiresAt,
                });
                return hookCtx.json({ success: true, challenge });
              }
            }

            const otp = generateSixDigitOtp();
            try {
              await sendCommunityOtpEmail(config.mailAdapter, {
                email: existing?.user.email ?? normalizedEmail,
                otp,
                purpose: "sign-in",
              });
            } catch (error) {
              if (sendSlot) {
                await ctx.runMutation(internal.participants.releaseRateLimit, sendSlot);
              }
              log("error", "Community email code delivery failed", error);
              throw new APIError("SERVICE_UNAVAILABLE", {
                code: "EMAIL_DELIVERY_FAILED",
                message: "Could not send verification code. Try again.",
              });
            }

            const otpHash = await hashOpaqueToken(`otp-code:${challengeHash}`, otp);
            await ctx.runMutation(internal.participants.createOtpChallenge, {
              challengeHash,
              emailHash,
              purpose: "sign-in",
              otpHash,
              maxAttempts: COMMUNITY_OTP_MAX_ATTEMPTS,
              nowMs: timestampMs,
              expiresAt,
            });
            return hookCtx.json({ success: true, challenge });
          }
          return undefined;
        }

        if (hookCtx.path === "/sign-in/email-otp" || hookCtx.path === "/email-otp/verify-email") {
          const parsed = verifyOtpBodySchema.safeParse(hookCtx.body);
          if (!parsed.success) {
            throw new APIError("BAD_REQUEST", {
              code: "INVALID_OTP",
              message: "Invalid or expired code",
            });
          }
          const normalizedEmail = parsed.data.email.trim().toLowerCase();
          const normalizedOtp = parsed.data.otp.trim();
          if (typeof hookCtx.body === "object" && hookCtx.body !== null) {
            Reflect.set(hookCtx.body, "email", normalizedEmail);
            Reflect.set(hookCtx.body, "otp", normalizedOtp);
            Reflect.deleteProperty(hookCtx.body, "challenge");
          }

          if (hookCtx.path === "/email-otp/verify-email") {
            const session = await resolveSession(hookCtx);
            if (!session?.user || session.user.email.trim().toLowerCase() !== normalizedEmail) {
              throw new APIError("FORBIDDEN", {
                code: "FORBIDDEN",
                message: "Sign in to link email codes for your account",
              });
            }
            pendingEmailLinkUserId = session.user.id;
          }

          const verifyPurpose =
            hookCtx.path === "/sign-in/email-otp" ? "sign-in" : "email-verification";
          const timestampMs = now();

          // Enforce cross-address (per-source and instance-wide) verification limits on both paths.
          // Only authenticated email-verification uses a per-email bucket; unauthenticated sign-in
          // binds attempt budgets to the requester-scoped challenge to prevent targeted lockout.
          if (isActionCtx(ctx)) {
            const buckets = [
              {
                bucketKey: "otp-verify:global",
                maxRequests: COMMUNITY_OTP_VERIFY_GLOBAL_MAX_ATTEMPTS,
                windowMs: COMMUNITY_OTP_WINDOW_MS,
              },
            ];
            if (verifyPurpose === "email-verification") {
              buckets.unshift({
                bucketKey: await hashBucketValue(`otp-verify:${verifyPurpose}`, normalizedEmail),
                maxRequests: COMMUNITY_OTP_VERIFY_MAX_ATTEMPTS,
                windowMs: COMMUNITY_OTP_WINDOW_MS,
              });
            }
            const clientSource = extractClientSource(hookCtx.request?.headers ?? hookCtx.headers);
            if (clientSource) {
              buckets.push({
                bucketKey: await hashBucketValue("otp-verify:source", clientSource),
                maxRequests: COMMUNITY_OTP_VERIFY_SOURCE_MAX_ATTEMPTS,
                windowMs: COMMUNITY_OTP_WINDOW_MS,
              });
            }
            const limit = await ctx.runMutation(internal.participants.consumeRateLimit, {
              buckets,
              nowMs: timestampMs,
            });
            if (!limit.allowed) {
              throw new APIError("TOO_MANY_REQUESTS", {
                code: "TOO_MANY_ATTEMPTS",
                message: "Too many verification attempts. Request a new code later.",
              });
            }
            pendingVerifySlot.set(`${verifyPurpose}:${normalizedEmail}`, {
              bucketKeys: buckets.map((bucket) => bucket.bucketKey),
              timestampMs,
            });
          }

          if (hookCtx.path === "/sign-in/email-otp") {
            if (!isActionCtx(ctx)) {
              throw new APIError("INTERNAL_SERVER_ERROR", {
                code: "INTERNAL_SERVER_ERROR",
                message: "Sign-in could not be completed",
              });
            }
            const challenge = parsed.data.challenge?.trim();
            if (!challenge) {
              throw new APIError("BAD_REQUEST", {
                code: "INVALID_OTP",
                message: "Invalid or expired code",
              });
            }
            const challengeHash = await hashOpaqueToken("otp-challenge", challenge);
            const emailHash = await hashBucketValue("otp-email", normalizedEmail);
            const otpHash = await hashOpaqueToken(`otp-code:${challengeHash}`, normalizedOtp);
            const verification = await ctx.runMutation(internal.participants.verifyOtpChallenge, {
              challengeHash,
              emailHash,
              purpose: "sign-in",
              otpHash,
              nowMs: timestampMs,
            });
            if (verification.status === "expired") {
              throw new APIError("BAD_REQUEST", {
                code: "OTP_EXPIRED",
                message: "Invalid or expired code",
              });
            }
            if (verification.status === "locked") {
              throw new APIError("FORBIDDEN", {
                code: "TOO_MANY_ATTEMPTS",
                message: "Too many verification attempts. Request a new code later.",
              });
            }
            if (verification.status !== "verified") {
              throw new APIError("BAD_REQUEST", {
                code: "INVALID_OTP",
                message: "Invalid or expired code",
              });
            }

            const existing = await hookCtx.context.internalAdapter.findUserByEmail(normalizedEmail);
            if (existing) {
              const participant = await ctx.runQuery(internal.participants.getByAuthUserId, {
                authUserId: existing.user.id,
              });
              if (!participant?.emailCodeEnabled) {
                throw new APIError("BAD_REQUEST", {
                  code: "INVALID_OTP",
                  message: "Invalid or expired code",
                });
              }
            }

            // Challenge + OTP are atomically verified and consumed; pass only the per-request
            // verified email to the isolated signInEmailOTP endpoint (no shared verification row).
            verifiedSignInEmail = normalizedEmail;
          }
        }
        return undefined;
      }),
      after: createAuthMiddleware(async (hookCtx) => {
        if (hookCtx.path === "/email-otp/send-verification-otp" && mailDeliveryFailed) {
          mailDeliveryFailed = false;
          throw new APIError("SERVICE_UNAVAILABLE", {
            code: "EMAIL_DELIVERY_FAILED",
            message: "Could not send verification code. Try again.",
          });
        }
        if (!isActionCtx(ctx)) return;
        if (hookCtx.path === "/sign-in/email-otp" && hookCtx.context.newSession?.user) {
          const user = hookCtx.context.newSession.user;
          const slot = pendingVerifySlot.get(`sign-in:${user.email.trim().toLowerCase()}`);
          if (slot) {
            await ctx.runMutation(internal.participants.releaseRateLimit, slot);
          }
          await ctx.runMutation(internal.participants.markEmailCodeEnabled, {
            authUserId: user.id,
            name: user.name,
            avatarUrl: user.image ?? null,
            nowMs: now(),
          });
        } else if (hookCtx.path === "/email-otp/verify-email" && pendingEmailLinkUserId) {
          const userId = pendingEmailLinkUserId;
          pendingEmailLinkUserId = null;
          const verified = verifyEmailSuccessSchema.safeParse(hookCtx.context.returned);
          if (verified.success && verified.data.user.id === userId) {
            for (const [key, slot] of pendingVerifySlot.entries()) {
              if (key.startsWith("email-verification:")) {
                await ctx.runMutation(internal.participants.releaseRateLimit, slot);
              }
            }
            await ctx.runMutation(internal.participants.markEmailCodeEnabled, {
              authUserId: userId,
              nowMs: now(),
            });
          }
        }
      }),
    },
    plugins: [
      convex({
        authConfig: createCommunityAuthConfig(config.convexSiteUrl),
        options: { basePath: communityAuthBasePath },
      }),
      crossDomain({ siteUrl: config.siteUrl }),
      communityEmailOtpPlugin,
    ],
  });
}

export const createAuth = (ctx: GenericCtx<DataModel>) => createCommunityAuth(ctx);

export const methods = query({
  args: {},
  returns: v.object({
    providers: v.array(
      v.object({
        id: v.union(v.literal("github"), v.literal("google")),
      }),
    ),
    emailCode: v.boolean(),
  }),
  handler: async () => {
    const config = readCommunityAuthConfig();
    return {
      providers: config.methods.providers.map((provider) => ({ id: provider.id })),
      emailCode: config.methods.emailCode,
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
      emailCodeEnabled: v.boolean(),
      linkedProviders: v.array(
        v.object({
          providerId: v.union(v.literal("github"), v.literal("google")),
          linkedAt: v.number(),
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
    const authUser = await authComponent.safeGetAuthUser(ctx);
    if (!authUser) {
      return {
        authenticated: false as const,
        participant: null,
      };
    }
    const authUserId = convexId(authUser);
    const [actor, bootstrap, accountsRaw] = await Promise.all([
      resolveActor(ctx),
      getBootstrapAvailability(ctx),
      ctx.runQuery(components.betterAuth.adapter.findMany, {
        model: "account",
        where: [{ field: "userId", value: authUserId }],
        paginationOpts: { cursor: null, numItems: 20 },
      }) as Promise<unknown>,
    ]);
    const existing = actor.authenticated ? actor.participant : null;
    const avatarUrl = sanitizeAvatarUrl(authUser.image);
    const participant = existing
      ? toPublicParticipant(existing)
      : {
          handle: `p_${authUserId.slice(0, 12)}`,
          displayName: sanitizePublicDisplayName(authUser.name),
          ...(avatarUrl ? { avatarUrl } : {}),
        };
    const parsedAccounts = linkedAccountsPageSchema.safeParse(accountsRaw);
    const linkedProviders: { providerId: CommunitySocialProviderId; linkedAt: number }[] = [];
    if (parsedAccounts.success) {
      for (const account of parsedAccounts.data.page) {
        if (account.providerId === "github" || account.providerId === "google") {
          linkedProviders.push({
            providerId: account.providerId,
            linkedAt: account.createdAt,
          });
        }
      }
    }
    return {
      authenticated: true as const,
      participant,
      email: authUser.email,
      emailCodeEnabled: existing?.emailCodeEnabled ?? false,
      linkedProviders,
      access: {
        suspended: actor.authenticated ? actor.suspended : false,
        suspendedBoardIds: actor.authenticated ? [...actor.suspendedBoardIds] : [],
        isOwner: actor.authenticated ? actor.isOwner : false,
        maintainerBoardIds: actor.authenticated ? [...actor.maintainerBoardIds] : [],
        hasOwner: bootstrap.hasOwner,
        canClaimBootstrap:
          actor.authenticated &&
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
