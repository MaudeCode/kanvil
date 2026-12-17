import { generateKeyPairSync, sign } from "node:crypto";
import { register as registerBetterAuth } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import {
  COMMUNITY_COOKIE_PREFIX,
  COMMUNITY_OTP_EXPIRES_SECONDS,
  COMMUNITY_OTP_WINDOW_MS,
} from "./auth";
import { communityAuthBasePath } from "./auth.config";
import type { CommunityAuthEnvInput } from "./authEnv";
import { createResendMailAdapter, type CommunityMailMessage } from "./mail";
import { redactLogValue, redactSensitiveText, redactUrl } from "./redaction";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);

const siteUrl = "https://community.example.test";
const convexSiteUrl = "https://community-convex.example.test";

const baseEnv: Record<string, string> = {
  COMMUNITY_SITE_URL: siteUrl,
  CONVEX_SITE_URL: convexSiteUrl,
  COMMUNITY_AUTH_SECRET: "community-only-signing-secret-0123456789abcdef",
  COMMUNITY_GITHUB_CLIENT_ID: "community-github-client-id",
  COMMUNITY_GITHUB_CLIENT_SECRET: "community-github-client-secret",
  COMMUNITY_GOOGLE_CLIENT_ID: "community-google-client-id",
  COMMUNITY_GOOGLE_CLIENT_SECRET: "community-google-client-secret",
  COMMUNITY_RESEND_API_KEY: "re_test_secret_1234567890",
  COMMUNITY_EMAIL_FROM: "Kanvil Community <no-reply@community.example.test>",
};

interface FakeOAuthIdentity {
  id: string;
  email: string;
  verified: boolean;
  name?: string | undefined;
  invalid?: "signature" | "audience" | undefined;
  providerError?: boolean | undefined;
}

const resendPayloadSchema = z.object({
  from: z.string(),
  to: z.array(z.string()),
  subject: z.string(),
  text: z.string(),
});

function encodeIdentity(identity: FakeOAuthIdentity): string {
  return Buffer.from(JSON.stringify(identity)).toString("base64url");
}

function decodeIdentity(code: string): FakeOAuthIdentity | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(code, "base64url").toString("utf8"));
    return z
      .object({
        id: z.string(),
        email: z.string(),
        verified: z.boolean(),
        name: z.string().optional(),
        invalid: z.enum(["signature", "audience"]).optional(),
        providerError: z.boolean().optional(),
      })
      .parse(parsed);
  } catch {
    return null;
  }
}

const sessionResponseSchema = z
  .object({
    session: z.object({ id: z.string(), token: z.string(), userId: z.string() }),
    user: z.object({ id: z.string(), email: z.string(), name: z.string() }),
  })
  .nullable();

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function createFakeProvidersAndMail(googleClientId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "fake-community-google",
    alg: "RS256",
  };
  const sentMail: CommunityMailMessage[] = [];
  let failMail = false;

  function signGoogleIdToken(claims: Record<string, unknown>, invalidSignature = false): string {
    const header = Buffer.from(
      JSON.stringify({ alg: "RS256", kid: "fake-community-google" }),
    ).toString("base64url");
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const body = `${header}.${payload}`;
    const signature = sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url");
    return `${body}.${invalidSignature ? "invalid-signature" : signature}`;
  }

  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const href = decodeURIComponent(url.href);

    if (href === "https://api.resend.com/emails") {
      if (failMail) {
        return jsonResponse({ message: "upstream outage for re_test_secret_1234567890" }, 502);
      }
      const payload = resendPayloadSchema.parse(await req.json());
      sentMail.push({
        to: payload.to[0] ?? "",
        subject: payload.subject,
        text: payload.text,
      });
      return jsonResponse({ id: `email_${sentMail.length}` }, 200);
    }

    if (
      href === "https://github.com/login/oauth/access_token" ||
      href === "https://oauth2.googleapis.com/token"
    ) {
      const form = new URLSearchParams(await req.text());
      const code = form.get("code") ?? "";
      const identity = decodeIdentity(code);
      if (!identity) return jsonResponse({ error: "bad_verification_code" }, 400);
      if (identity.providerError) return jsonResponse({ error: "server_error" }, 502);
      const nowSeconds = Math.floor(Date.now() / 1000);
      return jsonResponse({
        access_token: code,
        token_type: "Bearer",
        expires_in: 300,
        ...(url.hostname === "oauth2.googleapis.com"
          ? {
              id_token: signGoogleIdToken(
                {
                  iss: "https://accounts.google.com",
                  aud: identity.invalid === "audience" ? "other-google-client" : googleClientId,
                  sub: identity.id,
                  email: identity.email,
                  email_verified: identity.verified,
                  name: identity.name ?? "Google Member",
                  iat: nowSeconds,
                  exp: nowSeconds + 300,
                },
                identity.invalid === "signature",
              ),
            }
          : {}),
      });
    }

    if (href === "https://www.googleapis.com/oauth2/v3/certs") {
      return jsonResponse({ keys: [jwk] });
    }

    const authHeader = req.headers.get("authorization") ?? "";
    const identity = decodeIdentity(authHeader.replace(/^Bearer /i, ""));
    if (!identity) return jsonResponse({}, 401);

    if (href === "https://api.github.com/user") {
      return jsonResponse({
        id: Number(identity.id),
        login: `gh-${identity.id}`,
        name: identity.name ?? "GitHub Member",
        email: null,
      });
    }
    if (href === "https://api.github.com/user/emails") {
      return jsonResponse([{ email: identity.email, primary: true, verified: identity.verified }]);
    }
    return jsonResponse({ error: "unexpected_url", href }, 404);
  };

  return {
    fetchImpl,
    sentMail,
    setFailMail(value: boolean) {
      failMail = value;
    },
  };
}

