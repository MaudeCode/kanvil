import { register as registerBetterAuth } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import { communityAuthBasePath } from "./auth.config";
import { convexId } from "./participantsHelpers";
import { COMMUNITY_INPUT_LIMITS, COMMUNITY_QUERY_LIMITS } from "./policy";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);

const siteUrl = "https://community.example.test";
const convexSiteUrl = "https://community-convex.example.test";

const testEnv: Record<string, string> = {
  COMMUNITY_SITE_URL: siteUrl,
  CONVEX_SITE_URL: convexSiteUrl,
  COMMUNITY_AUTH_SECRET: "community-only-signing-secret-0123456789abcdef",
  COMMUNITY_RESEND_API_KEY: "re_test_secret_1234567890",
  COMMUNITY_EMAIL_FROM: "Kanvil Community <no-reply@community.example.test>",
};

const resendPayloadSchema = z.object({
  to: z.array(z.string()),
  text: z.string(),
});

const sessionResponseSchema = z
  .object({
    session: z.object({ id: z.string(), token: z.string(), userId: z.string() }),
    user: z.object({ id: z.string(), email: z.string(), name: z.string() }),
  })
  .nullable();

const errorDataSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryAfterMs: z.number().optional(),
  scope: z.enum(["account", "board"]).optional(),
  field: z.string().optional(),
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

