import { createCipheriv, createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  communityConvexModules as modules,
  extractMagicLinkCode,
  extractMagicLinkUrl,
  flushScheduledAuthMail,
  insertOAuthTicket,
  registerConvexAuth,
  runGithubOauthCallback,
  sessionIdentity,
} from "../scripts/test-convex-auth";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import { decryptOAuthTicketPayload } from "./auth";
import {
  COMMUNITY_OAUTH_CODE_PARAM,
  COMMUNITY_OAUTH_ERROR_PARAM,
  type CommunityAuthEnvInput,
  type CommunitySocialProviderId,
} from "./authEnv";
import { OAUTH_ONLY_NOTICE_TEXT } from "./authMail";
import { createResendMailAdapter, type CommunityMailMessage } from "./mail";
import { convexId } from "./participantsHelpers";
import { redactLogValue, redactSensitiveText, redactUrl } from "./redaction";
import schema from "./schema";

const siteUrl = "https://community.example.test";
const convexSiteUrl = "https://community-convex.example.test";

const baseEnv: Record<string, string> = {
  COMMUNITY_SITE_URL: siteUrl,
  CONVEX_SITE_URL: convexSiteUrl,
  CONVEX_CLOUD_URL: convexSiteUrl,
  COMMUNITY_AUTH_SECRET: "community-only-signing-secret-0123456789abcdef",
  COMMUNITY_GITHUB_CLIENT_ID: "community-github-client-id",
  COMMUNITY_GITHUB_CLIENT_SECRET: "community-github-client-secret",
  COMMUNITY_GOOGLE_CLIENT_ID: "community-google-client-id",
  COMMUNITY_GOOGLE_CLIENT_SECRET: "community-google-client-secret",
  COMMUNITY_RESEND_API_KEY: "re_test_secret_1234567890",
  COMMUNITY_EMAIL_FROM: "Kanvil Community <no-reply@community.example.test>",
  CLIENT_ID: "community-oauth-client-id",
  CLIENT_SECRET: "community-oauth-client-secret",
};

const resendPayloadSchema = z.object({
  from: z.string(),
  to: z.array(z.string()),
  subject: z.string(),
  text: z.string(),
});

const errorDataSchema = z.object({
  code: z.string(),
  message: z.string(),
});

async function captureCommunityError(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (error) {
    const rawData: unknown = error && typeof error === "object" ? Reflect.get(error, "data") : null;
    const parsed = errorDataSchema.safeParse(rawData);
    if (parsed.success) return parsed.data;
    throw new Error(`Unexpected non-community error: ${String(error)}`, { cause: error });
  }
  throw new Error("Expected community operation to reject, but it succeeded");
}

function sha256HexNode(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function encryptOAuthTicketPayloadNode(ticketCode: string, payload: unknown): string {
  const key = createHash("sha256")
    .update(`convex-auth-ticket-payload:${ticketCode}`, "utf8")
    .digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, tag]).toString("base64url");
}

