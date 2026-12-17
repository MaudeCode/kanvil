import { register as registerBetterAuth } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import { communityAuthBasePath } from "./auth.config";
import type { FeedbackItem } from "./exampleContent";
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

function createVotingHarness() {
  for (const [key, value] of Object.entries(testEnv)) {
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
    const ensured = await client.mutation(api.auth.ensureParticipant, {});
    expect(ensured).not.toBeNull();
    await client.mutation(api.participants.updateDisplayName, { displayName });
    return {
      userId: session!.user.id,
      handle: ensured!.handle,
      client,
    };
  }

  return { t, registerVerifiedMember };
}

function assertNoVoterListExposed(payload: unknown) {
  const serialized = JSON.stringify(payload);
  expect(serialized).not.toContain("voters");
  expect(serialized).not.toContain("voterIds");
  expect(serialized).not.toContain("voterHandles");
  expect(serialized).not.toContain("authUserId");
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("community reversible voting, affected counts, policy suppression, and ranked lists", () => {
  it("handles casting, identical retries, direction switching, concurrent voters, bug affected counts, and rejects invalid/unauthorized writes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const { t, registerVerifiedMember } = createVotingHarness();

    const owner = await registerVerifiedMember("vote-owner@example.test", "Vote Owner");
    const voterA = await registerVerifiedMember("voter-a@example.test", "Voter Alpha");
    const voterB = await registerVerifiedMember("voter-b@example.test", "Voter Beta");
    const voterC = await registerVerifiedMember("voter-c@example.test", "Voter Gamma");
    const suspendedMember = await registerVerifiedMember("suspended@example.test", "Suspended");

    const { token } = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token });

    const boardA = await owner.client.mutation(api.access.createBoard, {
      slug: "alpha-votes",
      name: "Alpha Votes",
      summary: "Board with up/down voting.",
      categories: ["Core", "UI"],
      votingMode: "up_down",
    });
    const boardB = await owner.client.mutation(api.access.createBoard, {
      slug: "beta-votes",
      name: "Beta Votes",
      summary: "Separate board for cross-board checks.",
      categories: ["Core"],
      votingMode: "up_down",
    });
    const closedBoard = await owner.client.mutation(api.access.createBoard, {
      slug: "closed-votes",
      name: "Closed Votes",
      summary: "Board with disabled voting.",
      categories: ["Core"],
      votingMode: "disabled",
    });

    await owner.client.mutation(api.access.setParticipantSuspension, {
      participantHandle: suspendedMember.handle,
      suspended: true,
      reason: "Vote manipulation",
    });

    vi.advanceTimersByTime(65_000);

    const feature = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: boardA.boardId,
      title: "Keyboard workspace jump",
      summary: "Jump between workspaces directly from keyboard.",
      kind: "feature",
      category: "Core",
    });
    const bug = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: boardA.boardId,
      title: "Scroll jitter on 120Hz panels",
      summary: "Frames drop when resizing panes.",
      kind: "bug",
      category: "UI",
    });
    const closedItem = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: closedBoard.boardId,
      title: "Disabled voting item",
      summary: "Starts at zero when voting is disabled.",
      kind: "feature",
      category: "Core",
    });
    expect(feature.netScore).toBe(1);
    expect(feature.upvotes).toBe(1);
    expect(feature.viewerVote).toBe("up");
    expect(bug.affectedCount).toBe(1);
    expect(bug.viewerVote).toBe("up");
    expect(closedItem.netScore).toBe(0);
    expect(closedItem.upvotes).toBe(0);
    expect(closedItem.viewerVote).toBeNull();

    // Reject anonymous, suspended, closed-voting, and cross-board writes.
    expect(
      (
        await captureCommunityError(() =>
          t.mutation(api.portal.setVote, {
            boardId: boardA.boardId,
            itemId: feature.id,
            direction: "up",
          }),
        )
      ).code,
    ).toBe("unauthenticated");

    expect(
      (
        await captureCommunityError(() =>
          suspendedMember.client.mutation(api.portal.setVote, {
            boardId: boardA.boardId,
            itemId: feature.id,
            direction: "up",
          }),
        )
      ).code,
    ).toBe("account_suspended");

    expect(
      (
        await captureCommunityError(() =>
          voterA.client.mutation(api.portal.setVote, {
            boardId: closedBoard.boardId,
            itemId: closedItem.id,
            direction: "up",
          }),
        )
      ).code,
    ).toBe("participation_disabled");

    expect(
      (
        await captureCommunityError(() =>
          voterA.client.mutation(api.portal.setVote, {
            boardId: boardB.boardId,
            itemId: feature.id,
            direction: "up",
          }),
        )
      ).code,
    ).toBe("not_found");

    // Bug reports enforce positive-only "I'm affected too" mode even on up_down boards.
    const bugDownErr = await captureCommunityError(() =>
      voterA.client.mutation(api.portal.setVote, {
        boardId: boardA.boardId,
        itemId: bug.id,
        direction: "down",
      }),
    );
    expect(bugDownErr.code).toBe("invalid_input");
    expect(bugDownErr.field).toBe("direction");

    // Concurrent voters on the same feature item serialize atomically without lost updates.
    const [resA, resB, resC] = await Promise.all([
      voterA.client.mutation(api.portal.setVote, {
        boardId: boardA.boardId,
        itemId: feature.id,
        direction: "up",
      }),
      voterB.client.mutation(api.portal.setVote, {
        boardId: boardA.boardId,
        itemId: feature.id,
        direction: "up",
      }),
      voterC.client.mutation(api.portal.setVote, {
        boardId: boardA.boardId,
        itemId: feature.id,
        direction: "down",
      }),
    ]);
    expect(resA.changed).toBe(true);
    expect(resB.changed).toBe(true);
    expect(resC.changed).toBe(true);

    // Independent expected counts: owner(up) + voterA(up) + voterB(up) = 3 up, voterC(down) = 1 down => net 2.
    const featureAfterConcurrent = await voterA.client.query(api.portal.getItem, {
      boardSlug: "alpha-votes",
      itemSlug: feature.slug,
    });
    expect(featureAfterConcurrent).toMatchObject({
      upvotes: 3,
      downvotes: 1,
      netScore: 2,
      votes: 2,
      trendingScore: 2,
      viewerVote: "up",
    });

    // Two clients see the same live totals, only their own viewerVote, and never any voter list.
    const featureAsC = await voterC.client.query(api.portal.getItem, {
      boardSlug: "alpha-votes",
      itemSlug: feature.slug,
    });
    const featureAsGuest = await t.query(api.portal.getItem, {
      boardSlug: "alpha-votes",
      itemSlug: feature.slug,
    });
    expect(featureAsC?.viewerVote).toBe("down");
    expect(featureAsC?.netScore).toBe(2);
    expect(featureAsGuest?.viewerVote).toBeNull();
    expect(featureAsGuest?.netScore).toBe(2);
    assertNoVoterListExposed(featureAfterConcurrent);
    assertNoVoterListExposed(featureAsC);
    assertNoVoterListExposed(featureAsGuest);

    // Identical retry is a no-op (changed: false, totals unchanged).
    const retryUp = await voterA.client.mutation(api.portal.setVote, {
      boardId: boardA.boardId,
      itemId: feature.id,
      direction: "up",
    });
    expect(retryUp).toMatchObject({
      changed: false,
      viewerVote: "up",
      upvotes: 3,
      downvotes: 1,
      netScore: 2,
      trendingScore: 2,
    });

    // Switching direction adjusts both totals atomically (voterA: up -> down => 2 up, 2 down, net 0).
    const switched = await voterA.client.mutation(api.portal.setVote, {
      boardId: boardA.boardId,
      itemId: feature.id,
      direction: "down",
    });
    expect(switched).toMatchObject({
      changed: true,
      viewerVote: "down",
      upvotes: 2,
      downvotes: 2,
      netScore: 0,
      trendingScore: 0,
    });

    // Removing a vote reverses it cleanly (voterA: down -> null => 2 up, 1 down, net 1).
    const removed = await voterA.client.mutation(api.portal.setVote, {
      boardId: boardA.boardId,
      itemId: feature.id,
      direction: null,
    });
    expect(removed).toMatchObject({
      changed: true,
      viewerVote: null,
      upvotes: 2,
      downvotes: 1,
      netScore: 1,
      trendingScore: 1,
    });

    // Retrying removal when already cleared is a no-op.
    const retryRemove = await voterA.client.mutation(api.portal.setVote, {
      boardId: boardA.boardId,
      itemId: feature.id,
      direction: null,
    });
    expect(retryRemove.changed).toBe(false);

    // Affected people on bugs are counted uniquely across retries and concurrent voters.
    await Promise.all([
      voterA.client.mutation(api.portal.setVote, {
        boardId: boardA.boardId,
        itemId: bug.id,
        direction: "up",
      }),
      voterB.client.mutation(api.portal.setVote, {
        boardId: boardA.boardId,
        itemId: bug.id,
        direction: "up",
      }),
    ]);
    const bugRetry = await voterA.client.mutation(api.portal.setVote, {
      boardId: boardA.boardId,
      itemId: bug.id,
      direction: "up",
    });
    expect(bugRetry).toMatchObject({
      changed: false,
      affectedCount: 3,
      upvotes: 3,
      downvotes: 0,
      netScore: 3,
    });
  });

  it("suppresses invalid directions on policy changes without resurrecting disallowed votes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const { t, registerVerifiedMember } = createVotingHarness();

    const owner = await registerVerifiedMember("pol-owner@example.test", "Policy Owner");
    const v1 = await registerVerifiedMember("pol-v1@example.test", "Voter One");
    const v2 = await registerVerifiedMember("pol-v2@example.test", "Voter Two");
    const v3 = await registerVerifiedMember("pol-v3@example.test", "Voter Three");

    const { token } = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token });

    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "policy-board",
      name: "Policy Board",
      summary: "Board testing policy suppression.",
      categories: ["General"],
      votingMode: "up_down",
    });

    vi.advanceTimersByTime(65_000);

    // Item A gets 3 upvotes (owner + v1 + v2) and 1 downvote (v3) -> net 2 under up_down.
    // Item B gets 2 upvotes (owner + v1) and 0 downvotes -> net 2 under up_down (newer, so ranks above A!).
    const itemA = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Older contested feature",
      summary: "Has upvotes and a downvote.",
      kind: "feature",
      category: "General",
    });
    vi.advanceTimersByTime(10_000);
    const itemB = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Newer consensus feature",
      summary: "Only positive votes.",
      kind: "feature",
      category: "General",
    });

    await v1.client.mutation(api.portal.setVote, {
      boardId: board.boardId,
      itemId: itemA.id,
      direction: "up",
    });
    await v2.client.mutation(api.portal.setVote, {
      boardId: board.boardId,
      itemId: itemA.id,
      direction: "up",
    });
    await v3.client.mutation(api.portal.setVote, {
      boardId: board.boardId,
      itemId: itemA.id,
      direction: "down",
    });
    await v1.client.mutation(api.portal.setVote, {
      boardId: board.boardId,
      itemId: itemB.id,
      direction: "up",
    });

    // Under up_down: both have netScore 2, so newer itemB ranks first on Top.
    const topUpDown = await v3.client.query(api.portal.getBoard, {
      slug: "policy-board",
      sort: "top",
    });
    expect(topUpDown?.votingMode).toBe("up_down");
    expect(topUpDown?.items.map((entry) => entry.slug)).toEqual([itemB.slug, itemA.slug]);
    expect(topUpDown?.items[1]?.viewerVote).toBe("down");

    // Switch up_down -> positive: downvotes suppressed in totals, viewerVote, and ranking!
    await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: 1,
      votingMode: "positive",
    });

    const topPositive = await v3.client.query(api.portal.getBoard, {
      slug: "policy-board",
      sort: "top",
    });
    expect(topPositive?.votingMode).toBe("positive");
    // Item A now has netScore 3 (downvote suppressed) > Item B netScore 2, so Item A overtakes Item B!
    expect(topPositive?.items.map((entry) => entry.slug)).toEqual([itemA.slug, itemB.slug]);
    expect(topPositive?.items[0]).toMatchObject({
      upvotes: 3,
      downvotes: 0,
      netScore: 3,
      trendingScore: 3,
      viewerVote: null,
    });

    // Downvotes are now rejected in positive-only mode.
    expect(
      (
        await captureCommunityError(() =>
          v3.client.mutation(api.portal.setVote, {
            boardId: board.boardId,
            itemId: itemB.id,
            direction: "down",
          }),
        )
      ).code,
    ).toBe("invalid_input");

    // Switch BACK positive -> up_down: v3's previously disallowed downvote MUST NOT resurrect!
    await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: 2,
      votingMode: "up_down",
    });

    const topBackToUpDown = await v3.client.query(api.portal.getBoard, {
      slug: "policy-board",
      sort: "top",
    });
    expect(topBackToUpDown?.items.map((entry) => entry.slug)).toEqual([itemA.slug, itemB.slug]);
    expect(topBackToUpDown?.items[0]).toMatchObject({
      upvotes: 3,
      downvotes: 0,
      netScore: 3,
      trendingScore: 3,
      viewerVote: null,
    });

    // Switch up_down -> disabled -> up_down: all votes suppressed and never resurrected on re-enable.
    await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: 3,
      votingMode: "disabled",
    });
    const whileDisabled = await v1.client.query(api.portal.getBoard, {
      slug: "policy-board",
      sort: "top",
    });
    expect(whileDisabled?.votingMode).toBe("disabled");
    expect(
      whileDisabled?.items.every((entry) => entry.netScore === 0 && entry.viewerVote === null),
    ).toBe(true);

    await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: 4,
      votingMode: "up_down",
    });
    const afterReenable = await v1.client.query(api.portal.getBoard, {
      slug: "policy-board",
      sort: "top",
    });
    expect(
      afterReenable?.items.every((entry) => entry.netScore === 0 && entry.viewerVote === null),
    ).toBe(true);
  });

  it("expires rolling 7-day trending votes on schedule, paginates Top/Trending with stable tie-breakers, and exposes scores in private board feed", async () => {
    vi.useFakeTimers();
    const startTime = Date.UTC(2026, 11, 1, 12, 0, 0);
    vi.setSystemTime(startTime);
    const { t, registerVerifiedMember } = createVotingHarness();

    const owner = await registerVerifiedMember("rank-owner@example.test", "Rank Owner");
    const v1 = await registerVerifiedMember("rank-v1@example.test", "Rank Voter 1");
    const v2 = await registerVerifiedMember("rank-v2@example.test", "Rank Voter 2");
    const v3 = await registerVerifiedMember("rank-v3@example.test", "Rank Voter 3");

    const { token } = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token });

    // Raise rate limits so setup stays concise.
    await owner.client.mutation(api.access.updateInstallationSettings, {
      accountWriteLimitMax: 200,
      accountWriteLimitWindowMs: 60_000,
      boardWriteLimitMax: 500,
      boardWriteLimitWindowMs: 60_000,
    });

    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "ranked-board",
      name: "Ranked Board",
      summary: "Board testing Top, Trending, expiry, and pagination.",
      categories: ["Core"],
      votingMode: "up_down",
    });

    // Day 0: create "old-top" (4 votes on Day 0) and two items with identical createdAt for ID tie-break.
    const oldTop = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Historical favorite",
      summary: "Gets lots of early votes on day 0.",
      kind: "feature",
      category: "Core",
    });
    await Promise.all([
      v1.client.mutation(api.portal.setVote, {
        boardId: board.boardId,
        itemId: oldTop.id,
        direction: "up",
      }),
      v2.client.mutation(api.portal.setVote, {
        boardId: board.boardId,
        itemId: oldTop.id,
        direction: "up",
      }),
      v3.client.mutation(api.portal.setVote, {
        boardId: board.boardId,
        itemId: oldTop.id,
        direction: "up",
      }),
    ]);

    // Same millisecond tie group (netScore = 1 each).
    vi.advanceTimersByTime(1000);
    const tie1 = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Tie item one",
      summary: "Shares timestamp with tie item two.",
      kind: "feature",
      category: "Core",
    });
    const tie2 = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Tie item two",
      summary: "Shares timestamp with tie item one.",
      kind: "feature",
      category: "Core",
    });

    // Day 5: create "fresh-trending" with 2 recent votes (net 2, trending 2).
    vi.advanceTimersByTime(5 * 24 * 60 * 60 * 1000);
    const freshTrending = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Fresh rising request",
      summary: "Gets recent votes on day 5.",
      kind: "feature",
      category: "Core",
    });
    await v1.client.mutation(api.portal.setVote, {
      boardId: board.boardId,
      itemId: freshTrending.id,
      direction: "up",
    });

    // Also create a negative-score item on Day 5 (owner removes own vote, v2 & v3 downvote -> net -2, trending -2).
    vi.advanceTimersByTime(1000);
    const negativeItem = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Downvoted request",
      summary: "Ends up with a negative net score.",
      kind: "suggestion",
      category: "Core",
    });
    await owner.client.mutation(api.portal.setVote, {
      boardId: board.boardId,
      itemId: negativeItem.id,
      direction: null,
    });
    await Promise.all([
      v2.client.mutation(api.portal.setVote, {
        boardId: board.boardId,
        itemId: negativeItem.id,
        direction: "down",
      }),
      v3.client.mutation(api.portal.setVote, {
        boardId: board.boardId,
        itemId: negativeItem.id,
        direction: "down",
      }),
    ]);

    // Before Day 7 cutoff: oldTop has trendingScore 4, freshTrending has trendingScore 2.
    const trendingDay5 = await t.query(api.portal.getBoard, {
      slug: "ranked-board",
      sort: "trending",
    });
    expect(trendingDay5?.items[0]?.slug).toBe(oldTop.slug);
    expect(trendingDay5?.items[0]?.trendingScore).toBe(4);
    expect(trendingDay5?.items[1]?.slug).toBe(freshTrending.slug);
    expect(trendingDay5?.items[1]?.trendingScore).toBe(2);

    // Advance past Day 7 cutoff (2 days + 10s -> Day 7 + 10s). Scheduled expiry fires!
    vi.advanceTimersByTime(2 * 24 * 60 * 60 * 1000 + 10_000);
    await t.finishInProgressScheduledFunctions();

    // After Day 7 cutoff:
    // - oldTop keeps netScore 4, but its trendingScore expired to 0!
    // - freshTrending keeps netScore 2 AND trendingScore 2, so it now leads Trending!
    const afterCutoffTop = await t.query(api.portal.getBoard, {
      slug: "ranked-board",
      sort: "top",
    });
    const afterCutoffTrending = await t.query(api.portal.getBoard, {
      slug: "ranked-board",
      sort: "trending",
    });

    const expectedTieOrder = tie1.id > tie2.id ? [tie1.slug, tie2.slug] : [tie2.slug, tie1.slug];

    expect(afterCutoffTop?.items.map((item) => item.slug)).toEqual([
      oldTop.slug,
      freshTrending.slug,
      ...expectedTieOrder,
      negativeItem.slug,
    ]);
    expect(afterCutoffTop?.items.map((item) => item.netScore)).toEqual([4, 2, 1, 1, -2]);

    // Trending order: freshTrending (2), then tie group (0, createdAt day 0 + 1s), then oldTop (0, createdAt day 0), then negativeItem (-2).
    expect(afterCutoffTrending?.items.map((item) => item.slug)).toEqual([
      freshTrending.slug,
      ...expectedTieOrder,
      oldTop.slug,
      negativeItem.slug,
    ]);
    expect(afterCutoffTrending?.items.map((item) => item.trendingScore)).toEqual([2, 0, 0, 0, -2]);

    // Paginate 2 items per page for BOTH Top and Trending and assert exact match across pages!
    for (const sort of ["top", "trending"] as const) {
      const expectedFull = (sort === "top" ? afterCutoffTop : afterCutoffTrending)!.items.map(
        (item) => item.slug,
      );
      const paged: FeedbackItem[] = [];
      let beforeScore: number | undefined;
      let beforeCreatedAt: number | undefined;
      let beforeId: string | undefined;
      let guard = 0;

      while (guard < 10) {
        guard += 1;
        const page = await t.query(api.portal.getBoard, {
          slug: "ranked-board",
          sort,
          limit: 2,
          ...(beforeScore !== undefined ? { beforeScore } : {}),
          ...(beforeCreatedAt !== undefined ? { beforeCreatedAt } : {}),
          ...(beforeId !== undefined ? { beforeId } : {}),
        });
        expect(page).not.toBeNull();
        if (!page) break;
        paged.push(...page.items);
        if (!page.hasMore) break;
        beforeScore = page.nextBeforeScore;
        beforeCreatedAt = page.nextBeforeCreatedAt;
        beforeId = page.nextBeforeId;
      }

      expect(paged.map((item) => item.slug)).toEqual(expectedFull);
    }

    // Re-authenticate owner after the 7-day session TTL, then verify the authorized private board feed
    // projection exposes computed netScore and trendingScore for managers while guests are denied.
    const ownerRefreshed = await registerVerifiedMember("rank-owner@example.test", "Rank Owner");
    await ownerRefreshed.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: 1,
      published: false,
    });
    expect(await t.query(api.portal.getBoard, { slug: "ranked-board", sort: "top" })).toBeNull();
    const privateFeed = await ownerRefreshed.client.query(api.portal.getBoard, {
      slug: "ranked-board",
      sort: "trending",
    });
    expect(privateFeed?.items[0]).toMatchObject({
      slug: freshTrending.slug,
      netScore: 2,
      trendingScore: 2,
    });

    // Also verify switching direction resets the 7-day window and cancels the stale expiry timer
    // without prematurely decrementing the switched vote.
    await ownerRefreshed.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: 2,
      published: true,
    });
    const v1Refreshed = await registerVerifiedMember("rank-v1@example.test", "Rank Voter 1");
    // v1 originally voted "up" on freshTrending on Day 5 (would expire on Day 12).
    // On Day 7 + 10s, v1 switches to "down" (new expiry Day 14 + 10s).
    await v1Refreshed.client.mutation(api.portal.setVote, {
      boardId: board.boardId,
      itemId: freshTrending.id,
      direction: "down",
    });
    // Advance to Day 13 (past old Day 12 expiry, before new Day 14 expiry).
    // owner's Day 5 vote expires on Day 12, leaving ONLY v1's switched Day 7 downvote (-1)!
    vi.advanceTimersByTime(6 * 24 * 60 * 60 * 1000);
    await t.finishInProgressScheduledFunctions();
    const midWindow = await t.query(api.portal.getItem, {
      boardSlug: "ranked-board",
      itemSlug: freshTrending.slug,
    });
    expect(midWindow).toMatchObject({
      upvotes: 1,
      downvotes: 1,
      netScore: 0,
      trendingScore: -1,
    });

    // Advance past Day 14 expiry: v1's switched downvote expires cleanly too -> trendingScore 0!
    vi.advanceTimersByTime(2 * 24 * 60 * 60 * 1000);
    await t.finishInProgressScheduledFunctions();
    const afterAllExpiry = await t.query(api.portal.getItem, {
      boardSlug: "ranked-board",
      itemSlug: freshTrending.slug,
    });
    expect(afterAllExpiry).toMatchObject({
      upvotes: 1,
      downvotes: 1,
      netScore: 0,
      trendingScore: 0,
    });

    // Safety-net expireDueTrendingVotes sweep runs cleanly with bounded batching.
    const sweepResult = await t.mutation(internal.portal.expireDueTrendingVotes, { limit: 10 });
    expect(sweepResult).toEqual({ expired: 0, hasMore: false });
  });
});