function createHarness(extraEnv: Record<string, string> = {}) {
  for (const [key, value] of Object.entries({ ...testEnv, ...extraEnv })) {
    process.env[key] = value;
  }

  const sentCodes: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url === "https://api.resend.com/emails") {
      const parsed = resendPayloadSchema.parse(await req.json());
      const match = /\b(\d{6})\b/.exec(parsed.text);
      if (match?.[1]) sentCodes.push(match[1]);
      return new Response(JSON.stringify({ id: "msg_test" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch: ${req.url}`);
  });

  const t = convexTest(schema, modules);
  registerBetterAuth(t);

  const authFetch = (path: string, init: { method?: string; body?: unknown; cookie?: string }) =>
    t.fetch(`${communityAuthBasePath}${path}`, {
      method: init.method ?? "GET",
      headers: {
        origin: siteUrl,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.cookie ? { cookie: init.cookie } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });

  async function registerVerifiedMember(email: string, displayName: string) {
    const sendRes = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email, type: "sign-in" },
    });
    expect(sendRes.status).toBe(200);
    const { challenge } = z
      .object({ success: z.literal(true), challenge: z.string().min(1) })
      .parse(await sendRes.json());
    const otp = sentCodes.at(-1);
    expect(otp).toMatch(/^\d{6}$/);

    const verifyRes = await authFetch("/sign-in/email-otp", {
      method: "POST",
      body: { email, otp, challenge },
    });
    expect(verifyRes.status).toBe(200);
    const cookie = verifyRes.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0] ?? "")
      .filter(Boolean)
      .join("; ");

    const sessionRes = await authFetch("/get-session", { cookie });
    const session = sessionResponseSchema.parse(await sessionRes.json());
    expect(session).not.toBeNull();

    const client = t.withIdentity({
      subject: session!.user.id,
      sessionId: session!.session.id,
    });
    const participant = await client.mutation(api.participants.updateDisplayName, { displayName });
    return {
      userId: session!.user.id,
      sessionId: session!.session.id,
      handle: participant.handle,
      displayName: participant.displayName,
      client,
    };
  }

  return { t, registerVerifiedMember };
}

describe("community authorization and participation limits", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of [...Object.keys(testEnv), "COMMUNITY_BOOTSTRAP_TOKEN"]) {
      delete process.env[key];
    }
  });

  it("enforces per-account write limits with retry timing on community mutations", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
    const { registerVerifiedMember } = createHarness();
    const member = await registerVerifiedMember("member@example.test", "Member 0");

    // 1 write already happened during registration displayName update; 19 more fill the default 20/60s window.
    for (let i = 1; i <= 19; i += 1) {
      await member.client.mutation(api.participants.updateDisplayName, {
        displayName: `Member ${i}`,
      });
    }

    let capturedError: unknown = null;
    try {
      await member.client.mutation(api.participants.updateDisplayName, {
        displayName: "Member 20",
      });
    } catch (error) {
      capturedError = error;
    }

    expect(capturedError).not.toBeNull();
    const errorData =
      capturedError && typeof capturedError === "object"
        ? Reflect.get(capturedError, "data")
        : null;
    expect(errorData).toMatchObject({
      code: "rate_limited",
      scope: "account",
    });
    const retryAfterMs =
      typeof errorData === "object" && errorData !== null
        ? Number(Reflect.get(errorData, "retryAfterMs"))
        : 0;
    expect(retryAfterMs).toBeGreaterThan(0);

    // Advancing the fake clock past retryAfterMs allows writes again.
    vi.advanceTimersByTime(retryAfterMs + 100);
    const recovered = await member.client.mutation(api.participants.updateDisplayName, {
      displayName: "Member Recovered",
    });
    expect(recovered.displayName).toBe("Member Recovered");
  });

  it("enforces one-use operator bootstrap, simultaneous claim safety, no first-user admin grant, and last-owner protection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();

    // First public registration receives zero administrative permissions.
    const alice = await registerVerifiedMember("alice@example.test", "Alice Owner");
    const bob = await registerVerifiedMember("bob@example.test", "Bob Challenger");

    const aliceViewer = await alice.client.query(api.auth.viewer, {});
    expect(aliceViewer.authenticated).toBe(true);
    if (!aliceViewer.authenticated) throw new Error("Expected authenticated viewer");
    expect(aliceViewer.access.isOwner).toBe(false);
    expect(aliceViewer.access.maintainerBoardIds).toEqual([]);
    expect(aliceViewer.access.hasOwner).toBe(false);
    expect(aliceViewer.access.canClaimBootstrap).toBe(false);

    // Management queries and unarmed bootstrap fail before operator issues a token.
    expect(
      (await captureCommunityError(() => alice.client.query(api.access.managementOverview, {})))
        .code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          alice.client.mutation(api.access.claimOwnerBootstrap, {
            token: "0123456789abcdef0123456789abcdef",
          }),
        )
      ).code,
    ).toBe("bootstrap_not_configured");

    // Operator issues a short-lived one-use token; expiry is enforced with fake clock.
    const expiring = await t.mutation(internal.access.issueBootstrapToken, { ttlMinutes: 5 });
    expect(expiring.token.length).toBeGreaterThanOrEqual(32);

    // Wrong token is rejected.
    expect(
      (
        await captureCommunityError(() =>
          alice.client.mutation(api.access.claimOwnerBootstrap, {
            token: "wrong-token-0123456789abcdef0123456789",
          }),
        )
      ).code,
    ).toBe("invalid_bootstrap_token");

    // Expired token is rejected after advancing clock past TTL.
    vi.advanceTimersByTime(5 * 60_000 + 1000);
    expect(
      (
        await captureCommunityError(() =>
          alice.client.mutation(api.access.claimOwnerBootstrap, { token: expiring.token }),
        )
      ).code,
    ).toBe("bootstrap_token_expired");

    // Operator issues a fresh token; two verified accounts race simultaneously -> exactly ONE owner.
    const fresh = await t.mutation(internal.access.issueBootstrapToken, { ttlMinutes: 15 });
    const race = await Promise.allSettled([
      alice.client.mutation(api.access.claimOwnerBootstrap, { token: fresh.token }),
      bob.client.mutation(api.access.claimOwnerBootstrap, { token: fresh.token }),
    ]);
    const fulfilled = race.filter((entry) => entry.status === "fulfilled");
    const rejected = race.filter((entry) => entry.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const statusAfter = await t.query(internal.access.bootstrapStatus, {});
    expect(statusAfter.hasOwner).toBe(true);
    expect(statusAfter.ownerCount).toBe(1);
    expect(statusAfter.hasActiveToken).toBe(false);

    // Replaying the token or issuing another bootstrap token fails permanently.
    expect(
      (
        await captureCommunityError(() =>
          bob.client.mutation(api.access.claimOwnerBootstrap, { token: fresh.token }),
        )
      ).code,
    ).toBe("bootstrap_already_completed");
    expect(
      (await captureCommunityError(() => t.mutation(internal.access.issueBootstrapToken, {}))).code,
    ).toBe("bootstrap_already_completed");

    // Determine who won the race and verify last-owner removal and suspension are blocked.
    const aliceAfter = await alice.client.query(api.auth.viewer, {});
    const winner = aliceAfter.authenticated && aliceAfter.access.isOwner ? alice : bob;
    const other = winner === alice ? bob : alice;

    expect(
      (
        await captureCommunityError(() =>
          winner.client.mutation(api.access.revokeOwner, { participantHandle: winner.handle }),
        )
      ).code,
    ).toBe("last_owner_required");
    expect(
      (
        await captureCommunityError(() =>
          winner.client.mutation(api.access.setParticipantSuspension, {
            participantHandle: winner.handle,
            suspended: true,
            reason: "Testing last owner guard",
          }),
        )
      ).code,
    ).toBe("last_owner_required");

    // After promoting a second owner, revoking the first owner succeeds; removing the final owner still fails.
    await winner.client.mutation(api.access.grantOwner, { participantHandle: other.handle });
    await winner.client.mutation(api.access.revokeOwner, { participantHandle: winner.handle });
    expect(
      (
        await captureCommunityError(() =>
          other.client.mutation(api.access.revokeOwner, { participantHandle: other.handle }),
        )
      ).code,
    ).toBe("last_owner_required");

    // Verify audit logs never contain the raw bootstrap token or email addresses.
    const audit = await other.client.query(api.access.listAuditLogs, {});
    const serializedAudit = JSON.stringify(audit.entries);
    expect(serializedAudit).not.toContain(fresh.token);
    expect(serializedAudit).not.toContain(expiring.token);
    expect(serializedAudit).not.toContain("alice@example.test");
    expect(serializedAudit).not.toContain("bob@example.test");
    expect(audit.entries.map((entry) => entry.action)).toEqual(
      expect.arrayContaining([
        "bootstrap_token.issue",
        "owner.bootstrap",
        "owner.grant",
        "owner.revoke",
      ]),
    );
    expect(
      audit.entries.find((entry) => entry.action === "owner.bootstrap")?.targetDisplayName,
    ).toBeTruthy();
  });

  it("supports env-backed one-use bootstrap token without allowing reuse", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
    const envToken = "operator-env-bootstrap-secret-0123456789abcdef";
    const { registerVerifiedMember } = createHarness({ COMMUNITY_BOOTSTRAP_TOKEN: envToken });
    const owner = await registerVerifiedMember("env-owner@example.test", "Env Owner");
    const second = await registerVerifiedMember("second@example.test", "Second User");

    const state = await owner.client.query(api.access.bootstrapState, {});
    expect(state).toEqual({ hasOwner: false, canClaimBootstrap: true });

    const claimed = await owner.client.mutation(api.access.claimOwnerBootstrap, {
      token: envToken,
    });
    expect(claimed.role).toBe("owner");

    // Even while env var remains set, a second user cannot reuse it.
    expect(
      (
        await captureCommunityError(() =>
          second.client.mutation(api.access.claimOwnerBootstrap, { token: envToken }),
        )
      ).code,
    ).toBe("bootstrap_already_completed");
  });

  it("enforces two-board maintainer isolation, stale session revocation, suspension, guest visibility, and forged ID rejection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();

    const owner = await registerVerifiedMember("owner@example.test", "Owner One");
    const maintainer = await registerVerifiedMember("maintainer@example.test", "Board Maintainer");
    const participant = await registerVerifiedMember("participant@example.test", "Regular Member");

    const { token } = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token });

    // Owner creates two synthetic boards: Alpha (published) and Beta (initially unpublished).
    const alpha = await owner.client.mutation(api.access.createBoard, {
      slug: "alpha",
      name: "Alpha Board",
      summary: "Public alpha feedback board",
      categories: ["General", "Navigation"],
      published: true,
    });
    const beta = await owner.client.mutation(api.access.createBoard, {
      slug: "beta",
      name: "Beta Board",
      summary: "Private draft board",
      published: false,
    });

    // Guests read published boards/items only.
    const guestStatus = await t.query(api.portal.status, {});
    expect(guestStatus.boards.map((board) => board.slug)).toEqual(["alpha"]);
    expect(await t.query(api.portal.getBoard, { slug: "alpha" })).not.toBeNull();
    expect(await t.query(api.portal.getBoard, { slug: "beta" })).toBeNull();
    expect(
      (await captureCommunityError(() => t.query(api.access.managementOverview, {}))).code,
    ).toBe("unauthenticated");
    expect(
      (
        await captureCommunityError(() =>
          t.mutation(api.portal.submitFeedback, {
            boardId: alpha.boardId,
            title: "Guest post",
            summary: "Guests cannot post",
            kind: "feature",
            category: "General",
          }),
        )
      ).code,
    ).toBe("unauthenticated");

    // Grant maintainer rights on Alpha ONLY.
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: alpha.boardId,
      participantHandle: maintainer.handle,
    });

    // Maintainer can manage Alpha, see Alpha in overview & audit logs, and NOT manage or read Beta.
    const updatedAlpha = await maintainer.client.mutation(api.access.updateBoardPolicy, {
      boardId: alpha.boardId,
      expectedVersion: 1,
      submissionsEnabled: false,
    });
    expect(updatedAlpha.submissionsEnabled).toBe(false);
    expect(updatedAlpha.version).toBe(2);

    const maintainerOverview = await maintainer.client.query(api.access.managementOverview, {});
    expect(maintainerOverview.viewerRole).toBe("maintainer");
    expect(maintainerOverview.boards.map((board) => board.slug)).toEqual(["alpha"]);
    expect(maintainerOverview.installationSettings).toBeNull();
    expect(maintainerOverview.owners).toEqual([]);
    expect(maintainerOverview.participants).toEqual([]);

    // Regression: >200 newer audit entries on unrelated Beta MUST NOT crowd out Alpha's audit trail.
    await t.run(async (ctx) => {
      const betaId = ctx.db.normalizeId("boards", beta.boardId);
      if (!betaId) throw new Error("Expected normalized beta board ID");
      const baseTime = Date.now() + 10_000;
      for (let i = 0; i < 210; i += 1) {
        await ctx.db.insert("auditLogs", {
          action: "board.update_policy",
          boardId: betaId,
          boardSlug: "beta",
          boardName: "Beta Board",
          summary: `Beta noise ${i}`,
          createdAt: baseTime + i,
        });
      }
    });
    const overviewWithNoise = await maintainer.client.query(api.access.managementOverview, {});
    expect(overviewWithNoise.auditLogs.length).toBeGreaterThanOrEqual(2);
    expect(overviewWithNoise.auditLogs.every((entry) => entry.boardSlug === "alpha")).toBe(true);
    const pagedAudit = await maintainer.client.query(api.access.listAuditLogs, { limit: 1 });
    expect(pagedAudit.entries).toHaveLength(1);
    expect(pagedAudit.hasMore).toBe(true);
    expect(pagedAudit.nextBeforeCreatedAt).toBeDefined();
    const secondAuditPage = await maintainer.client.query(api.access.listAuditLogs, {
      limit: 10,
      ...(pagedAudit.nextBeforeCreatedAt !== undefined
        ? { beforeCreatedAt: pagedAudit.nextBeforeCreatedAt }
        : {}),
      ...(pagedAudit.nextBeforeId !== undefined ? { beforeId: pagedAudit.nextBeforeId } : {}),
    });
    expect(secondAuditPage.entries.length).toBeGreaterThanOrEqual(1);
    expect(secondAuditPage.entries.every((entry) => entry.boardSlug === "alpha")).toBe(true);

    // Maintainer CANNOT manage Beta, archive Alpha, change rate limits, grant roles, or inspect Beta logs.
    expect(
      (
        await captureCommunityError(() =>
          maintainer.client.mutation(api.access.updateBoardPolicy, {
            boardId: beta.boardId,
            expectedVersion: 1,
            published: true,
          }),
        )
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          maintainer.client.mutation(api.access.updateBoardPolicy, {
            boardId: alpha.boardId,
            expectedVersion: 2,
            archived: true,
          }),
        )
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          maintainer.client.mutation(api.access.grantBoardMaintainer, {
            boardId: alpha.boardId,
            participantHandle: participant.handle,
          }),
        )
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          maintainer.client.query(api.access.listAuditLogs, { boardId: beta.boardId }),
        )
      ).code,
    ).toBe("forbidden");
    expect(await maintainer.client.query(api.portal.getBoard, { slug: "beta" })).toBeNull();

    // Participant cannot contribute while Alpha submissions are disabled, then CAN once re-enabled.
    expect(
      (
        await captureCommunityError(() =>
          participant.client.mutation(api.portal.submitFeedback, {
            boardId: alpha.boardId,
            title: "Blocked while disabled",
            summary: "Should fail",
            kind: "feature",
            category: "General",
          }),
        )
      ).code,
    ).toBe("participation_disabled");

    await maintainer.client.mutation(api.access.updateBoardPolicy, {
      boardId: alpha.boardId,
      expectedVersion: 2,
      submissionsEnabled: true,
    });
    const createdPost = await participant.client.mutation(api.portal.submitFeedback, {
      boardId: alpha.boardId,
      title: "Add keyboard shortcuts",
      summary: "Allow navigating feedback items with j and k.",
      kind: "feature",
      category: "Navigation",
    });
    expect(createdPost.projectSlug).toBe("alpha");
    expect(createdPost.authorName).toBe("Regular Member");

    // Participant cannot submit to unpublished Beta (treated as not_found to avoid existence leak).
    expect(
      (
        await captureCommunityError(() =>
          participant.client.mutation(api.portal.submitFeedback, {
            boardId: beta.boardId,
            title: "Probe unpublished board",
            summary: "Should fail",
            kind: "feature",
            category: "General",
          }),
        )
      ).code,
    ).toBe("not_found");

    // Stale session after revocation: owner revokes maintainer on Alpha, same session immediately fails.
    await owner.client.mutation(api.access.revokeBoardMaintainer, {
      boardId: alpha.boardId,
      participantHandle: maintainer.handle,
    });
    expect(
      (
        await captureCommunityError(() =>
          maintainer.client.mutation(api.access.updateBoardPolicy, {
            boardId: alpha.boardId,
            expectedVersion: 3,
            votingEnabled: false,
          }),
        )
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          maintainer.client.query(api.access.managementOverview, {}),
        )
      ).code,
    ).toBe("forbidden");

    // Stale session after suspension: suspending participant immediately blocks writes even with existing session.
    await owner.client.mutation(api.access.setParticipantSuspension, {
      participantHandle: participant.handle,
      suspended: true,
      reason: "Abusive automation",
    });
    expect(
      (
        await captureCommunityError(() =>
          participant.client.mutation(api.portal.submitFeedback, {
            boardId: alpha.boardId,
            title: "Post while suspended",
            summary: "Must fail",
            kind: "feature",
            category: "General",
          }),
        )
      ).code,
    ).toBe("account_suspended");
    expect(
      (
        await captureCommunityError(() =>
          participant.client.mutation(api.participants.updateDisplayName, {
            displayName: "Renamed Suspended",
          }),
        )
      ).code,
    ).toBe("account_suspended");

    // Forged identifiers (arbitrary strings, wrong-table Convex IDs, nonexistent handles) are rejected cleanly.
    const participantDocId = await t.run(async (ctx) => {
      const doc = await ctx.db.query("participants").first();
      return doc ? convexId(doc) : "";
    });
    expect(
      (
        await captureCommunityError(() =>
          owner.client.mutation(api.access.updateBoardPolicy, {
            boardId: "forged-board-id-123",
            expectedVersion: 1,
            published: false,
          }),
        )
      ).code,
    ).toBe("not_found");
    expect(
      (
        await captureCommunityError(() =>
          owner.client.mutation(api.access.updateBoardPolicy, {
            boardId: participantDocId,
            expectedVersion: 1,
            published: false,
          }),
        )
      ).code,
    ).toBe("not_found");
    expect(
      (
        await captureCommunityError(() =>
          owner.client.mutation(api.access.grantBoardMaintainer, {
            boardId: alpha.boardId,
            participantHandle: "p_forged_handle",
          }),
        )
      ).code,
    ).toBe("not_found");

    // Bounded input validation rejects reserved slugs and invalid text/bounds.
    expect(
      (
        await captureCommunityError(() =>
          owner.client.mutation(api.access.createBoard, {
            slug: "manage",
            name: "Reserved",
            summary: "Should fail",
          }),
        )
      ).code,
    ).toBe("invalid_input");
    expect(
      (
        await captureCommunityError(() =>
          owner.client.mutation(api.access.updateInstallationSettings, {
            accountWriteLimitMax: 0,
            accountWriteLimitWindowMs: 60_000,
            boardWriteLimitMax: 100,
            boardWriteLimitWindowMs: 60_000,
          }),
        )
      ).code,
    ).toBe("invalid_input");
  });

  it("enforces configurable per-account and per-board write limits with retry responses under a fake clock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();

    const owner = await registerVerifiedMember("limit-owner@example.test", "Limit Owner");
    const memberA = await registerVerifiedMember("member-a@example.test", "Member A");
    const memberB = await registerVerifiedMember("member-b@example.test", "Member B");

    const { token } = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token });

    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "limits-board",
      name: "Limits Board",
      summary: "Board for testing configurable write limits",
    });

    // Advance past registration displayName writes so account buckets start clean.
    vi.advanceTimersByTime(65_000);

    // Owner configures tight limits: 2 writes/10s per account, 3 writes/20s per board.
    await owner.client.mutation(api.access.updateInstallationSettings, {
      accountWriteLimitMax: 2,
      accountWriteLimitWindowMs: 10_000,
      boardWriteLimitMax: 3,
      boardWriteLimitWindowMs: 20_000,
    });

    // Member A submits 2 posts -> succeeds; 3rd hits per-account limit with retryAfterMs.
    await memberA.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "First post A",
      summary: "Body 1",
      kind: "feature",
      category: "General",
    });
    await memberA.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Second post A",
      summary: "Body 2",
      kind: "feature",
      category: "General",
    });
    const accountLimitError = await captureCommunityError(() =>
      memberA.client.mutation(api.portal.submitFeedback, {
        boardId: board.boardId,
        title: "Third post A",
        summary: "Blocked by account limit",
        kind: "feature",
        category: "General",
      }),
    );
    expect(accountLimitError.code).toBe("rate_limited");
    expect(accountLimitError.scope).toBe("account");
    expect(accountLimitError.retryAfterMs).toBeGreaterThanOrEqual(9_500);
    expect(accountLimitError.retryAfterMs).toBeLessThanOrEqual(10_000);

    // Member B submits 1 post -> board reaches 3/3. Member B's 2nd post (within account limit 2!) hits BOARD limit!
    await memberB.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "First post B",
      summary: "Body 3",
      kind: "feature",
      category: "General",
    });
    const boardLimitError = await captureCommunityError(() =>
      memberB.client.mutation(api.portal.submitFeedback, {
        boardId: board.boardId,
        title: "Second post B",
        summary: "Blocked by board limit",
        kind: "feature",
        category: "General",
      }),
    );
    expect(boardLimitError.code).toBe("rate_limited");
    expect(boardLimitError.scope).toBe("board");
    expect(boardLimitError.retryAfterMs).toBeGreaterThanOrEqual(19_500);
    expect(boardLimitError.retryAfterMs).toBeLessThanOrEqual(20_000);

    // After 11s, Member A's account window cleared, but board window (20s) is still full.
    vi.advanceTimersByTime(11_000);
    const stillBoardLimited = await captureCommunityError(() =>
      memberA.client.mutation(api.portal.submitFeedback, {
        boardId: board.boardId,
        title: "After 11s",
        summary: "Still blocked by board limit",
        kind: "feature",
        category: "General",
      }),
    );
    expect(stillBoardLimited.code).toBe("rate_limited");
    expect(stillBoardLimited.scope).toBe("board");
    expect(stillBoardLimited.retryAfterMs).toBeGreaterThanOrEqual(8_500);
    expect(stillBoardLimited.retryAfterMs).toBeLessThanOrEqual(9_000);

    // After another 10s (21s total), board window clears and Member A can submit again.
    vi.advanceTimersByTime(10_000);
    const allowedAgain = await memberA.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "After 21s",
      summary: "Allowed again",
      kind: "feature",
      category: "General",
    });
    expect(allowedAgain.title).toBe("After 21s");

    // Verify bounded pagination on portal.getBoard and per-board submission capacity limit.
    const page1 = await t.query(api.portal.getBoard, { slug: "limits-board", limit: 2 });
    expect(page1?.items).toHaveLength(2);
    expect(page1?.hasMore).toBe(true);
    expect(page1?.nextBeforeCreatedAt).toBeDefined();
    const page2 = await t.query(api.portal.getBoard, {
      slug: "limits-board",
      limit: 10,
      ...(page1?.nextBeforeCreatedAt !== undefined
        ? { beforeCreatedAt: page1.nextBeforeCreatedAt }
        : {}),
      ...(page1?.nextBeforeId !== undefined ? { beforeId: page1.nextBeforeId } : {}),
    });
    expect(page2?.items).toHaveLength(2);
    expect(page2?.hasMore).toBe(false);

    await t.run(async (ctx) => {
      const boardDocId = ctx.db.normalizeId("boards", board.boardId);
      const base = Date.now() - 1_000_000;
      for (let i = 0; i < COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerBoard; i += 1) {
        await ctx.db.insert("feedbackItems", {
          ...(boardDocId ? { boardId: boardDocId } : {}),
          projectSlug: "limits-board",
          slug: `seed-item-${i}`,
          title: `Seed item ${i}`,
          summary: "Seeded capacity item",
          status: "under_review",
          category: "General",
          votes: 1,
          commentCount: 0,
          authorName: "Seeder",
          published: true,
          createdAt: base + i,
          comments: [],
        });
      }
    });
    vi.advanceTimersByTime(30_000);
    const capacityErr = await captureCommunityError(() =>
      memberA.client.mutation(api.portal.submitFeedback, {
        boardId: board.boardId,
        title: "Over capacity post",
        summary: "Should be blocked by per-board capacity cap",
        kind: "feature",
        category: "General",
      }),
    );
    expect(capacityErr.code).toBe("board_capacity_reached");
    expect(capacityErr.scope).toBe("board");

    // Global portal.status stays bounded even when a board is at max capacity.
    const boundedStatus = await t.query(api.portal.status, {});
    expect(boundedStatus.items.length).toBeLessThanOrEqual(50);

    // Direct item lookup still reaches older items omitted from portal.status.
    const oldestItem = await t.query(api.portal.getItem, {
      boardSlug: "limits-board",
      itemSlug: "seed-item-0",
    });
    expect(oldestItem?.slug).toBe("seed-item-0");

    // Non-manager cannot delete items; owner can delete items to free capacity and record an audit log.
    const forbiddenDelete = await captureCommunityError(() =>
      memberA.client.mutation(api.portal.deleteFeedbackItem, {
        boardId: board.boardId,
        itemSlug: "seed-item-0",
      }),
    );
    expect(forbiddenDelete.code).toBe("forbidden");

    // Delete 5 items so board capacity opens, then verify per-account quota (50) and manager cleanup.
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(25_000);
      const deleted = await owner.client.mutation(api.portal.deleteFeedbackItem, {
        boardId: board.boardId,
        itemSlug: `seed-item-${i}`,
      });
      expect(deleted.deleted).toBe(true);
    }
    const deletedLookup = await t.query(api.portal.getItem, {
      boardSlug: "limits-board",
      itemSlug: "seed-item-0",
    });
    expect(deletedLookup).toBeNull();
    const deleteAudit = await owner.client.query(api.access.listAuditLogs, {
      boardId: board.boardId,
      action: "feedback.delete",
    });
    expect(deleteAudit.entries.length).toBe(5);

    // Seed memberB to the per-account per-board quota on a fresh board and confirm account quota + deletion recovery.
    const quotaBoard = await owner.client.mutation(api.access.createBoard, {
      slug: "quota-board",
      name: "Quota Board",
      summary: "Per-account quota and unpublished pagination test board",
      published: true,
    });
    const memberBViewer = await memberB.client.query(api.auth.viewer, {});
    const memberBHandle = memberBViewer.authenticated ? memberBViewer.participant.handle : "";
    expect(memberBHandle).not.toBe("");
    await t.run(async (ctx) => {
      const boardDocId = ctx.db.normalizeId("boards", quotaBoard.boardId);
      const base = Date.now() - 500_000;
      for (let i = 0; i < COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerAccountPerBoard; i += 1) {
        await ctx.db.insert("feedbackItems", {
          ...(boardDocId ? { boardId: boardDocId } : {}),
          projectSlug: "quota-board",
          slug: `memberb-item-${i}`,
          title: `Member B item ${i}`,
          summary: "Quota item",
          status: "under_review",
          category: "General",
          votes: 1,
          commentCount: 0,
          authorName: "Member B",
          authorHandle: memberBHandle,
          published: true,
          createdAt: base + i,
          comments: [],
        });
      }
      if (boardDocId) {
        await ctx.db.patch(boardDocId, {
          publishedItemCount: COMMUNITY_INPUT_LIMITS.maxFeedbackItemsPerAccountPerBoard,
        });
      }
      // Insert 90 newer unpublished items (> limit + 32) to verify guest pagination does not stall.
      for (let i = 0; i < 90; i += 1) {
        await ctx.db.insert("feedbackItems", {
          ...(boardDocId ? { boardId: boardDocId } : {}),
          projectSlug: "quota-board",
          slug: `hidden-item-${i}`,
          title: `Hidden item ${i}`,
          summary: "Unpublished item",
          status: "under_review",
          category: "General",
          votes: 1,
          commentCount: 0,
          authorName: "Owner",
          published: false,
          createdAt: base + 10_000 + i,
          comments: [],
        });
      }
    });

    // Guest pagination skips all 90 unpublished records and returns published items with hasMore=true.
    const guestQuotaPage = await t.query(api.portal.getBoard, { slug: "quota-board", limit: 2 });
    expect(guestQuotaPage?.items.map((item) => item.slug)).toEqual([
      "memberb-item-49",
      "memberb-item-48",
    ]);
    expect(guestQuotaPage?.hasMore).toBe(true);
    // Guest cannot read unpublished item via portal.getItem, while owner can.
    expect(
      await t.query(api.portal.getItem, { boardSlug: "quota-board", itemSlug: "hidden-item-0" }),
    ).toBeNull();
    expect(
      (
        await owner.client.query(api.portal.getItem, {
          boardSlug: "quota-board",
          itemSlug: "hidden-item-0",
        })
      )?.slug,
    ).toBe("hidden-item-0");

    // Member B is blocked at per-account quota while Member A can still post on the same board.
    vi.advanceTimersByTime(30_000);
    const accountQuotaErr = await captureCommunityError(() =>
      memberB.client.mutation(api.portal.submitFeedback, {
        boardId: quotaBoard.boardId,
        title: "Over account quota",
        summary: "Blocked by per-account board quota",
        kind: "feature",
        category: "General",
      }),
    );
    expect(accountQuotaErr.code).toBe("board_capacity_reached");
    expect(accountQuotaErr.scope).toBe("account");

    const otherMemberPost = await memberA.client.mutation(api.portal.submitFeedback, {
      boardId: quotaBoard.boardId,
      title: "Member A still allowed",
      summary: "Other accounts are unaffected by Member B's quota",
      kind: "feature",
      category: "General",
    });
    expect(otherMemberPost.title).toBe("Member A still allowed");

    // portal.status reports exact publishedItemCount (51) even when discovery items per board are capped at 50.
    const statusWithCounts = await t.query(api.portal.status, {});
    const quotaBoardSummary = statusWithCounts.boards.find((b) => b.slug === "quota-board");
    expect(quotaBoardSummary?.publishedItemCount).toBe(51);

    // Deleting one of Member B's items decrements publishedItemCount and restores their ability to submit.
    vi.advanceTimersByTime(25_000);
    await owner.client.mutation(api.portal.deleteFeedbackItem, {
      boardId: quotaBoard.boardId,
      itemSlug: "memberb-item-0",
    });
    const statusAfterDelete = await t.query(api.portal.status, {});
    expect(statusAfterDelete.boards.find((b) => b.slug === "quota-board")?.publishedItemCount).toBe(
      50,
    );
    const memberBAfterDelete = await memberB.client.mutation(api.portal.submitFeedback, {
      boardId: quotaBoard.boardId,
      title: "Member B after cleanup",
      summary: "Allowed after manager removed one item",
      kind: "feature",
      category: "General",
    });
    expect(memberBAfterDelete.title).toBe("Member B after cleanup");

    // Owner managementOverview paginates participants and listParticipants walks remaining pages.
    const overviewPage1 = await owner.client.query(api.access.managementOverview, {
      participantLimit: 2,
    });
    expect(overviewPage1.participants).toHaveLength(2);
    expect(overviewPage1.hasMoreParticipants).toBe(true);
    expect(overviewPage1.nextParticipantsBeforeCreatedAt).toBeDefined();
    const participantsPage2 = await owner.client.query(api.access.listParticipants, {
      limit: 10,
      ...(overviewPage1.nextParticipantsBeforeCreatedAt !== undefined
        ? { beforeCreatedAt: overviewPage1.nextParticipantsBeforeCreatedAt }
        : {}),
      ...(overviewPage1.nextParticipantsBeforeId
        ? { beforeId: overviewPage1.nextParticipantsBeforeId }
        : {}),
    });
    expect(participantsPage2.participants).toHaveLength(1);
    expect(participantsPage2.hasMore).toBe(false);

    // Maintainers never receive installation participant lists and cannot call listParticipants.
    const memberAViewer = await memberA.client.query(api.auth.viewer, {});
    const memberAHandle = memberAViewer.authenticated ? memberAViewer.participant.handle : "";
    vi.advanceTimersByTime(25_000);
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: quotaBoard.boardId,
      participantHandle: memberAHandle,
    });
    const maintainerOverview = await memberA.client.query(api.access.managementOverview, {});
    expect(maintainerOverview.participants).toEqual([]);
    expect(maintainerOverview.hasMoreParticipants).toBe(false);
    const maintainerListErr = await captureCommunityError(() =>
      memberA.client.query(api.access.listParticipants, {}),
    );
    expect(maintainerListErr.code).toBe("forbidden");

    // Installation board capacity limit rejects creating board #101.
    await t.run(async (ctx) => {
      const existingCount = (await ctx.db.query("boards").collect()).length;
      const now = Date.now();
      for (let i = existingCount; i < COMMUNITY_QUERY_LIMITS.maxBoards; i += 1) {
        await ctx.db.insert("boards", {
          slug: `seeded-board-${i}`,
          name: `Seeded Board ${i}`,
          summary: "Capacity filler",
          published: true,
          archived: false,
          submissionsEnabled: true,
          discussionsEnabled: true,
          votingEnabled: true,
          createdAt: now,
          updatedAt: now,
        });
      }
    });
    const maxBoardsErr = await captureCommunityError(() =>
      owner.client.mutation(api.access.createBoard, {
        slug: "overflow-board",
        name: "Overflow Board",
        summary: "Should be rejected at installation board limit",
      }),
    );
    expect(maxBoardsErr.code).toBe("board_capacity_reached");
  });

  it("configures branded product boards with version checks, slug collision, separate-maintainer isolation, cross-board accounts, and archive visibility", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();

    const owner = await registerVerifiedMember("brand-owner@example.test", "Brand Owner");
    const maintainerA = await registerVerifiedMember("maint-a@example.test", "Maintainer Alpha");
    const maintainerB = await registerVerifiedMember("maint-b@example.test", "Maintainer Beta");
    const member = await registerVerifiedMember("shared-member@example.test", "Shared Member");

    const { token } = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token });

    // Owner creates two boards with immutable IDs and unique slugs.
    const boardA = await owner.client.mutation(api.access.createBoard, {
      slug: "alpha-brand",
      name: "Alpha",
      summary: "Initial alpha summary",
      published: true,
    });
    const boardB = await owner.client.mutation(api.access.createBoard, {
      slug: "beta-brand",
      name: "Beta",
      summary: "Initial beta summary",
      published: true,
    });
    expect(boardA.boardId).not.toBe(boardB.boardId);

    // Duplicate slug (including case-folded) is rejected with conflict.
    const dupSlugErr = await captureCommunityError(() =>
      owner.client.mutation(api.access.createBoard, {
        slug: "ALPHA-BRAND",
        name: "Alpha Duplicate",
        summary: "Should fail slug collision",
      }),
    );
    expect(dupSlugErr.code).toBe("conflict");
    expect(dupSlugErr.field).toBe("slug");

    // Owner assigns separate maintainers to Board A and Board B.
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: boardA.boardId,
      participantHandle: maintainerA.handle,
    });
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: boardB.boardId,
      participantHandle: maintainerB.handle,
    });

    // Advance clock past setup writes.
    vi.advanceTimersByTime(65_000);

    // Maintainer A edits Board A title, description, safe logo, theme accent, categories, and participation settings with expectedVersion.
    const editedA = await maintainerA.client.mutation(api.access.updateBoardPolicy, {
      boardId: boardA.boardId,
      expectedVersion: 1,
      name: "Alpha Studio",
      summary: "Refined public roadmap and feedback for Alpha Studio.",
      brandMarkUrl: "https://cdn.example.test/alpha-mark.svg",
      accentColor: "#0EA5E9",
      categories: ["Navigation", "Sync", "sync", "Performance"],
      submissionsEnabled: true,
      discussionsEnabled: false,
      votingEnabled: true,
    });
    expect(editedA.boardId).toBe(boardA.boardId);
    expect(editedA.slug).toBe("alpha-brand");
    expect(editedA.name).toBe("Alpha Studio");
    expect(editedA.summary).toBe("Refined public roadmap and feedback for Alpha Studio.");
    expect(editedA.brandMarkUrl).toBe("https://cdn.example.test/alpha-mark.svg");
    expect(editedA.accentColor).toBe("#0ea5e9");
    expect(editedA.categories).toEqual(["Navigation", "Sync", "Performance"]);
    expect(editedA.discussionsEnabled).toBe(false);
    expect(editedA.version).toBe(2);

    // Stale expectedVersion is rejected with version_conflict and does not overwrite newer state.
    const staleErr = await captureCommunityError(() =>
      owner.client.mutation(api.access.updateBoardPolicy, {
        boardId: boardA.boardId,
        expectedVersion: 1,
        name: "Stale Overwrite",
      }),
    );
    expect(staleErr.code).toBe("version_conflict");

    // Unsafe logo URLs and invalid accent colors are rejected.
    for (const unsafeLogo of [
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "http://insecure.example.test/mark.svg",
      "//evil.example.test/mark.svg",
    ]) {
      const logoErr = await captureCommunityError(() =>
        maintainerA.client.mutation(api.access.updateBoardPolicy, {
          boardId: boardA.boardId,
          expectedVersion: 2,
          brandMarkUrl: unsafeLogo,
        }),
      );
      expect(logoErr.code).toBe("invalid_input");
      expect(logoErr.field).toBe("brandMarkUrl");
    }
    const accentErr = await captureCommunityError(() =>
      maintainerA.client.mutation(api.access.updateBoardPolicy, {
        boardId: boardA.boardId,
        expectedVersion: 2,
        accentColor: "red; background:url(x)",
      }),
    );
    expect(accentErr.code).toBe("invalid_input");
    expect(accentErr.field).toBe("accentColor");

    // Separate-maintainer isolation: Maintainer B cannot edit Board A; Maintainer A cannot edit Board B or archive Board A.
    expect(
      (
        await captureCommunityError(() =>
          maintainerB.client.mutation(api.access.updateBoardPolicy, {
            boardId: boardA.boardId,
            expectedVersion: 2,
            name: "Cross-Board Tamper",
          }),
        )
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          maintainerA.client.mutation(api.access.updateBoardPolicy, {
            boardId: boardB.boardId,
            expectedVersion: 1,
            name: "Cross-Board Tamper",
          }),
        )
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          maintainerA.client.mutation(api.access.updateBoardPolicy, {
            boardId: boardA.boardId,
            expectedVersion: 2,
            archived: true,
          }),
        )
      ).code,
    ).toBe("forbidden");

    // Guest direct read sees renamed board at its unchanged stable slug with configured categories and branding.
    const guestBoardA = await t.query(api.portal.getBoard, { slug: "alpha-brand" });
    expect(guestBoardA?.id).toBe(boardA.boardId);
    expect(guestBoardA?.board.name).toBe("Alpha Studio");
    expect(guestBoardA?.board.brandMarkUrl).toBe("https://cdn.example.test/alpha-mark.svg");
    expect(guestBoardA?.board.accentColor).toBe("#0ea5e9");
    expect(guestBoardA?.board.categories).toEqual(["Navigation", "Sync", "Performance"]);
    expect(guestBoardA?.version).toBe(2);

    // One participant account works across both boards.
    const postA = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardA.boardId,
      title: "Alpha cross-board post",
      summary: "Submitted on Alpha by shared account.",
      kind: "feature",
      category: "Navigation",
    });
    const postB = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardB.boardId,
      title: "Beta cross-board post",
      summary: "Submitted on Beta by the same account.",
      kind: "suggestion",
      category: "General",
    });
    expect(postA.projectSlug).toBe("alpha-brand");
    expect(postB.projectSlug).toBe("beta-brand");

    // Owner archives Board A with expectedVersion: 2 -> disappears from discovery and public direct reads.
    const archivedA = await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: boardA.boardId,
      expectedVersion: 2,
      archived: true,
    });
    expect(archivedA.archived).toBe(true);
    expect(archivedA.version).toBe(3);

    const guestDiscovery = await t.query(api.portal.status, {});
    expect(guestDiscovery.boards.map((board) => board.slug)).toEqual(["beta-brand"]);
    expect(guestDiscovery.items.every((item) => item.projectSlug === "beta-brand")).toBe(true);

    // Direct reads of archived board and its item return null for guests, regular members, and Maintainer B.
    expect(await t.query(api.portal.getBoard, { slug: "alpha-brand" })).toBeNull();
    expect(
      await t.query(api.portal.getItem, { boardSlug: "alpha-brand", itemSlug: postA.slug }),
    ).toBeNull();
    expect(await member.client.query(api.portal.getBoard, { slug: "alpha-brand" })).toBeNull();
    expect(await maintainerB.client.query(api.portal.getBoard, { slug: "alpha-brand" })).toBeNull();
    expect(
      await maintainerB.client.query(api.portal.getItem, {
        boardSlug: "alpha-brand",
        itemSlug: postA.slug,
      }),
    ).toBeNull();

    // Owner and Board A's maintainer still see Board A (with archived=true and version=3) in managementOverview.
    const maintAOverview = await maintainerA.client.query(api.access.managementOverview, {});
    expect(maintAOverview.boards).toHaveLength(1);
    expect(maintAOverview.boards[0]).toMatchObject({
      id: boardA.boardId,
      slug: "alpha-brand",
      name: "Alpha Studio",
      brandMarkUrl: "https://cdn.example.test/alpha-mark.svg",
      accentColor: "#0ea5e9",
      categories: ["Navigation", "Sync", "Performance"],
      archived: true,
      version: 3,
    });
  });

  it("submits bugs and ideas with retry deduplication, category/markup checks, same-board suggestions, unavailable-content isolation, and indexed paginated search", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T15:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();

    const owner = await registerVerifiedMember("req-owner@example.test", "Request Owner");
    const member = await registerVerifiedMember("req-member@example.test", "Jordan Lee");

    const { token } = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token });

    const boardA = await owner.client.mutation(api.access.createBoard, {
      slug: "board-a",
      name: "Board Alpha",
      summary: "Primary board for request submission and search.",
      categories: ["Sync", "Navigation", "Performance"],
      published: true,
    });
    const boardB = await owner.client.mutation(api.access.createBoard, {
      slug: "board-b",
      name: "Board Beta",
      summary: "Second board with distinct categories.",
      categories: ["Billing", "Offline"],
      published: true,
    });
    const closedBoard = await owner.client.mutation(api.access.createBoard, {
      slug: "board-closed",
      name: "Closed Board",
      summary: "Board with disabled submissions.",
      categories: ["General"],
      published: true,
      submissionsEnabled: false,
    });

    vi.advanceTimersByTime(65_000);

    // 1. Reject inaccessible categories (other board's category or arbitrary string) and unsupported markup.
    const crossBoardCategoryErr = await captureCommunityError(() =>
      member.client.mutation(api.portal.submitFeedback, {
        boardId: boardA.boardId,
        title: "Cross-board category probe",
        summary: "Billing belongs to Board Beta, not Board Alpha.",
        kind: "bug",
        category: "Billing",
      }),
    );
    expect(crossBoardCategoryErr.code).toBe("invalid_input");
    expect(crossBoardCategoryErr.field).toBe("category");

    for (const payload of [
      { title: "<script>alert(1)</script> Broken tabs", summary: "Plain body", field: "title" },
      { title: "Safe title", summary: "Click <img src=x onerror=alert(1)>", field: "summary" },
      { title: "Safe title", summary: "Hidden comment --!> leak", field: "summary" },
      { title: "Safe title", summary: "![x](https://evil.example/pixel.png)", field: "summary" },
      { title: "Safe title", summary: "Open javascript:alert(1) link", field: "summary" },
    ]) {
      const markupErr = await captureCommunityError(() =>
        member.client.mutation(api.portal.submitFeedback, {
          boardId: boardA.boardId,
          title: payload.title,
          summary: payload.summary,
          kind: "bug",
          category: "Sync",
        }),
      );
      expect(markupErr.code).toBe("unsupported_markup");
      expect(markupErr.field).toBe(payload.field);
    }

    // Disabled posting rejects with participation_disabled.
    const disabledErr = await captureCommunityError(() =>
      member.client.mutation(api.portal.submitFeedback, {
        boardId: closedBoard.boardId,
        title: "Cannot post here",
        summary: "Submissions are disabled.",
        kind: "suggestion",
        category: "General",
      }),
    );
    expect(disabledErr.code).toBe("participation_disabled");

    // 2. Concurrent retries with the same requestId deduplicate into exactly one canonical record,
    //    canonicalize category casing, preserve plain-text angle comparisons, and never leak private fields.
    const retryRequestId = "req-concurrent-dedup-001";
    const [firstAttempt, secondAttempt] = await Promise.all([
      member.client.mutation(api.portal.submitFeedback, {
        boardId: boardA.boardId,
        title: "Sync tabs when latency < 16ms",
        summary: "Keep pinned tabs synced even when latency < 16ms across profiles.",
        kind: "bug",
        category: "sync",
        requestId: retryRequestId,
      }),
      member.client.mutation(api.portal.submitFeedback, {
        boardId: boardA.boardId,
        title: "Sync tabs when latency < 16ms",
        summary: "Keep pinned tabs synced even when latency < 16ms across profiles.",
        kind: "bug",
        category: "sync",
        requestId: retryRequestId,
      }),
    ]);
    expect(firstAttempt.id).toBe(secondAttempt.id);
    expect(firstAttempt.slug).toBe(secondAttempt.slug);
    expect(firstAttempt).toMatchObject({
      boardId: boardA.boardId,
      projectSlug: "board-a",
      kind: "bug",
      status: "under_review",
      category: "Sync",
      visibility: "public",
      version: 1,
      authorName: "Jordan Lee",
    });
    expect(Reflect.get(firstAttempt, "authorHandle")).toBeUndefined();
    expect(Reflect.get(firstAttempt, "authorAuthUserId")).toBeUndefined();
    expect(Reflect.get(firstAttempt, "searchText")).toBeUndefined();

    // Reusing the same requestId with a different payload rejects with conflict.
    const conflictRetryErr = await captureCommunityError(() =>
      member.client.mutation(api.portal.submitFeedback, {
        boardId: boardA.boardId,
        title: "Different title on same request ID",
        summary: "Must not reuse requestId across distinct payloads.",
        kind: "feature",
        category: "Sync",
        requestId: retryRequestId,
      }),
    );
    expect(conflictRetryErr.code).toBe("conflict");
    expect(conflictRetryErr.field).toBe("requestId");

    // 3. Same-title post on Board B succeeds as an independent record and never leaks into Board A suggestions.
    const sameTitleBoardB = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardB.boardId,
      title: "Sync tabs when latency < 16ms",
      summary: "Independent Board Beta request with the same title.",
      kind: "feature",
      category: "Billing",
      requestId: "req-board-b-same-title-001",
    });
    expect(sameTitleBoardB.id).not.toBe(firstAttempt.id);
    expect(sameTitleBoardB.projectSlug).toBe("board-b");

    // Insert additional items on Board A — including two at the EXACT same millisecond for tie-breaker testing,
    // plus one hidden item and one removed item that must stay out of search, suggestions, detail, and discovery.
    vi.advanceTimersByTime(5_000);
    const sameTimeItem1 = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardA.boardId,
      title: "Sync workspace folders on startup",
      summary: "Restore folder tree order on launch.",
      kind: "feature",
      category: "Sync",
    });
    const sameTimeItem2 = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardA.boardId,
      title: "Sync sidebar badges automatically",
      summary: "Keep unread badges synced without manual reload.",
      kind: "suggestion",
      category: "Navigation",
    });
    expect(sameTimeItem1.createdAt).toBe(sameTimeItem2.createdAt);

    vi.advanceTimersByTime(5_000);
    const plannedPerfItem = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardA.boardId,
      title: "Reduce memory during tab sync",
      summary: "Lower heap usage on large synced sessions.",
      kind: "bug",
      category: "Performance",
    });
    await t.run(async (ctx) => {
      const perfId = ctx.db.normalizeId("feedbackItems", plannedPerfItem.id);
      if (perfId) {
        await ctx.db.patch(perfId, { status: "planned", version: 2 });
      }
      const boardADocId = ctx.db.normalizeId("boards", boardA.boardId);
      if (boardADocId) {
        await ctx.db.insert("feedbackItems", {
          boardId: boardADocId,
          projectSlug: "board-a",
          slug: "hidden-sync-item",
          title: "Hidden sync tabs draft",
          summary: "Must stay out of guest search, suggestions, detail, and discovery.",
          kind: "bug",
          status: "under_review",
          category: "Sync",
          categoryKey: "sync",
          visibility: "hidden",
          version: 1,
          votes: 1,
          commentCount: 0,
          authorName: "Hidden Author",
          published: false,
          createdAt: Date.now() + 1000,
          updatedAt: Date.now() + 1000,
          searchText: "hidden sync tabs draft",
          comments: [],
        });
        await ctx.db.insert("feedbackItems", {
          boardId: boardADocId,
          projectSlug: "board-a",
          slug: "removed-sync-item",
          title: "Removed sync tabs post",
          summary: "Must stay out of all reads including manager detail.",
          kind: "bug",
          status: "under_review",
          category: "Sync",
          categoryKey: "sync",
          visibility: "removed",
          version: 1,
          votes: 1,
          commentCount: 0,
          authorName: "Removed Author",
          published: false,
          createdAt: Date.now() + 2000,
          updatedAt: Date.now() + 2000,
          searchText: "removed sync tabs post",
          comments: [],
        });
      }
    });

    // 4. Same-board visible suggestions only: matches Board A public items, excludes Board B, hidden, and removed items.
    const suggestions = await t.query(api.portal.suggestSimilar, {
      boardSlug: "board-a",
      query: "sync tabs",
    });
    expect(suggestions.length).toBeGreaterThanOrEqual(2);
    expect(suggestions.every((entry) => entry.projectSlug === "board-a")).toBe(true);
    expect(suggestions.map((entry) => entry.slug)).not.toContain("hidden-sync-item");
    expect(suggestions.map((entry) => entry.slug)).not.toContain("removed-sync-item");
    expect(suggestions.map((entry) => entry.id)).not.toContain(sameTitleBoardB.id);
    expect(suggestions[0]?.id).toBe(firstAttempt.id);

    // Unavailable items never leak through guest detail, discovery, or manager removed-item detail.
    expect(
      await t.query(api.portal.getItem, { boardSlug: "board-a", itemSlug: "hidden-sync-item" }),
    ).toBeNull();
    expect(
      await t.query(api.portal.getItem, { boardSlug: "board-a", itemSlug: "removed-sync-item" }),
    ).toBeNull();
    expect(
      await owner.client.query(api.portal.getItem, {
        boardSlug: "board-a",
        itemSlug: "removed-sync-item",
      }),
    ).toBeNull();
    const guestStatus = await t.query(api.portal.status, {});
    const statusSlugs = guestStatus.items.map((item) => item.slug);
    expect(statusSlugs).not.toContain("hidden-sync-item");
    expect(statusSlugs).not.toContain("removed-sync-item");
    expect(guestStatus.boards.find((b) => b.slug === "board-a")?.publishedItemCount).toBe(4);

    // 5. Guest indexed paginated search & filtering by text, category, kind, and status (newest-first + stable tie-breaker).
    const allPage1 = await t.query(api.portal.getBoard, { slug: "board-a", limit: 2 });
    const allPage2 = await t.query(api.portal.getBoard, {
      slug: "board-a",
      limit: 2,
      ...(allPage1?.nextBeforeCreatedAt !== undefined
        ? { beforeCreatedAt: allPage1.nextBeforeCreatedAt }
        : {}),
      ...(allPage1?.nextBeforeId !== undefined ? { beforeId: allPage1.nextBeforeId } : {}),
    });
    expect(allPage1?.items).toHaveLength(2);
    expect(allPage1?.hasMore).toBe(true);
    expect(allPage2?.items).toHaveLength(2);
    expect(allPage2?.hasMore).toBe(false);
    const combinedIds = [
      ...(allPage1?.items.map((i) => i.id) ?? []),
      ...(allPage2?.items.map((i) => i.id) ?? []),
    ];
    expect(new Set(combinedIds).size).toBe(4);
    expect(combinedIds[0]).toBe(plannedPerfItem.id);
    expect(combinedIds[3]).toBe(firstAttempt.id);

    // Filter by text + kind + status + category, plus empty-match query.
    const searchedSyncPage1 = await t.query(api.portal.getBoard, {
      slug: "board-a",
      q: "sync",
      limit: 2,
    });
    expect(searchedSyncPage1?.items).toHaveLength(2);
    expect(searchedSyncPage1?.hasMore).toBe(true);
    expect(searchedSyncPage1?.items.map((i) => i.slug)).not.toContain("hidden-sync-item");
    expect(searchedSyncPage1?.items.map((i) => i.slug)).not.toContain("removed-sync-item");

    const searchedSyncPage2 = await t.query(api.portal.getBoard, {
      slug: "board-a",
      q: "sync",
      limit: 2,
      ...(searchedSyncPage1?.nextBeforeCreatedAt !== undefined
        ? { beforeCreatedAt: searchedSyncPage1.nextBeforeCreatedAt }
        : {}),
      ...(searchedSyncPage1?.nextBeforeId !== undefined
        ? { beforeId: searchedSyncPage1.nextBeforeId }
        : {}),
    });
    expect(searchedSyncPage2?.items).toHaveLength(2);
    expect(searchedSyncPage2?.hasMore).toBe(false);

    const filteredBugPlanned = await t.query(api.portal.getBoard, {
      slug: "board-a",
      kind: "bug",
      status: "planned",
      category: "Performance",
    });
    expect(filteredBugPlanned?.items.map((i) => i.id)).toEqual([plannedPerfItem.id]);

    const emptySearch = await t.query(api.portal.getBoard, {
      slug: "board-a",
      q: "nonexistent-keyword-xyz",
    });
    expect(emptySearch?.items).toEqual([]);
    expect(emptySearch?.hasMore).toBe(false);

    // Permanent detail URL resolves public item by slug.
    const detail = await t.query(api.portal.getItem, {
      boardSlug: "board-a",
      itemSlug: firstAttempt.slug,
    });
    expect(detail?.id).toBe(firstAttempt.id);
    expect(detail?.version).toBe(1);
    expect(detail?.status).toBe("under_review");
  });
});