function stubCommunityEnv(env: CommunityAuthEnvInput & Record<string, string | undefined>) {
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

function createHarness(env: CommunityAuthEnvInput & Record<string, string | undefined> = baseEnv) {
  stubCommunityEnv({
    CONVEX_CLOUD_URL: convexSiteUrl,
    CLIENT_ID: "community-oauth-client-id",
    CLIENT_SECRET: "community-oauth-client-secret",
    ...env,
  });

  const sentMail: CommunityMailMessage[] = [];
  let failMail = false;
  let failMailOnceCount = 0;

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url === "https://api.resend.com/emails") {
      if (failMail || failMailOnceCount > 0) {
        if (failMailOnceCount > 0) failMailOnceCount -= 1;
        return new Response(
          JSON.stringify({ message: "upstream outage for re_test_secret_1234567890" }),
          { status: 502, headers: { "Content-Type": "application/json" } },
        );
      }
      const payload = resendPayloadSchema.parse(await req.json());
      sentMail.push({
        to: payload.to[0] ?? "",
        subject: payload.subject,
        text: payload.text,
      });
      return new Response(JSON.stringify({ id: `email_${sentMail.length}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected external fetch during auth test: ${req.url}`);
  });

  const t = convexTest(schema, modules);
  registerConvexAuth(t);

  async function mintOAuthTicket(
    provider: CommunitySocialProviderId,
    state: string,
    identity: {
      id: string;
      email: string;
      verified: boolean;
      name?: string;
      avatarUrl?: string;
    },
  ): Promise<string> {
    const ticketCode = randomBytes(32).toString("base64url");
    const payload =
      provider === "github"
        ? {
            claims: {},
            userInfoResponses: {
              user: {
                id: Number(identity.id) || identity.id,
                login: `gh-${identity.id}`,
                name: identity.name ?? "GitHub Member",
                email: null,
                ...(identity.avatarUrl ? { avatar_url: identity.avatarUrl } : {}),
              },
              emails: [
                {
                  email: identity.email,
                  primary: true,
                  verified: identity.verified,
                },
              ],
            },
          }
        : {
            claims: {
              sub: identity.id,
              email: identity.email,
              email_verified: identity.verified,
              name: identity.name ?? "Google Member",
              ...(identity.avatarUrl ? { picture: identity.avatarUrl } : {}),
            },
            userInfoResponses: {},
          };
    const encryptedPayload = encryptOAuthTicketPayloadNode(ticketCode, payload);
    await insertOAuthTicket(t, provider, {
      stateHash: sha256HexNode(state),
      ticketCodeHash: sha256HexNode(ticketCode),
      encryptedPayload,
    });
    return ticketCode;
  }

  async function signInWithOAuth(
    provider: CommunitySocialProviderId,
    identity: {
      id: string;
      email: string;
      verified: boolean;
      name?: string;
      avatarUrl?: string;
    },
    redirectTo = `${siteUrl}/xenon?status=planned`,
  ) {
    const started =
      provider === "github"
        ? await t.mutation(api.auth.startSignInWithGithub, { redirectTo })
        : await t.mutation(api.auth.startSignInWithGoogle, { redirectTo });
    const code = await mintOAuthTicket(provider, started.state, identity);
    const completed =
      provider === "github"
        ? await t.mutation(api.auth.completeSignInWithGithub, { code, state: started.state })
        : await t.mutation(api.auth.completeSignInWithGoogle, { code, state: started.state });
    return { started, code, completed };
  }

  return {
    t,
    sentMail,
    setFailMail: (value: boolean) => {
      failMail = value;
    },
    failNextMails: (count: number) => {
      failMailOnceCount = count;
    },
    mintOAuthTicket,
    signInWithOAuth,
  };
}

function cborBytes(buf: Buffer) {
  if (buf.length < 24) return Buffer.concat([Buffer.from([0x40 | buf.length]), buf]);
  if (buf.length < 256) return Buffer.concat([Buffer.from([0x58, buf.length]), buf]);
  return Buffer.concat([Buffer.from([0x59, buf.length >> 8, buf.length & 0xff]), buf]);
}

function createVirtualAuthenticator(rpId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  if (typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    throw new Error("Expected P-256 JWK coordinates");
  }
  const xBytes = Buffer.from(jwk.x, "base64url");
  const yBytes = Buffer.from(jwk.y, "base64url");
  const cosePublicKey = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    xBytes,
    Buffer.from([0x22, 0x58, 0x20]),
    yBytes,
  ]);
  const credentialIdBytes = randomBytes(32);
  const credentialId = credentialIdBytes.toString("base64url");
  const rpIdHash = createHash("sha256").update(rpId).digest();
  let signCount = 0;

  const makeRegistrationResponse = (challenge: string, origin: string) => {
    const flags = Buffer.from([0x01 | 0x04 | 0x08 | 0x10 | 0x40]); // UP|UV|BE|BS|AT
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(signCount, 0);
    const aaguid = Buffer.from("fbfc3007154e4ecc8c0b6e020557d7bd", "hex");
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(credentialIdBytes.length, 0);
    const authData = Buffer.concat([
      rpIdHash,
      flags,
      counterBuf,
      aaguid,
      credIdLen,
      credentialIdBytes,
      cosePublicKey,
    ]);
    const attestationObject = Buffer.concat([
      Buffer.from([0xa3, 0x63]),
      Buffer.from("fmt"),
      Buffer.from([0x64]),
      Buffer.from("none"),
      Buffer.from([0x67]),
      Buffer.from("attStmt"),
      Buffer.from([0xa0, 0x68]),
      Buffer.from("authData"),
      cborBytes(authData),
    ]);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }),
    );
    return {
      id: credentialId,
      rawId: credentialId,
      type: "public-key" as const,
      response: {
        attestationObject: attestationObject.toString("base64url"),
        clientDataJSON: clientDataJSON.toString("base64url"),
        transports: ["internal", "hybrid"],
      },
      clientExtensionResults: {},
    };
  };

  const makeAuthenticationResponse = (challenge: string, origin: string) => {
    signCount += 1;
    const flags = Buffer.from([0x01 | 0x04 | 0x08 | 0x10]); // UP|UV|BE|BS
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(signCount, 0);
    const authenticatorData = Buffer.concat([rpIdHash, flags, counterBuf]);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }),
    );
    const clientDataHash = createHash("sha256").update(clientDataJSON).digest();
    const signature = sign(
      "sha256",
      Buffer.concat([authenticatorData, clientDataHash]),
      privateKey,
    );
    return {
      id: credentialId,
      rawId: credentialId,
      type: "public-key" as const,
      response: {
        authenticatorData: authenticatorData.toString("base64url"),
        clientDataJSON: clientDataJSON.toString("base64url"),
        signature: signature.toString("base64url"),
      },
      clientExtensionResults: {},
    };
  };

  return { credentialId, makeRegistrationResponse, makeAuthenticationResponse };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("community authentication via Convex Auth v2", () => {
  it("reports only configured sign-in methods and refuses unconfigured ones", async () => {
    const empty = createHarness({
      COMMUNITY_SITE_URL: siteUrl,
      CONVEX_SITE_URL: convexSiteUrl,
      COMMUNITY_AUTH_SECRET: baseEnv.COMMUNITY_AUTH_SECRET,
    });
    expect(await empty.t.query(api.auth.methods, {})).toEqual({
      providers: [],
      emailLink: false,
      passkey: false,
    });
    expect(
      (
        await captureCommunityError(() =>
          empty.t.mutation(api.auth.startSignInWithGithub, { redirectTo: siteUrl }),
        )
      ).code,
    ).toBe("provider_not_configured");
    expect(
      (
        await captureCommunityError(() =>
          empty.t.mutation(api.auth.sendEmailMagicLink, { email: "reader@example.test" }),
        )
      ).code,
    ).toBe("email_links_unavailable");
    expect(
      (await captureCommunityError(() => empty.t.mutation(api.auth.startPasskeySignIn, {}))).code,
    ).toBe("passkeys_unavailable");

    const githubAndEmail = createHarness({
      COMMUNITY_SITE_URL: siteUrl,
      CONVEX_SITE_URL: convexSiteUrl,
      COMMUNITY_AUTH_SECRET: baseEnv.COMMUNITY_AUTH_SECRET,
      COMMUNITY_GITHUB_CLIENT_ID: baseEnv.COMMUNITY_GITHUB_CLIENT_ID,
      COMMUNITY_GITHUB_CLIENT_SECRET: baseEnv.COMMUNITY_GITHUB_CLIENT_SECRET,
      COMMUNITY_RESEND_API_KEY: baseEnv.COMMUNITY_RESEND_API_KEY,
      COMMUNITY_EMAIL_FROM: baseEnv.COMMUNITY_EMAIL_FROM,
    });
    expect(await githubAndEmail.t.query(api.auth.methods, {})).toEqual({
      providers: [{ id: "github" }],
      emailLink: true,
      passkey: true,
    });
    expect(
      (
        await captureCommunityError(() =>
          githubAndEmail.t.mutation(api.auth.startSignInWithGoogle, { redirectTo: siteUrl }),
        )
      ).code,
    ).toBe("provider_not_configured");
  });

  it("creates one participant on initial GitHub login, reuses it on repeat login, separates public profile, rejects unverified email, and invalidates on sign-out", async () => {
    const { t, signInWithOAuth } = createHarness();

    // Unverified GitHub email must be rejected before creating any participant.
    const unverified = await signInWithOAuth("github", {
      id: "1000",
      email: "unverified@example.test",
      verified: false,
      name: "Unverified User",
    });
    expect(unverified.completed).toEqual({
      status: "error",
      userError: { error: "EMAIL_NOT_VERIFIED" },
    });

    // Verified GitHub login creates one participant and returns session tokens.
    const first = await signInWithOAuth("github", {
      id: "1001",
      email: "alice@example.test",
      verified: true,
      name: "Alice Builder",
      avatarUrl: "https://avatars.githubusercontent.com/u/1001",
    });
    const authorizeUrl = new URL(first.started.redirect);
    expect(authorizeUrl.origin).toBe("https://github.com");
    expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizeUrl.searchParams.get("state")).toBe(first.started.state);

    expect(first.completed.status).toBe("complete");
    if (first.completed.status !== "complete") throw new Error("Expected complete OAuth sign-in");

    // Replaying the consumed single-use OAuth ticket code must fail.
    const replay = await t.mutation(api.auth.completeSignInWithGithub, {
      code: first.code,
      state: first.started.state,
    });
    expect(replay).toEqual({
      status: "error",
      userError: { error: "INVALID_CODE" },
    });

    const asAlice = t.withIdentity(sessionIdentity(first.completed.tokens));
    expect(await asAlice.query(api.auth.isAuthenticated, {})).toBe(true);

    const viewer = await asAlice.query(api.auth.viewer, {});
    expect(viewer.authenticated).toBe(true);
    if (!viewer.authenticated) throw new Error("Expected authenticated viewer");
    expect(viewer.email).toBe("alice@example.test");
    expect(viewer.emailLinkEnabled).toBe(false);
    expect(viewer.linkedProviders.map((entry) => entry.providerId)).toEqual(["github"]);
    expect(viewer.participant.displayName).toBe("Alice Builder");

    // Public profile must never leak private email or linked auth metadata.
    const publicProfile = await t.query(api.participants.publicProfile, {
      handle: viewer.participant.handle,
    });
    expect(publicProfile).toEqual({
      handle: viewer.participant.handle,
      displayName: "Alice Builder",
      avatarUrl: "https://avatars.githubusercontent.com/u/1001",
    });
    expect(JSON.stringify(publicProfile)).not.toContain("alice@example.test");

    // Repeat GitHub login reuses the same participant without duplicating records,
    // even if the provider later reports the email as unverified.
    const second = await signInWithOAuth("github", {
      id: "1001",
      email: "alice@example.test",
      verified: false,
      name: "Alice Builder",
    });
    expect(second.completed.status).toBe("complete");
    if (second.completed.status !== "complete") throw new Error("Expected repeat sign-in");
    expect(second.completed.tokens.userId).toBe(first.completed.tokens.userId);

    const participantCount = await t.run(
      async (ctx) => (await ctx.db.query("participants").collect()).length,
    );
    expect(participantCount).toBe(1);

    // Sign out revokes the active session immediately.
    await asAlice.mutation(api.auth.signOut, {
      refreshToken: first.completed.tokens.refreshToken,
    });
    expect(await asAlice.query(api.auth.isAuthenticated, {})).toBe(false);
    expect(await asAlice.query(api.auth.viewer, {})).toEqual({
      authenticated: false,
      participant: null,
    });
  });

  it("blocks email-only takeover, requires authenticated explicit linking, and rejects linking collisions", async () => {
    const { t, sentMail, mintOAuthTicket, signInWithOAuth } = createHarness();

    // Alice creates an account with GitHub only.
    const aliceGh = await signInWithOAuth("github", {
      id: "2001",
      email: "shared@example.test",
      verified: true,
      name: "Alice Shared",
    });
    if (aliceGh.completed.status !== "complete") throw new Error("Expected GitHub sign-in");
    const asAlice = t.withIdentity(sessionIdentity(aliceGh.completed.tokens));

    // Unauthenticated Google sign-in with the same email must NOT silently merge into Alice's account.
    const unlinkedGoogle = await signInWithOAuth("google", {
      id: "google-sub-2001",
      email: "shared@example.test",
      verified: true,
      name: "Alice Google",
    });
    expect(unlinkedGoogle.completed).toEqual({
      status: "error",
      userError: { error: "ACCOUNT_NOT_LINKED" },
    });

    // Unauthenticated magic link for an OAuth-only account returns non-enumerating success,
    // sends an OAuth-only provider notice with NO redeemable link, and consumes the normal rate limit.
    const noticeCountBefore = sentMail.length;
    const noticeStart = await t
      .withRequestMetadata({ ip: "198.51.100.10" })
      .mutation(api.auth.sendEmailMagicLink, { email: "shared@example.test" });
    expect(noticeStart.success).toBe(true);
    await flushScheduledAuthMail(t, () => sentMail.length > noticeCountBefore);
    const noticeMail = sentMail[sentMail.length - 1];
    expect(noticeMail?.to).toBe("shared@example.test");
    expect(noticeMail?.text).toContain(OAUTH_ONLY_NOTICE_TEXT);
    expect(extractMagicLinkUrl(noticeMail?.text ?? "")).toBeNull();

    // Verify an OAuth-only address hits RATE_LIMITED after 5 sends just like any other address.
    const rateCheckGh = await signInWithOAuth("github", {
      id: "2099",
      email: "oauth-rate@example.test",
      verified: true,
      name: "OAuth Rate Check",
    });
    if (rateCheckGh.completed.status !== "complete")
      throw new Error("Expected rateCheckGh sign-in");
    for (let i = 0; i < 5; i += 1) {
      const attempt = await t
        .withRequestMetadata({ ip: `198.51.100.${80 + i}` })
        .mutation(api.auth.sendEmailMagicLink, { email: "oauth-rate@example.test" });
      expect(attempt.success).toBe(true);
    }
    const oauthRateLimited = await t
      .withRequestMetadata({ ip: "198.51.100.89" })
      .mutation(api.auth.sendEmailMagicLink, { email: "oauth-rate@example.test" });
    expect(oauthRateLimited.success).toBe(false);
    if (!oauthRateLimited.success) {
      expect(oauthRateLimited.userError.error).toBe("RATE_LIMITED");
    }

    // Authenticated Alice explicitly links Google to her account.
    const linkGoogleStart = await asAlice.mutation(api.auth.startLinkWithGoogle, {
      redirectTo: siteUrl,
    });
    const linkGoogleCode = await mintOAuthTicket("google", linkGoogleStart.state, {
      id: "google-sub-2001",
      email: "shared@example.test",
      verified: true,
      name: "Alice Google",
    });

    // Another user (Bob) cannot complete an OAuth link flow that Alice started.
    const bobGh = await signInWithOAuth("github", {
      id: "2002",
      email: "bob@example.test",
      verified: true,
      name: "Bob Other",
    });
    if (bobGh.completed.status !== "complete") throw new Error("Expected Bob sign-in");
    const asBob = t.withIdentity(sessionIdentity(bobGh.completed.tokens));

    const bobCrossUserLink = await asBob.mutation(api.auth.completeLinkWithGoogle, {
      code: linkGoogleCode,
      state: linkGoogleStart.state,
    });
    expect(bobCrossUserLink).toEqual({
      status: "error",
      userError: { error: "UNAUTHORIZED" },
    });

    // Alice can still complete her own link flow (or start a fresh one if consumed).
    const linkGoogleStart2 = await asAlice.mutation(api.auth.startLinkWithGoogle, {
      redirectTo: siteUrl,
    });
    const linkGoogleCode2 = await mintOAuthTicket("google", linkGoogleStart2.state, {
      id: "google-sub-2001",
      email: "shared@example.test",
      verified: true,
      name: "Alice Google",
    });
    const linkGoogleResult = await asAlice.mutation(api.auth.completeLinkWithGoogle, {
      code: linkGoogleCode2,
      state: linkGoogleStart2.state,
    });
    expect(linkGoogleResult).toEqual({ status: "complete" });

    // After linking, signing in with Google lands on Alice's exact account.
    const googleSignIn = await signInWithOAuth("google", {
      id: "google-sub-2001",
      email: "shared@example.test",
      verified: true,
      name: "Alice Google",
    });
    expect(googleSignIn.completed.status).toBe("complete");
    if (googleSignIn.completed.status !== "complete") throw new Error("Expected Google sign-in");
    expect(googleSignIn.completed.tokens.userId).toBe(aliceGh.completed.tokens.userId);

    // Authenticated Alice explicitly enables email magic link sign-in on her account.
    const mailCountBeforeLink = sentMail.length;
    const linkEmailStart = await asAlice
      .withRequestMetadata({ ip: "198.51.100.11" })
      .mutation(api.auth.startLinkEmail, {});
    expect(linkEmailStart.success).toBe(true);
    if (!linkEmailStart.success) throw new Error("Expected startLinkEmail success");
    await flushScheduledAuthMail(t, () => sentMail.length > mailCountBeforeLink);
    const linkMail = sentMail[sentMail.length - 1];
    expect(linkMail?.to).toBe("shared@example.test");
    const linkUrl = extractMagicLinkUrl(linkMail?.text ?? "");
    expect(linkUrl).toContain("/sign-in-with-link?mode=link&code=");
    const linkCode = extractMagicLinkCode(linkUrl ?? "");
    expect(linkCode).toBeTruthy();

    // Another signed-in user (Bob) cannot redeem Alice's email link or hijack her linked Google account.
    const bobHijackEmail = await asBob.mutation(api.auth.completeLinkEmail, {
      emailCode: linkCode!,
      browserBinding: linkEmailStart.browserBinding,
    });
    expect(bobHijackEmail).toEqual({
      status: "error",
      userError: { error: "WRONG_USER" },
    });

    const bobLinkGoogleStart = await asBob.mutation(api.auth.startLinkWithGoogle, {
      redirectTo: siteUrl,
    });
    const bobLinkGoogleCode = await mintOAuthTicket("google", bobLinkGoogleStart.state, {
      id: "google-sub-2001",
      email: "shared@example.test",
      verified: true,
      name: "Alice Google",
    });
    const bobCollision = await asBob.mutation(api.auth.completeLinkWithGoogle, {
      code: bobLinkGoogleCode,
      state: bobLinkGoogleStart.state,
    });
    expect(bobCollision).toEqual({
      status: "error",
      userError: { error: "ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER" },
    });

    // Alice completes email linking and can now receive real magic links.
    const aliceLinkEmailDone = await asAlice.mutation(api.auth.completeLinkEmail, {
      emailCode: linkCode!,
      browserBinding: linkEmailStart.browserBinding,
    });
    expect(aliceLinkEmailDone).toEqual({ status: "complete" });

    const viewerAfterLink = await asAlice.query(api.auth.viewer, {});
    expect(viewerAfterLink.authenticated && viewerAfterLink.emailLinkEnabled).toBe(true);
    expect(
      viewerAfterLink.authenticated
        ? viewerAfterLink.linkedProviders.map((entry) => entry.providerId).toSorted()
        : [],
    ).toEqual(["github", "google"]);

    const countBeforeRealLink = sentMail.length;
    const realLinkStart = await t
      .withRequestMetadata({ ip: "198.51.100.12" })
      .mutation(api.auth.sendEmailMagicLink, { email: "shared@example.test" });
    expect(realLinkStart.success).toBe(true);
    await flushScheduledAuthMail(t, () => sentMail.length > countBeforeRealLink);
    expect(sentMail.length).toBe(countBeforeRealLink + 1);
  });

  it("enforces browser-bound single-use email magic links, invalid email rejection, and rate limits", async () => {
    const { t, sentMail } = createHarness();

    const invalid = await t
      .withRequestMetadata({ ip: "198.51.100.20" })
      .mutation(api.auth.sendEmailMagicLink, { email: "not-an-email" });
    expect(invalid).toEqual({
      success: false,
      userError: { error: "INVALID_EMAIL" },
    });

    // Request a magic link for a brand-new user.
    const started = await t
      .withRequestMetadata({ ip: "198.51.100.21" })
      .mutation(api.auth.sendEmailMagicLink, { email: "magic@example.test" });
    expect(started.success).toBe(true);
    if (!started.success) throw new Error("Expected magic link start");
    await flushScheduledAuthMail(t, () => sentMail.length >= 1);

    const code = extractMagicLinkCode(sentMail[sentMail.length - 1]?.text ?? "");
    expect(code).toBeTruthy();

    // Wrong browser binding must fail (prevents cross-browser phishing / forwarded link hijack).
    const wrongBrowser = await t.mutation(api.auth.signInWithEmailMagicLink, {
      emailCode: code!,
      browserBinding: "wrong-browser-binding",
    });
    expect(wrongBrowser).toEqual({
      status: "error",
      userError: { error: "INVALID_CHALLENGE" },
    });

    // Wrong email code with valid browser binding must fail.
    const wrongCode = await t.mutation(api.auth.signInWithEmailMagicLink, {
      emailCode: "wrong-email-code",
      browserBinding: started.browserBinding,
    });
    expect(wrongCode.status).toBe("error");

    // Correct code + browser binding creates participant and returns session tokens.
    const signedIn = await t.mutation(api.auth.signInWithEmailMagicLink, {
      emailCode: code!,
      browserBinding: started.browserBinding,
    });
    expect(signedIn.status).toBe("complete");
    if (signedIn.status !== "complete") throw new Error("Expected magic link sign-in");

    const asMagic = t.withIdentity(sessionIdentity(signedIn.tokens));
    const viewer = await asMagic.query(api.auth.viewer, {});
    expect(viewer.authenticated).toBe(true);
    if (!viewer.authenticated) throw new Error("Expected authenticated viewer");
    expect(viewer.email).toBe("magic@example.test");
    expect(viewer.emailLinkEnabled).toBe(true);

    // Replaying the same magic link after consumption must fail.
    const replayed = await t.mutation(api.auth.signInWithEmailMagicLink, {
      emailCode: code!,
      browserBinding: started.browserBinding,
    });
    expect(replayed).toEqual({
      status: "error",
      userError: { error: "INVALID_CHALLENGE" },
    });

    // Rate limiting: 5 sends/hr per email address; 6th request returns RATE_LIMITED.
    for (let i = 0; i < 4; i += 1) {
      const res = await t
        .withRequestMetadata({ ip: `198.51.100.${30 + i}` })
        .mutation(api.auth.sendEmailMagicLink, { email: "magic@example.test" });
      expect(res.success).toBe(true);
    }
    const limited = await t
      .withRequestMetadata({ ip: "198.51.100.39" })
      .mutation(api.auth.sendEmailMagicLink, { email: "magic@example.test" });
    expect(limited.success).toBe(false);
    if (!limited.success) {
      expect(limited.userError.error).toBe("RATE_LIMITED");
    }
  });

  it("refuses unsafe redirect origins and honors explicit COMMUNITY_TRUSTED_ORIGINS", async () => {
    const { t } = createHarness({
      ...baseEnv,
      COMMUNITY_TRUSTED_ORIGINS: "https://preview.example.test",
    });

    expect(
      (
        await captureCommunityError(() =>
          t.mutation(api.auth.startSignInWithGithub, { redirectTo: "https://evil.invalid/steal" }),
        )
      ).code,
    ).toBe("invalid_redirect");
    expect(
      (
        await captureCommunityError(() =>
          t.mutation(api.auth.startSignInWithGithub, { redirectTo: "javascript:alert(1)" }),
        )
      ).code,
    ).toBe("invalid_redirect");

    const allowed = await t.mutation(api.auth.startSignInWithGithub, {
      redirectTo: "https://preview.example.test/xenon?sort=votes",
    });
    expect(allowed.redirect).toContain("https://github.com/login/oauth/authorize");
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
      subject: "Your sign-in link",
      text: "Open https://community.example.test/sign-in-with-link?code=secret",
    });
    expect(requests).toEqual([
      {
        url: "https://resend.example.test/emails",
        auth: "Bearer re_live_secret_token_9999",
        body: {
          from: "Community <no-reply@community.example.test>",
          to: ["user@example.test"],
          subject: "Your sign-in link",
          text: "Open https://community.example.test/sign-in-with-link?code=secret",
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
      failingAdapter.send({ to: "secret@example.test", subject: "Link", text: "123456" }),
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
    expect(
      redactLogValue({
        email: "a@b.test",
        challenge: "secret-handle",
        nested: { otp: "123456", ok: true },
      }),
    ).toEqual({
      email: "[redacted]",
      challenge: "[redacted]",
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
      missing.t.mutation(api.auth.startSignInWithGithub, { redirectTo: siteUrl }),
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
        emailLink: true,
        passkey: true,
      },
      callbacks: {
        github: `${convexSiteUrl}/oauth/github/callback`,
        google: `${convexSiteUrl}/oauth/google/callback`,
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

  it("registers, lists, renames, authenticates, and deletes passkeys while enforcing verified email, origin, rpID, single-use challenges, ownership, and suspension guards", async () => {
    const { t, signInWithOAuth } = createHarness();

    // Unauthenticated passkey registration must be refused.
    expect((await captureCommunityError(() => t.mutation(api.auth.startAddPasskey, {}))).code).toBe(
      "unauthenticated",
    );

    // Sign in as Alice via GitHub (verified email).
    const aliceLogin = await signInWithOAuth("github", {
      id: "5001",
      email: "alice-pk@example.test",
      verified: true,
      name: "Alice Passkey",
    });
    if (aliceLogin.completed.status !== "complete") throw new Error("Expected Alice sign-in");
    const aliceUserId = aliceLogin.completed.tokens.userId;
    const asAlice = t.withIdentity(sessionIdentity(aliceLogin.completed.tokens));

    // Accounts without a verified email cannot register a passkey.
    await t.run(async (ctx) => {
      const p = await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", aliceUserId))
        .unique();
      if (p) await ctx.db.patch(convexId(p), { emailVerified: false });
    });
    expect(
      (await captureCommunityError(() => asAlice.mutation(api.auth.startAddPasskey, {}))).code,
    ).toBe("email_not_verified");
    await t.run(async (ctx) => {
      const p = await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", aliceUserId))
        .unique();
      if (p) await ctx.db.patch(convexId(p), { emailVerified: true });
    });

    const authenticator = createVirtualAuthenticator("community.example.test");

    // 1. Untrusted origin attestation is rejected.
    const badStart = await asAlice.mutation(api.auth.startAddPasskey, {});
    expect(badStart.options.rp.id).toBe("community.example.test");
    const badFinish = await asAlice.mutation(api.auth.finishAddPasskey, {
      name: "Evil Origin Key",
      response: authenticator.makeRegistrationResponse(
        badStart.options.challenge,
        "https://evil.invalid",
      ),
    });
    expect(badFinish).toEqual({
      success: false,
      userError: { error: "PROTOCOL_ERROR" },
    });

    // 2. Trusted origin registration succeeds and appears in viewer without leaking credentialId.
    const regStart = await asAlice.mutation(api.auth.startAddPasskey, {});
    const regFinish = await asAlice.mutation(api.auth.finishAddPasskey, {
      name: "MacBook Pro",
      response: authenticator.makeRegistrationResponse(regStart.options.challenge, siteUrl),
    });
    expect(regFinish.success).toBe(true);
    if (!regFinish.success) throw new Error("Expected passkey registration success");
    const passkeyId = regFinish.passkeyId;

    // Replaying the same registration challenge must fail (single-use).
    const replayReg = await asAlice.mutation(api.auth.finishAddPasskey, {
      name: "Replay Key",
      response: authenticator.makeRegistrationResponse(regStart.options.challenge, siteUrl),
    });
    expect(replayReg).toEqual({
      success: false,
      userError: { error: "CHALLENGE_EXPIRED" },
    });

    const viewerAfterAdd = await asAlice.query(api.auth.viewer, {});
    expect(viewerAfterAdd.authenticated).toBe(true);
    if (!viewerAfterAdd.authenticated) throw new Error("Expected authenticated viewer");
    expect(viewerAfterAdd.passkeys).toHaveLength(1);
    expect(viewerAfterAdd.passkeys[0]?.name).toBe("MacBook Pro");
    expect(JSON.stringify(viewerAfterAdd.passkeys)).not.toContain(authenticator.credentialId);

    // 3. Sign out, then authenticate passwordlessly with the registered passkey.
    await asAlice.mutation(api.auth.signOut, {
      refreshToken: aliceLogin.completed.tokens.refreshToken,
    });
    expect(await asAlice.query(api.auth.isAuthenticated, {})).toBe(false);

    const authStart = await t.mutation(api.auth.startPasskeySignIn, {});
    expect(authStart.options.rpId).toBe("community.example.test");
    const authFinish = await t.mutation(api.auth.finishPasskeySignIn, {
      response: authenticator.makeAuthenticationResponse(authStart.options.challenge, siteUrl),
    });
    expect(authFinish.status).toBe("complete");
    if (authFinish.status !== "complete") throw new Error("Expected passkey sign-in success");
    expect(authFinish.tokens.userId).toBe(aliceUserId);

    // Replaying the same authentication challenge must fail.
    const replayAuth = await t.mutation(api.auth.finishPasskeySignIn, {
      response: authenticator.makeAuthenticationResponse(authStart.options.challenge, siteUrl),
    });
    expect(replayAuth).toEqual({
      status: "error",
      userError: { error: "CHALLENGE_EXPIRED" },
    });

    const asAlicePasskey = t.withIdentity(sessionIdentity(authFinish.tokens));

    // 4. Rename passkey works for owner and rejects overly long names.
    const tooLong = await asAlicePasskey.mutation(api.auth.renamePasskey, {
      passkeyId,
      name: "x".repeat(81),
    });
    expect(tooLong).toEqual({
      success: false,
      userError: { error: "INVALID_NAME" },
    });

    const renamed = await asAlicePasskey.mutation(api.auth.renamePasskey, {
      passkeyId,
      name: "Work MacBook",
    });
    expect(renamed).toEqual({ success: true });
    const viewerAfterRename = await asAlicePasskey.query(api.auth.viewer, {});
    expect(viewerAfterRename.authenticated && viewerAfterRename.passkeys[0]?.name).toBe(
      "Work MacBook",
    );

    // 5. Another user (Bob) cannot rename or delete Alice's passkey.
    const bobLogin = await signInWithOAuth("github", {
      id: "5002",
      email: "bob-pk@example.test",
      verified: true,
      name: "Bob Intruder",
    });
    if (bobLogin.completed.status !== "complete") throw new Error("Expected Bob sign-in");
    const asBob = t.withIdentity(sessionIdentity(bobLogin.completed.tokens));

    expect(await asBob.mutation(api.auth.renamePasskey, { passkeyId, name: "Stolen" })).toEqual({
      success: false,
      userError: { error: "PASSKEY_NOT_FOUND" },
    });
    expect(await asBob.mutation(api.auth.deletePasskey, { passkeyId })).toEqual({
      success: false,
      userError: { error: "PASSKEY_NOT_FOUND" },
    });

    // 6. Suspended account cannot register, rename, or delete passkeys.
    await t.run(async (ctx) => {
      const p = await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", aliceUserId))
        .unique();
      if (p) await ctx.db.patch(convexId(p), { suspendedAt: Date.now() });
    });
    expect(
      (await captureCommunityError(() => asAlicePasskey.mutation(api.auth.startAddPasskey, {})))
        .code,
    ).toBe("account_suspended");
    expect(
      (
        await captureCommunityError(() =>
          asAlicePasskey.mutation(api.auth.renamePasskey, { passkeyId, name: "Suspended" }),
        )
      ).code,
    ).toBe("account_suspended");
    expect(
      (
        await captureCommunityError(() =>
          asAlicePasskey.mutation(api.auth.deletePasskey, { passkeyId }),
        )
      ).code,
    ).toBe("account_suspended");

    // 7. Unsuspend, delete passkey, and verify deleted credential can no longer authenticate.
    await t.run(async (ctx) => {
      const p = await ctx.db
        .query("participants")
        .withIndex("by_auth_user_id", (q) => q.eq("authUserId", aliceUserId))
        .unique();
      if (p) await ctx.db.patch(convexId(p), { suspendedAt: undefined });
    });
    expect(await asAlicePasskey.mutation(api.auth.deletePasskey, { passkeyId })).toEqual({
      success: true,
    });
    const viewerAfterDelete = await asAlicePasskey.query(api.auth.viewer, {});
    expect(viewerAfterDelete.authenticated && viewerAfterDelete.passkeys).toEqual([]);

    const authStartAfterDelete = await t.mutation(api.auth.startPasskeySignIn, {});
    const authAfterDelete = await t.mutation(api.auth.finishPasskeySignIn, {
      response: authenticator.makeAuthenticationResponse(
        authStartAfterDelete.options.challenge,
        siteUrl,
      ),
    });
    expect(authAfterDelete).toEqual({
      status: "error",
      userError: { error: "UNKNOWN_CREDENTIAL" },
    });
  });

  it("redirects with convexAuthCode and convexAuthError from the real OAuth callback route", async () => {
    stubCommunityEnv({
      ...baseEnv,
      CLIENT_ID: "community-github-client-id",
      CLIENT_SECRET: "community-github-client-secret",
    });
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gh_tok_1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 42, login: "octo", name: "Octo" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user/emails") {
        return new Response(
          JSON.stringify([{ email: "octo@example.test", primary: true, verified: true }]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch during OAuth callback test: ${url}`);
    });

    const okState = "state-callback-ok";
    const okResult = await runGithubOauthCallback({
      stateHash: sha256HexNode(okState),
      redirectTo: `${siteUrl}/xenon`,
      query: `code=gh_provider_code&state=${okState}`,
    });
    expect(okResult.response.status).toBe(302);
    const okLocation = new URL(okResult.response.headers.get("Location") ?? "");
    expect(okLocation.origin).toBe(siteUrl);
    expect(okLocation.pathname).toBe("/xenon");
    const ticketCode = okLocation.searchParams.get(COMMUNITY_OAUTH_CODE_PARAM);
    expect(ticketCode).toBeTruthy();
    expect(okLocation.searchParams.get("code")).toBeNull();

    // Round-trip: decrypt the real component-minted ticket with production decryptOAuthTicketPayload.
    expect(okResult.encryptedPayload).toBeTruthy();
    const decryptedRaw = await decryptOAuthTicketPayload(ticketCode!, okResult.encryptedPayload!);
    const decrypted = z
      .object({
        userInfoResponses: z.object({
          user: z.object({ id: z.number(), login: z.string() }),
          emails: z.array(z.object({ email: z.string(), verified: z.boolean() })),
        }),
      })
      .parse(JSON.parse(decryptedRaw));
    expect(decrypted.userInfoResponses.user.id).toBe(42);
    expect(decrypted.userInfoResponses.emails[0]?.email).toBe("octo@example.test");

    const errState = "state-callback-err";
    const errResult = await runGithubOauthCallback({
      stateHash: sha256HexNode(errState),
      redirectTo: `${siteUrl}/xenon`,
      query: `error=access_denied&state=${errState}`,
    });
    expect(errResult.response.status).toBe(302);
    const errLocation = new URL(errResult.response.headers.get("Location") ?? "");
    expect(errLocation.searchParams.get(COMMUNITY_OAUTH_ERROR_PARAM)).toBe("access_denied");
    expect(errLocation.searchParams.get("error")).toBeNull();
  });

  it("retries transient Resend failures with backoff during auth email delivery", async () => {
    vi.useFakeTimers();
    const { t, sentMail, failNextMails } = createHarness();
    failNextMails(1);

    const started = await t
      .withRequestMetadata({ ip: "198.51.100.95" })
      .mutation(api.auth.sendEmailMagicLink, { email: "retry-auth@example.test" });
    expect(started.success).toBe(true);

    // First scheduled attempt hits 502 and schedules a retry after backoff.
    await flushScheduledAuthMail(t);
    expect(sentMail).toHaveLength(0);

    // Advance past initial backoff (up to 30s) and flush the scheduled retry.
    vi.advanceTimersByTime(31_000);
    await t.finishInProgressScheduledFunctions();
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0]?.to).toBe("retry-auth@example.test");
  });
});