function extractOtpCode(message: CommunityMailMessage): string {
  const match = /\b(\d{6})\b/.exec(message.text);
  if (!match?.[1]) throw new Error(`Expected 6-digit code in email: ${message.text}`);
  return match[1];
}

function extractActiveCookies(response: Response): string {
  const crossDomainHeader = response.headers.get("set-better-auth-cookie");
  const rawCookies = crossDomainHeader ? [crossDomainHeader] : response.headers.getSetCookie();
  return rawCookies
    .flatMap((header) => header.split(/,(?=[^;,]+=)/))
    .map((entry) => entry.trim().split(";")[0] ?? "")
    .filter((pair) => {
      const idx = pair.indexOf("=");
      return idx > 0 && pair.slice(idx + 1).length > 0;
    })
    .join("; ");
}

function stubCommunityEnv(env: CommunityAuthEnvInput) {
  const keys = new Set([
    ...Object.keys(baseEnv),
    ...Object.keys(env),
    "COMMUNITY_TRUSTED_ORIGINS",
    "COMMUNITY_BOOTSTRAP_TOKEN",
  ]);
  for (const key of keys) {
    const value = Reflect.get(env, key);
    vi.stubEnv(key, typeof value === "string" ? value : "");
  }
}

function createHarness(env: CommunityAuthEnvInput = baseEnv) {
  stubCommunityEnv(env);
  const providers = createFakeProvidersAndMail(env.COMMUNITY_GOOGLE_CLIENT_ID ?? "");
  vi.stubGlobal("fetch", providers.fetchImpl);

  const t = convexTest(schema, modules);
  registerBetterAuth(t);

  async function authFetch(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      cookie?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    headers.set("Origin", siteUrl);
    if (init.cookie) {
      headers.set("Better-Auth-Cookie", init.cookie);
    }
    if (init.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    return await t.fetch(`${communityAuthBasePath}${path}`, {
      method,
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  }

  async function completeOAuthFlow(
    provider: "github" | "google",
    identity: FakeOAuthIdentity,
    opts: {
      link?: boolean;
      cookie?: string;
      callbackURL?: string;
      errorCallbackURL?: string;
    } = {},
  ) {
    const startPath = opts.link ? "/link-social" : "/sign-in/social";
    const startRes = await authFetch(startPath, {
      method: "POST",
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      body: {
        provider,
        callbackURL: opts.callbackURL ?? "/xenon?status=planned",
        ...(opts.errorCallbackURL ? { errorCallbackURL: opts.errorCallbackURL } : {}),
      },
    });
    if (!startRes.ok) {
      return { startRes, callbackRes: null, verifyRes: null, cookie: "", location: null };
    }
    const startJson = z.object({ url: z.string() }).parse(await startRes.json());
    const authUrl = new URL(startJson.url);
    const state = authUrl.searchParams.get("state") ?? "";
    const code = encodeIdentity(identity);

    const callbackRes = await authFetch(
      `/callback/${provider}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      {
        method: "GET",
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
      },
    );
    const location = callbackRes.headers.get("location");
    if (!location) {
      return { startRes, callbackRes, verifyRes: null, cookie: "", location: null };
    }
    const redirectUrl = new URL(location);
    const ott = redirectUrl.searchParams.get("ott");
    if (!ott) {
      return { startRes, callbackRes, verifyRes: null, cookie: "", location };
    }
    const verifyRes = await authFetch("/cross-domain/one-time-token/verify", {
      method: "POST",
      headers: { "Better-Auth-Cookie": opts.cookie ?? "" },
      body: { token: ott },
    });
    const cookie = extractActiveCookies(verifyRes);
    return { startRes, callbackRes, verifyRes, cookie, location };
  }

  async function getSession(cookie: string) {
    const res = await authFetch("/get-session", { method: "GET", cookie });
    return sessionResponseSchema.parse(await res.json());
  }

  return { t, authFetch, completeOAuthFlow, getSession, providers };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("community authentication via Convex Better Auth adapter", () => {
  it("reports only configured sign-in methods and refuses unconfigured ones", async () => {
    const { t, authFetch } = createHarness({
      COMMUNITY_SITE_URL: siteUrl,
      CONVEX_SITE_URL: convexSiteUrl,
      COMMUNITY_AUTH_SECRET: baseEnv.COMMUNITY_AUTH_SECRET,
      COMMUNITY_GITHUB_CLIENT_ID: "gh-only-id",
      COMMUNITY_GITHUB_CLIENT_SECRET: "gh-only-secret",
    });

    expect(await t.query(api.auth.methods, {})).toEqual({
      providers: [{ id: "github" }],
      emailCode: false,
    });

    const googleRes = await authFetch("/sign-in/social", {
      method: "POST",
      body: { provider: "google", callbackURL: "/" },
    });
    expect(googleRes.status).toBe(403);

    const emailRes = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "guest@example.test", type: "sign-in" },
    });
    expect(emailRes.status).toBe(403);

    const passwordRes = await authFetch("/sign-in/email", {
      method: "POST",
      body: { email: "guest@example.test", password: "not-supported-password" },
    });
    expect(passwordRes.status).toBe(404);
  });

  it("creates one participant on initial GitHub login, reuses it on repeat login, preserves return path, separates public profile, and invalidates on sign-out", async () => {
    const { t, authFetch, completeOAuthFlow, getSession } = createHarness();

    const first = await completeOAuthFlow(
      "github",
      { id: "1001", email: "alice@example.test", verified: true, name: "Alice Forge" },
      { callbackURL: "/xenon?status=planned&sort=recent" },
    );
    expect(first.startRes.status).toBe(200);
    expect(first.callbackRes?.status).toBe(302);
    expect(first.location).toContain(`${siteUrl}/xenon?status=planned&sort=recent`);
    expect(first.cookie).toContain(`${COMMUNITY_COOKIE_PREFIX}.session_token=`);

    const session1 = await getSession(first.cookie);
    expect(session1?.user.email).toBe("alice@example.test");

    // Verify Convex viewer & public profile separation.
    const asAlice = t.withIdentity({
      subject: session1!.user.id,
      sessionId: session1!.session.id,
    });
    const viewer = await asAlice.query(api.auth.viewer, {});
    expect(viewer.authenticated).toBe(true);
    if (!viewer.authenticated) throw new Error("Expected authenticated viewer");
    expect(viewer.participant.displayName).toBe("Alice Forge");
    expect(viewer.email).toBe("alice@example.test");
    expect(viewer.emailCodeEnabled).toBe(false);
    expect(viewer.linkedProviders.map((p) => p.providerId)).toEqual(["github"]);

    // Public profile exposes ONLY handle and displayName (never email, authUserId, or provider IDs).
    const publicProfile = await t.query(api.participants.publicProfile, {
      handle: viewer.participant.handle,
    });
    expect(publicProfile).toEqual({
      handle: viewer.participant.handle,
      displayName: "Alice Forge",
    });
    expect(Object.keys(publicProfile ?? {}).toSorted()).toEqual(["displayName", "handle"]);

    // Updating public display name works for owner, refuses email-shaped display name and guests.
    const renamed = await asAlice.mutation(api.participants.updateDisplayName, {
      displayName: "Alice F.",
    });
    expect(renamed.displayName).toBe("Alice F.");
    await expect(
      asAlice.mutation(api.participants.updateDisplayName, { displayName: "alice@example.test" }),
    ).rejects.toThrow();
    await expect(
      t.mutation(api.participants.updateDisplayName, { displayName: "Guest Intruder" }),
    ).rejects.toThrow();

    // Returning GitHub login on another board reuses the exact same participant.
    const second = await completeOAuthFlow(
      "github",
      { id: "1001", email: "alice@example.test", verified: true, name: "Alice Forge" },
      { callbackURL: "/talaria/roadmap" },
    );
    expect(second.location).toContain(`${siteUrl}/talaria/roadmap`);
    const session2 = await getSession(second.cookie);
    expect(session2?.user.id).toBe(session1?.user.id);
    const participantRows = await t.run((ctx) => ctx.db.query("participants").collect());
    expect(participantRows).toHaveLength(1);
    expect(participantRows[0]?.displayName).toBe("Alice F.");

    // Sign-out invalidates the session on the server and drops Convex viewer auth.
    const signOutRes = await authFetch("/sign-out", { method: "POST", cookie: first.cookie });
    expect(signOutRes.status).toBe(200);
    expect(await getSession(first.cookie)).toBeNull();
    expect(await asAlice.query(api.auth.viewer, {})).toEqual({
      authenticated: false,
      participant: null,
    });
  });

  it("verifies Google ID tokens and refuses invalid signatures, audiences, and unverified emails", async () => {
    const { completeOAuthFlow, getSession } = createHarness();

    const valid = await completeOAuthFlow("google", {
      id: "g-2001",
      email: "grace@example.test",
      verified: true,
      name: "Grace Hopper",
    });
    const session = await getSession(valid.cookie);
    expect(session?.user.email).toBe("grace@example.test");

    const badSig = await completeOAuthFlow("google", {
      id: "g-2002",
      email: "bad-sig@example.test",
      verified: true,
      invalid: "signature",
    });
    expect(badSig.cookie).toBe("");
    expect(badSig.location).toContain("error=");

    const badAud = await completeOAuthFlow("google", {
      id: "g-2003",
      email: "bad-aud@example.test",
      verified: true,
      invalid: "audience",
    });
    expect(badAud.cookie).toBe("");
    expect(badAud.location).toContain("error=");

    const unverified = await completeOAuthFlow("github", {
      id: "1099",
      email: "unverified@example.test",
      verified: false,
    });
    expect(unverified.cookie).toBe("");
    expect(unverified.location).toContain("error=email_not_verified");
  });

  it("blocks email-only takeover, requires authenticated explicit linking, and rejects linking collisions", async () => {
    const { t, authFetch, completeOAuthFlow, getSession, providers } = createHarness();

    // Alice signs up with GitHub.
    const aliceGithub = await completeOAuthFlow("github", {
      id: "3001",
      email: "alice@example.test",
      verified: true,
      name: "Alice",
    });
    const aliceSession = await getSession(aliceGithub.cookie);
    expect(aliceSession).not.toBeNull();

    // Signed-out Google login with Alice's exact verified email MUST be refused (no implicit linking).
    const takeoverGoogle = await completeOAuthFlow("google", {
      id: "g-3001",
      email: "alice@example.test",
      verified: true,
      name: "Alice Google",
    });
    expect(takeoverGoogle.cookie).toBe("");
    expect(takeoverGoogle.location).toContain("error=account_not_linked");

    // Signed-out Email Code for Alice's GitHub-only account returns success without sending mail or leaking existence.
    const takeoverSend = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "alice@example.test", type: "sign-in" },
    });
    expect(takeoverSend.status).toBe(200);
    expect(providers.sentMail).toHaveLength(0);

    // Unauthenticated /link-social is rejected.
    const unauthLink = await authFetch("/link-social", {
      method: "POST",
      body: { provider: "google", callbackURL: "/" },
    });
    expect(unauthLink.status).toBe(401);

    // Authenticated Alice explicitly links Google (even with a different email).
    const linked = await completeOAuthFlow(
      "google",
      { id: "g-3001", email: "alice.alt@example.test", verified: true, name: "Alice Google" },
      { link: true, cookie: aliceGithub.cookie, callbackURL: "/xenon" },
    );
    expect(linked.callbackRes?.status).toBe(302);
    expect(linked.location).not.toContain("error=");

    const asAlice = t.withIdentity({
      subject: aliceSession!.user.id,
      sessionId: aliceSession!.session.id,
    });
    const aliceViewer = await asAlice.query(api.auth.viewer, {});
    expect(aliceViewer.authenticated).toBe(true);
    if (!aliceViewer.authenticated) throw new Error("Expected authenticated viewer");
    expect(aliceViewer.linkedProviders.map((p) => p.providerId).toSorted()).toEqual([
      "github",
      "google",
    ]);

    // Now Google signs into Alice's existing participant cleanly.
    const aliceGoogleLogin = await completeOAuthFlow("google", {
      id: "g-3001",
      email: "alice.alt@example.test",
      verified: true,
    });
    const aliceGoogleSession = await getSession(aliceGoogleLogin.cookie);
    expect(aliceGoogleSession?.user.id).toBe(aliceSession?.user.id);

    // Bob creates his own account and tries to explicitly link Alice's GitHub identity -> collision refused!
    const bobGithub = await completeOAuthFlow("github", {
      id: "3002",
      email: "bob@example.test",
      verified: true,
      name: "Bob",
    });
    const bobSession = await getSession(bobGithub.cookie);
    expect(bobSession?.user.id).not.toBe(aliceSession?.user.id);

    const collision = await completeOAuthFlow(
      "github",
      { id: "3001", email: "alice@example.test", verified: true },
      { link: true, cookie: bobGithub.cookie, callbackURL: "/xenon" },
    );
    expect(collision.location).toContain("error=account_already_linked_to_different_user");

    // Authenticated Alice explicitly links Email Code using `email-verification` purpose.
    const linkCodeRes = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      cookie: aliceGithub.cookie,
      body: { email: "alice@example.test", type: "email-verification" },
    });
    expect(linkCodeRes.status).toBe(200);
    expect(providers.sentMail).toHaveLength(1);
    const linkOtp = extractOtpCode(providers.sentMail[0]!);

    // Purpose binding: an `email-verification` code CANNOT be redeemed at `/sign-in/email-otp`.
    const wrongPurposeRes = await authFetch("/sign-in/email-otp", {
      method: "POST",
      body: { email: "alice@example.test", otp: linkOtp },
    });
    expect(wrongPurposeRes.status).toBe(400);

    // A wrong OTP at `/email-otp/verify-email` MUST NOT enable email-code sign-in.
    const wrongLinkOtp = linkOtp === "000000" ? "111111" : "000000";
    const badVerifyLinkRes = await authFetch("/email-otp/verify-email", {
      method: "POST",
      cookie: aliceGithub.cookie,
      body: { email: "alice@example.test", otp: wrongLinkOtp },
    });
    expect(badVerifyLinkRes.status).toBe(400);
    const stillDisabledViewer = await asAlice.query(api.auth.viewer, {});
    expect(stillDisabledViewer.authenticated && stillDisabledViewer.emailCodeEnabled).toBe(false);

    // Redeeming at `/email-otp/verify-email` while authenticated enables email-code sign-in for Alice.
    const verifyLinkRes = await authFetch("/email-otp/verify-email", {
      method: "POST",
      cookie: aliceGithub.cookie,
      body: { email: "alice@example.test", otp: linkOtp },
    });
    expect(verifyLinkRes.status).toBe(200);

    const updatedViewer = await asAlice.query(api.auth.viewer, {});
    expect(updatedViewer.authenticated && updatedViewer.emailCodeEnabled).toBe(true);
  });

  it("enforces short-lived single-use email codes, address binding, attempt caps, request throttling, and safe mail failure handling", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
    const errorLogs: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errorLogs.push(args);
    });
    const { t, authFetch, getSession, providers } = createHarness();

    // 1. Initial email-code sign-in creates a participant with safe display name (never raw email).
    const send1 = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "carol@example.test", type: "sign-in" },
    });
    expect(send1.status).toBe(200);
    expect(providers.sentMail).toHaveLength(1);
    const code1 = extractOtpCode(providers.sentMail[0]!);

    // Address binding: Carol's code does NOT work for Dave.
    const wrongAddress = await authFetch("/sign-in/email-otp", {
      method: "POST",
      body: { email: "dave@example.test", otp: code1 },
    });
    expect(wrongAddress.status).toBe(400);

    // Valid code creates Carol's account and session.
    const signIn1 = await authFetch("/sign-in/email-otp", {
      method: "POST",
      body: { email: "carol@example.test", otp: code1 },
    });
    expect(signIn1.status).toBe(200);
    const carolCookie = extractActiveCookies(signIn1);
    const carolSession = await getSession(carolCookie);
    expect(carolSession?.user.email).toBe("carol@example.test");

    const participant = await t.query(internal.participants.getByAuthUserId, {
      authUserId: carolSession!.user.id,
    });
    expect(participant?.emailCodeEnabled).toBe(true);
    expect(participant?.displayName).toBe("Community member");

    // Single-use: replaying code1 fails.
    const replay = await authFetch("/sign-in/email-otp", {
      method: "POST",
      body: { email: "carol@example.test", otp: code1 },
    });
    expect(replay.status).toBe(400);

    // Returning email-code login reuses Carol's existing user and participant.
    const sendReturn = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "carol@example.test", type: "sign-in" },
    });
    expect(sendReturn.status).toBe(200);
    const returnCode = extractOtpCode(providers.sentMail[1]!);
    const signInReturn = await authFetch("/sign-in/email-otp", {
      method: "POST",
      body: { email: "carol@example.test", otp: returnCode },
    });
    expect(signInReturn.status).toBe(200);
    const returnSession = await getSession(extractActiveCookies(signInReturn));
    expect(returnSession?.user.id).toBe(carolSession?.user.id);
    const carolParticipants = await t.run((ctx) => ctx.db.query("participants").collect());
    expect(carolParticipants).toHaveLength(1);

    // 2. Expiry with controlled clock.
    const send2 = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "carol@example.test", type: "sign-in" },
    });
    expect(send2.status).toBe(200);
    const code2 = extractOtpCode(providers.sentMail[2]!);
    vi.advanceTimersByTime(COMMUNITY_OTP_EXPIRES_SECONDS * 1000 + 1000);
    const expiredRes = await authFetch("/sign-in/email-otp", {
      method: "POST",
      body: { email: "carol@example.test", otp: code2 },
    });
    expect(expiredRes.status).toBe(400);

    // 3. Verification attempt cap (3 wrong guesses lock out even the real code).
    const send3 = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "eve@example.test", type: "sign-in" },
    });
    expect(send3.status).toBe(200);
    const eveCode = extractOtpCode(providers.sentMail[3]!);
    const wrongCode = eveCode === "000000" ? "111111" : "000000";
    for (let i = 0; i < 3; i++) {
      const attempt = await authFetch("/sign-in/email-otp", {
        method: "POST",
        body: { email: "eve@example.test", otp: wrongCode },
      });
      expect(attempt.status).toBe(400);
    }
    const lockedRes = await authFetch("/sign-in/email-otp", {
      method: "POST",
      body: { email: "eve@example.test", otp: eveCode },
    });
    expect(lockedRes.status).toBe(403);

    // 4. Request throttling (3 requests per 15m window -> 4th returns 429; recovers after window).
    for (let i = 0; i < 3; i++) {
      const res = await authFetch("/email-otp/send-verification-otp", {
        method: "POST",
        body: { email: "frank@example.test", type: "sign-in" },
      });
      expect(res.status).toBe(200);
    }
    const throttled = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "frank@example.test", type: "sign-in" },
    });
    expect(throttled.status).toBe(429);

    vi.advanceTimersByTime(COMMUNITY_OTP_WINDOW_MS + 1000);
    const afterWindow = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "frank@example.test", type: "sign-in" },
    });
    expect(afterWindow.status).toBe(200);

    // 5. Provider failure releases throttle slot, returns 503, and redacts sensitive fields from logs.
    providers.setFailMail(true);
    const failedSend = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "heidi@example.test", type: "sign-in" },
    });
    expect(failedSend.status).toBe(503);
    const serializedLogs = JSON.stringify(errorLogs);
    expect(serializedLogs).not.toContain("heidi@example.test");
    expect(serializedLogs).not.toContain("re_test_secret_1234567890");

    // 6. Unused email-otp endpoints stay closed.
    const unused = await authFetch("/email-otp/request-password-reset", {
      method: "POST",
      body: { email: "carol@example.test" },
    });
    expect(unused.status).toBe(404);

    // 7. Cross-address rate limits (per-source and instance-wide) and stale-bucket cleanup.
    providers.setFailMail(false);
    vi.advanceTimersByTime(COMMUNITY_OTP_WINDOW_MS + 1000);

    // Rotating distinct addresses from one client source hits the per-source cap (10).
    for (let i = 0; i < 10; i++) {
      const res = await authFetch("/email-otp/send-verification-otp", {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.10" },
        body: { email: `source-rot-${i}@example.test`, type: "sign-in" },
      });
      expect(res.status).toBe(200);
    }
    const sourceThrottled = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      headers: { "X-Forwarded-For": "203.0.113.10" },
      body: { email: "source-rot-blocked@example.test", type: "sign-in" },
    });
    expect(sourceThrottled.status).toBe(429);

    // Rotating both addresses and client sources still hits the instance-wide cap (30 total).
    for (let i = 10; i < 30; i++) {
      const res = await authFetch("/email-otp/send-verification-otp", {
        method: "POST",
        headers: { "X-Forwarded-For": `203.0.113.${i + 20}` },
        body: { email: `global-rot-${i}@example.test`, type: "sign-in" },
      });
      expect(res.status).toBe(200);
    }
    const mailCountAtCap = providers.sentMail.length;
    const rowsAtCap = await t.run((ctx) => ctx.db.query("authRateLimits").collect());
    const globalThrottled = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      headers: { "X-Forwarded-For": "203.0.113.250" },
      body: { email: "global-rot-blocked@example.test", type: "sign-in" },
    });
    expect(globalThrottled.status).toBe(429);
    expect(providers.sentMail).toHaveLength(mailCountAtCap);
    const rowsAfterBlocked = await t.run((ctx) => ctx.db.query("authRateLimits").collect());
    expect(rowsAfterBlocked).toHaveLength(rowsAtCap.length);

    // Advancing past the window prunes expired authRateLimits buckets on subsequent requests.
    vi.advanceTimersByTime(COMMUNITY_OTP_WINDOW_MS + 1000);
    const recoveredSend = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "fresh-after-expiry@example.test", type: "sign-in" },
    });
    expect(recoveredSend.status).toBe(200);
    const rowsAfterPrune = await t.run((ctx) => ctx.db.query("authRateLimits").collect());
    expect(rowsAfterPrune.length).toBeLessThan(rowsAtCap.length);
  });

  it("refuses unsafe redirect origins and handles OAuth cancellation and provider errors cleanly", async () => {
    const { authFetch, completeOAuthFlow } = createHarness();

    for (const badRedirect of [
      "https://evil.example/steal",
      "//evil.example/steal",
      "/\\evil.example/steal",
      "javascript:alert(1)",
    ]) {
      const res = await authFetch("/sign-in/social", {
        method: "POST",
        body: { provider: "github", callbackURL: badRedirect },
      });
      expect(res.status).toBe(400);
    }

    // OAuth provider failure returns cleanly to siteUrl with error param and no session cookie.
    const providerFailure = await completeOAuthFlow("github", {
      id: "4001",
      email: "fail@example.test",
      verified: true,
      providerError: true,
    });
    expect(providerFailure.cookie).toBe("");
    expect(providerFailure.location).toContain(siteUrl);
    expect(providerFailure.location).toContain("error=");

    // OAuth user cancellation (`error=access_denied`) redirects without creating a session.
    const startRes = await authFetch("/sign-in/social", {
      method: "POST",
      body: { provider: "github", callbackURL: "/xenon" },
    });
    const startJson = z.object({ url: z.string() }).parse(await startRes.json());
    const state = new URL(startJson.url).searchParams.get("state") ?? "";
    const cancelledRes = await authFetch(
      `/callback/github?error=access_denied&state=${encodeURIComponent(state)}`,
      { method: "GET" },
    );
    expect(cancelledRes.status).toBe(302);
    expect(cancelledRes.headers.get("location")).toContain("error=access_denied");
    expect(extractActiveCookies(cancelledRes)).not.toContain("session_token=");
  });

  it("sends email via Resend mail adapter and redacts sensitive fields on error and log helpers", async () => {
    const requests: { url: string; auth: string | null; body: unknown }[] = [];
    const okAdapter = createResendMailAdapter({
      apiKey: "re_live_secret_token_9999",
      from: "Community <no-reply@community.example.test>",
      apiUrl: "https://resend.example.test/emails",
      fetchImpl: async (input, init) => {
        const req = new Request(input, init);
        requests.push({
          url: req.url,
          auth: req.headers.get("authorization"),
          body: await req.json(),
        });
        return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
      },
    });
    await okAdapter.send({
      to: "user@example.test",
      subject: "Your code",
      text: "Code is 482910",
    });
    expect(requests).toEqual([
      {
        url: "https://resend.example.test/emails",
        auth: "Bearer re_live_secret_token_9999",
        body: {
          from: "Community <no-reply@community.example.test>",
          to: ["user@example.test"],
          subject: "Your code",
          text: "Code is 482910",
        },
      },
    ]);

    const failingAdapter = createResendMailAdapter({
      apiKey: "re_live_secret_token_9999",
      from: "Community <no-reply@community.example.test>",
      apiUrl: "https://resend.example.test/emails",
      fetchImpl: async () => new Response("rate limited", { status: 500 }),
    });
    await expect(
      failingAdapter.send({ to: "secret@example.test", subject: "Code", text: "123456" }),
    ).rejects.toThrow("Email delivery failed with status 500");

    expect(
      redactSensitiveText(
        "Failed for alice@example.test with code 654321 and Bearer tok_abc and re_secret_12345678",
      ),
    ).toBe(
      "Failed for [redacted-email] with code [redacted-code] and Bearer [redacted] and [redacted-key]",
    );
    expect(redactUrl("https://community.example.test/xenon?ott=secret123&status=planned")).toBe(
      "https://community.example.test/xenon?ott=%5Bredacted%5D&status=planned",
    );
    expect(redactLogValue({ email: "a@b.test", nested: { otp: "123456", ok: true } })).toEqual({
      email: "[redacted]",
      nested: { otp: "[redacted]", ok: true },
    });
  });

  it("fails closed when COMMUNITY_SITE_URL is missing and reports non-secret deployment diagnostics", async () => {
    const missing = createHarness({
      CONVEX_SITE_URL: convexSiteUrl,
      COMMUNITY_AUTH_SECRET: "short",
      COMMUNITY_GITHUB_CLIENT_ID: "gh-only-id",
      COMMUNITY_TRUSTED_ORIGINS: "https://*.wildcard.invalid",
    });

    await expect(
      missing.authFetch("/sign-in/social", {
        method: "POST",
        body: { provider: "github", callbackURL: "/" },
      }),
    ).rejects.toThrow("COMMUNITY_SITE_URL");

    const missingCheck = await missing.t.query(internal.access.deploymentCheck, {});
    expect(missingCheck.ok).toBe(false);
    expect(missingCheck.siteUrl).toBeNull();
    expect(missingCheck.issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("COMMUNITY_SITE_URL"),
        expect.stringContaining("COMMUNITY_AUTH_SECRET"),
        expect.stringContaining("COMMUNITY_GITHUB_CLIENT_ID"),
        expect.stringContaining("COMMUNITY_TRUSTED_ORIGINS"),
      ]),
    );

    const healthy = createHarness();
    const healthyCheck = await healthy.t.query(internal.access.deploymentCheck, {});
    expect(healthyCheck).toEqual({
      ok: true,
      issues: [],
      siteUrl,
      convexSiteUrl,
      trustedOrigins: [siteUrl],
      methods: {
        providers: ["github", "google"],
        emailCode: true,
      },
      callbacks: {
        github: `${convexSiteUrl}${communityAuthBasePath}/callback/github`,
        google: `${convexSiteUrl}${communityAuthBasePath}/callback/google`,
      },
      hasOwner: false,
      bootstrapArmed: false,
      boardCount: 0,
    });
    const serialized = JSON.stringify(healthyCheck);
    expect(serialized).not.toContain(baseEnv.COMMUNITY_AUTH_SECRET);
    expect(serialized).not.toContain(baseEnv.COMMUNITY_GITHUB_CLIENT_SECRET);
    expect(serialized).not.toContain(baseEnv.COMMUNITY_GOOGLE_CLIENT_SECRET);
    expect(serialized).not.toContain(baseEnv.COMMUNITY_RESEND_API_KEY);
  });
});
