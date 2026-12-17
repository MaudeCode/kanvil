import { register as registerBetterAuth } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import { communityAuthBasePath } from "./auth.config";
import { COMMUNITY_NOTIFICATIONS_BASE_PATH, COMMUNITY_NOTIFICATION_LIMITS } from "./policy";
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
  from: z.string(),
  to: z.array(z.string()),
  subject: z.string(),
  text: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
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

interface CapturedMail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly idempotencyKey: string | null;
  readonly headers: Record<string, string>;
}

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

function extractUnsubscribeTokens(text: string): {
  readonly requestToken: string;
  readonly allToken: string;
} {
  const matches = [
    ...text.matchAll(/https:\/\/community\.example\.test\/unsubscribe\?token=([a-f0-9]+)/g),
  ];
  const requestToken = matches[0]?.[1];
  const allToken = matches[1]?.[1];
  if (!requestToken || !allToken) {
    throw new Error(`Expected request and all-activity unsubscribe tokens in:\n${text}`);
  }
  return { requestToken, allToken };
}

function createHarness() {
  for (const [key, value] of Object.entries(testEnv)) {
    process.env[key] = value;
  }

  const sentOtpMail: CapturedMail[] = [];
  const sentNotificationMail: CapturedMail[] = [];
  const attemptedNotificationMail: CapturedMail[] = [];
  let mailBehavior: "ok" | "timeout" | "server_error" | "client_error" = "ok";
  let onNotificationAttempt: (() => void) | null = null;

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url === "https://api.resend.com/emails") {
      const idempotencyKey = req.headers.get("idempotency-key");
      const parsed = resendPayloadSchema.parse(await req.json());
      const isNotification = Boolean(idempotencyKey);
      const record: CapturedMail = {
        to: parsed.to[0] ?? "",
        subject: parsed.subject,
        text: parsed.text,
        idempotencyKey,
        headers: parsed.headers ?? {},
      };

      if (isNotification) {
        attemptedNotificationMail.push(record);
        if (onNotificationAttempt) {
          const notify = onNotificationAttempt;
          onNotificationAttempt = null;
          notify();
        }
        if (mailBehavior === "timeout") {
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal ?? req.signal;
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          });
        }
        if (mailBehavior === "server_error") {
          return new Response(
            JSON.stringify({ message: "upstream 503 with re_test_secret_1234567890" }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        if (mailBehavior === "client_error") {
          return new Response(JSON.stringify({ message: "invalid recipient payload" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      if (isNotification) {
        sentNotificationMail.push(record);
      } else {
        sentOtpMail.push(record);
      }
      return new Response(
        JSON.stringify({ id: `email_${sentOtpMail.length + sentNotificationMail.length}` }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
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
    const lastOtpMail = sentOtpMail.at(-1);
    const otp = /\b(\d{6})\b/.exec(lastOtpMail?.text ?? "")?.[1];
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
      email,
      handle: participant.handle,
      displayName: participant.displayName,
      client,
    };
  }

  async function runScheduledBatch() {
    await vi.advanceTimersByTimeAsync(1);
    await t.finishInProgressScheduledFunctions();
    await vi.advanceTimersByTimeAsync(1);
    await t.finishInProgressScheduledFunctions();
  }

  function waitForNextMailAttempt(): Promise<void> {
    return new Promise((resolve) => {
      onNotificationAttempt = resolve;
    });
  }

  return {
    t,
    authFetch,
    registerVerifiedMember,
    sentOtpMail,
    sentNotificationMail,
    attemptedNotificationMail,
    setMailBehavior: (next: "ok" | "timeout" | "server_error" | "client_error") => {
      mailBehavior = next;
    },
    runScheduledBatch,
    waitForNextMailAttempt,
  };
}

describe("community subscriptions and consent-based email notifications", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of Object.keys(testEnv)) {
      delete process.env[key];
    }
  });

  it("requires explicit follow (never silent on votes), suppresses self-notifications, delivers visible replies with safe permalinks, and supports cross-board follow/unfollow", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T12:00:00.000Z"));

    const { t, registerVerifiedMember, sentNotificationMail, runScheduledBatch } = createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Portal Owner");
    const alice = await registerVerifiedMember("alice@example.test", "Alice Follower");
    const bob = await registerVerifiedMember("bob@example.test", "Bob Replier");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });

    const xenon = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Browser feedback",
      categories: ["Sync"],
    });
    const talaria = await owner.client.mutation(api.access.createBoard, {
      slug: "talaria",
      name: "Talaria",
      summary: "Reader feedback",
      categories: ["Layout"],
    });

    const xenonItem = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Vertical tab sync",
      summary: "Sync pinned tab groups across devices.",
      kind: "feature",
      category: "Sync",
    });
    const talariaItem = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: talaria.boardId,
      title: "Hinge split reader",
      summary: "Snap columns around the Duo hinge.",
      kind: "feature",
      category: "Layout",
    });

    // Voting must NEVER subscribe a voter silently.
    await alice.client.mutation(api.portal.setVote, {
      boardId: xenon.boardId,
      itemId: xenonItem.id,
      direction: "up",
    });
    const afterVote = await alice.client.query(api.notifications.getItemSubscription, {
      boardSlug: "xenon",
      itemSlug: xenonItem.slug,
    });
    expect(afterVote).toEqual({ following: false, canFollow: true });

    // Explicitly follow across two boards; Bob also follows xenonItem to prove self-suppression.
    const followXenon = await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      following: true,
    });
    expect(followXenon).toMatchObject({ following: true, changed: true });

    // Idempotent second follow is a no-op.
    const followRepeat = await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      following: true,
    });
    expect(followRepeat).toMatchObject({ following: true, changed: false });

    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: talaria.boardId,
      feedbackItemId: talariaItem.id,
      following: true,
    });
    await bob.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      following: true,
    });

    // Alice lists subscriptions across boards and filters by board.
    const allSubs = await alice.client.query(api.notifications.listMySubscriptions, {});
    expect(allSubs.subscriptions).toHaveLength(2);
    expect(allSubs.boards.map((b) => b.slug)).toEqual(["talaria", "xenon"]);
    const xenonSubs = await alice.client.query(api.notifications.listMySubscriptions, {
      boardSlug: "xenon",
    });
    expect(xenonSubs.subscriptions.map((s) => s.itemSlug)).toEqual([xenonItem.slug]);

    // Bob replies on xenonItem -> Alice receives email, Bob (author) does NOT receive self-notification!
    const reply = await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      body: "Shipped in **beta**! See [release notes](https://example.com/notes).",
      requestId: "notif-reply-0001",
    });
    await runScheduledBatch();

    expect(sentNotificationMail).toHaveLength(1);
    const delivered = sentNotificationMail[0]!;
    expect(delivered.to).toBe("alice@example.test");
    expect(delivered.subject).toContain("Xenon");
    expect(delivered.subject).toContain("Vertical tab sync");
    expect(delivered.text).toContain(`${siteUrl}/xenon/p/${xenonItem.slug}#comment-${reply.id}`);
    expect(delivered.text).toContain("Shipped in beta! See release notes.");
    expect(delivered.idempotencyKey).toMatch(/^kanvil-community-[a-f0-9]{32}$/);
    expect(delivered.headers["List-Unsubscribe"]).toContain(
      `${convexSiteUrl}${COMMUNITY_NOTIFICATIONS_BASE_PATH}/unsubscribe?token=`,
    );
    expect(delivered.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

    // Replaying comments.create with the same requestId sends zero additional email.
    await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      body: "Shipped in **beta**! See [release notes](https://example.com/notes).",
      requestId: "notif-reply-0001",
    });
    await runScheduledBatch();
    expect(sentNotificationMail).toHaveLength(1);

    // Explicit unfollow stops future replies from sending email.
    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      following: false,
    });
    await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      body: "Second follow-up after Alice unfollowed.",
    });
    await runScheduledBatch();
    expect(sentNotificationMail).toHaveLength(1);
  });

  it("handles delivery timeouts and retries with stable provider idempotency, isolates public writes from mail outages, and enforces operator scoping without exposing emails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T13:00:00.000Z"));

    const {
      t,
      registerVerifiedMember,
      sentNotificationMail,
      attemptedNotificationMail,
      setMailBehavior,
      runScheduledBatch,
      waitForNextMailAttempt,
    } = createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Owner");
    const maintainer = await registerVerifiedMember("maint@example.test", "Xenon Maintainer");
    const alice = await registerVerifiedMember("alice@example.test", "Alice");
    const bob = await registerVerifiedMember("bob@example.test", "Bob");
    const carol = await registerVerifiedMember("carol@example.test", "Carol");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });

    const xenon = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Browser",
      categories: ["Sync"],
    });
    const talaria = await owner.client.mutation(api.access.createBoard, {
      slug: "talaria",
      name: "Talaria",
      summary: "Reader",
      categories: ["Layout"],
    });
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: xenon.boardId,
      participantHandle: maintainer.handle,
    });

    const xenonItem = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Offline sync queue",
      summary: "Queue writes while offline.",
      kind: "feature",
      category: "Sync",
    });
    const talariaItem = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: talaria.boardId,
      title: "Bookmark export",
      summary: "Export bookmarks cleanly.",
      kind: "feature",
      category: "Layout",
    });

    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      following: true,
    });
    await carol.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      following: true,
    });
    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: talaria.boardId,
      feedbackItemId: talariaItem.id,
      following: true,
    });

    // Simulate mail timeout: public reply MUST succeed independently!
    // While delivery #1 is in flight, delivery #2 must remain queued with NO lease until its turn.
    setMailBehavior("timeout");
    const firstAttemptStarted = waitForNextMailAttempt();
    const reply = await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      body: "Will ship soon.",
    });
    expect(reply.id).toBeTruthy();

    // Run fanout to completion (schedules deliverDueBatch), start deliverDueBatch, wait until
    // createResendMailAdapter has armed its timeout and entered fetch for the first delivery.
    await vi.advanceTimersByTimeAsync(1);
    await t.finishInProgressScheduledFunctions();
    await vi.advanceTimersByTimeAsync(1);
    await firstAttemptStarted;

    // Verify just-in-time single-delivery leasing: only ONE delivery is in "sending" with a lease;
    // the second delivery is still "queued" without a lease so slow sends never expire queued leases.
    const inFlightRows = await t.run(
      async (ctx) => await ctx.db.query("notificationDeliveries").collect(),
    );
    expect(inFlightRows).toHaveLength(2);
    expect(inFlightRows.filter((row) => row.status === "sending")).toHaveLength(1);
    const waitingRow = inFlightRows.find((row) => row.status === "queued");
    expect(waitingRow).toBeDefined();
    expect(waitingRow!.leaseExpiresAt).toBeUndefined();

    // Arm wait for delivery #2, let delivery #1 time out, then let delivery #2 time out as well.
    const secondAttemptStarted = waitForNextMailAttempt();
    await vi.advanceTimersByTimeAsync(COMMUNITY_NOTIFICATION_LIMITS.mailTimeoutMs + 100);
    await secondAttemptStarted;
    await vi.advanceTimersByTimeAsync(COMMUNITY_NOTIFICATION_LIMITS.mailTimeoutMs + 100);
    await t.finishInProgressScheduledFunctions();
    expect(sentNotificationMail).toHaveLength(0);
    expect(attemptedNotificationMail).toHaveLength(2);

    // Public/regular members cannot read operator delivery status.
    const forbiddenParticipant = await captureCommunityError(() =>
      alice.client.query(api.notifications.listOperatorDeliveries, {}),
    );
    expect(forbiddenParticipant.code).toBe("forbidden");

    // Maintainer sees Xenon delivery failures, never sees recipient email or Talaria board.
    const maintDeliveries = await maintainer.client.query(
      api.notifications.listOperatorDeliveries,
      {},
    );
    expect(maintDeliveries.entries).toHaveLength(2);
    const failedEntry = maintDeliveries.entries[0]!;
    expect(failedEntry.status).toBe("retry_scheduled");
    expect(failedEntry.retryable).toBe(true);
    expect(failedEntry.attemptCount).toBe(1);
    expect(failedEntry.lastError).toContain("timed out");
    expect(JSON.stringify(maintDeliveries.entries)).not.toContain("alice@example.test");
    expect(JSON.stringify(maintDeliveries.entries)).not.toContain("carol@example.test");
    expect(Reflect.get(failedEntry, "recipientAuthUserId")).toBeUndefined();

    // Maintainer cannot query Talaria deliveries.
    const forbiddenOtherBoard = await captureCommunityError(() =>
      maintainer.client.query(api.notifications.listOperatorDeliveries, {
        boardId: talaria.boardId,
      }),
    );
    expect(forbiddenOtherBoard.code).toBe("forbidden");

    // Provider recovers; advance past scheduled retry backoff -> delivers BOTH with bit-for-bit
    // identical payloads (body, unsubscribe tokens, List-Unsubscribe header, and Idempotency-Key).
    const firstAttemptByRecipient = new Map(
      attemptedNotificationMail.map((mail) => [mail.to, mail]),
    );
    setMailBehavior("ok");
    await vi.advanceTimersByTimeAsync(COMMUNITY_NOTIFICATION_LIMITS.retryBaseDelayMs + 1_000);
    await t.finishInProgressScheduledFunctions();

    expect(sentNotificationMail).toHaveLength(2);
    for (const delivered of sentNotificationMail) {
      expect(delivered).toEqual(firstAttemptByRecipient.get(delivered.to));
    }

    const afterRecovery = await maintainer.client.query(
      api.notifications.listOperatorDeliveries,
      {},
    );
    expect(afterRecovery.entries.every((entry) => entry.status === "sent")).toBe(true);
    expect(afterRecovery.entries.every((entry) => entry.attemptCount === 2)).toBe(true);

    // Non-retryable 400 error marks failed with retryable: false and rejects manual retry.
    setMailBehavior("client_error");
    await bob.client.mutation(api.comments.create, {
      boardId: talaria.boardId,
      feedbackItemId: talariaItem.id,
      body: "Trigger permanent provider error.",
    });
    await runScheduledBatch();

    const ownerTalaria = await owner.client.query(api.notifications.listOperatorDeliveries, {
      boardId: talaria.boardId,
    });
    expect(ownerTalaria.entries[0]!.status).toBe("failed");
    expect(ownerTalaria.entries[0]!.retryable).toBe(false);
    expect(ownerTalaria.entries[0]!.lastHttpStatus).toBe(400);

    const retryRejected = await captureCommunityError(() =>
      owner.client.mutation(api.notifications.retryDelivery, {
        deliveryId: ownerTalaria.entries[0]!.id,
      }),
    );
    expect(retryRejected.code).toBe("delivery_not_retryable");
  });

  it("suppresses delivery when a comment is withdrawn, content is hidden, or follower is suspended before delivery runs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T14:00:00.000Z"));

    const { t, registerVerifiedMember, sentNotificationMail, runScheduledBatch } = createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Owner");
    const alice = await registerVerifiedMember("alice@example.test", "Alice");
    const carol = await registerVerifiedMember("carol@example.test", "Carol");
    const bob = await registerVerifiedMember("bob@example.test", "Bob");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });

    const xenon = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Browser",
      categories: ["Sync"],
    });
    const item = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Private tabs",
      summary: "Keep private tabs isolated.",
      kind: "feature",
      category: "Sync",
    });

    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: item.id,
      following: true,
    });
    await carol.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: item.id,
      following: true,
    });

    // Bob posts a comment containing text, then immediately withdraws it BEFORE scheduled delivery runs!
    const withdrawnReply = await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: item.id,
      body: "SECRET_WITHDRAWN_TEXT_DO_NOT_SEND",
    });
    await bob.client.mutation(api.comments.withdraw, {
      commentId: withdrawnReply.id,
      expectedVersion: withdrawnReply.version,
    });
    await runScheduledBatch();
    expect(sentNotificationMail).toHaveLength(0);

    // Now Bob posts a visible reply, and Carol is suspended on the board BEFORE delivery runs.
    await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: item.id,
      body: "Visible update for active followers.",
    });
    await owner.client.mutation(api.moderation.setBoardSuspension, {
      boardId: xenon.boardId,
      participantHandle: carol.handle,
      suspended: true,
      reason: "Board policy violation",
    });
    await runScheduledBatch();

    expect(sentNotificationMail).toHaveLength(1);
    expect(sentNotificationMail[0]!.to).toBe("alice@example.test");
    expect(sentNotificationMail[0]!.text).not.toContain("SECRET_WITHDRAWN_TEXT_DO_NOT_SEND");

    const ownerDeliveries = await owner.client.query(api.notifications.listOperatorDeliveries, {
      boardId: xenon.boardId,
    });
    const suppressedReasons = ownerDeliveries.entries
      .filter((entry) => entry.status === "suppressed")
      .map((entry) => entry.suppressionReason);
    expect(suppressedReasons).toContain("board_suspended");
  });

  it("enforces independent preferences for two accounts, keeps sign-in OTP mail independent, supports typed status/release events, and enforces scoped & expiring unsubscribe tokens", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T15:00:00.000Z"));

    const {
      t,
      authFetch,
      registerVerifiedMember,
      sentOtpMail,
      sentNotificationMail,
      runScheduledBatch,
    } = createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Owner");
    const alice = await registerVerifiedMember("alice@example.test", "Alice");
    const dave = await registerVerifiedMember("dave@example.test", "Dave");
    const bob = await registerVerifiedMember("bob@example.test", "Bob");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });

    const xenon = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Browser",
      categories: ["Sync"],
    });
    const item1 = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Passkey autofill",
      summary: "Autofill passkeys in dialogs.",
      kind: "feature",
      category: "Sync",
    });
    const item2 = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Keyboard shortcuts",
      summary: "Customize shortcuts.",
      kind: "feature",
      category: "Sync",
    });

    // Both Alice and Dave follow item1; Alice also follows item2.
    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: item1.id,
      following: true,
    });
    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: item2.id,
      following: true,
    });
    await dave.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: item1.id,
      following: true,
    });

    // Dave disables newReplyEnabled while keeping statusChangeEnabled true; Alice keeps defaults.
    await dave.client.mutation(api.notifications.updatePreferences, {
      newReplyEnabled: false,
      statusChangeEnabled: true,
      releasePublishedEnabled: false,
    });

    // Reply delivers ONLY to Alice, NOT to Dave!
    await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: item1.id,
      body: "First reply checking independent preferences.",
    });
    await runScheduledBatch();
    expect(sentNotificationMail).toHaveLength(1);
    expect(sentNotificationMail[0]!.to).toBe("alice@example.test");

    // Typed status_changed event delivers to BOTH Alice and Dave (Dave kept statusChangeEnabled: true).
    await t.mutation(internal.notifications.recordTypedEvent, {
      eventKind: "status_changed",
      feedbackItemId: item1.id,
      actorAuthUserId: owner.userId,
      actorDisplayName: owner.displayName,
      fromStatus: "under_review",
      toStatus: "planned",
    });
    await runScheduledBatch();
    expect(sentNotificationMail).toHaveLength(3);
    const statusRecipients = sentNotificationMail.slice(1).map((m) => m.to);
    statusRecipients.sort();
    expect(statusRecipients).toEqual(["alice@example.test", "dave@example.test"]);

    // Typed release_published event delivers ONLY to Alice (Dave disabled releasePublishedEnabled).
    await t.mutation(internal.notifications.recordTypedEvent, {
      eventKind: "release_published",
      feedbackItemId: item1.id,
      actorAuthUserId: owner.userId,
      actorDisplayName: owner.displayName,
      releaseTag: "v2.4.0",
      summaryExcerpt: "Passkey autofill is now live in v2.4.0.",
    });
    await runScheduledBatch();
    expect(sentNotificationMail).toHaveLength(4);
    expect(sentNotificationMail[3]!.to).toBe("alice@example.test");
    expect(sentNotificationMail[3]!.subject).toContain("v2.4.0");

    // Extract Alice's scoped unsubscribe tokens from the first email.
    const aliceTokens = extractUnsubscribeTokens(sentNotificationMail[0]!.text);
    const daveTokens = extractUnsubscribeTokens(
      sentNotificationMail.find((m) => m.to === "dave@example.test")!.text,
    );

    // Unauthenticated inspection returns only safe public scope info (never email or userId).
    const inspected = await t.query(api.notifications.inspectUnsubscribeToken, {
      token: aliceTokens.requestToken,
    });
    expect(inspected).toEqual({
      status: "valid",
      scope: "request",
      boardSlug: "xenon",
      boardName: "Xenon",
      itemSlug: item1.slug,
      itemTitle: "Passkey autofill",
    });
    expect(JSON.stringify(inspected)).not.toContain("alice@example.test");

    // Unauthenticated request-scoped unsubscribe removes ONLY item1 for Alice (item2 remains followed!).
    const redeemedReq = await t.mutation(api.notifications.redeemUnsubscribeToken, {
      token: aliceTokens.requestToken,
    });
    expect(redeemedReq.ok).toBe(true);
    expect(redeemedReq.scope).toBe("request");
    const aliceSubsAfter = await alice.client.query(api.notifications.listMySubscriptions, {});
    expect(aliceSubsAfter.subscriptions.map((s) => s.itemSlug)).toEqual([item2.slug]);

    // Immediately after redeeming, inspection shows already_used; if Alice later re-follows item1,
    // inspecting the same unexpired link rechecks live consent and returns valid so she can unsubscribe again.
    const alreadyUsedReq = await t.query(api.notifications.inspectUnsubscribeToken, {
      token: aliceTokens.requestToken,
    });
    expect(alreadyUsedReq.status).toBe("already_used");
    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: item1.id,
      following: true,
    });
    const refollowedInspect = await t.query(api.notifications.inspectUnsubscribeToken, {
      token: aliceTokens.requestToken,
    });
    expect(refollowedInspect.status).toBe("valid");
    await t.mutation(api.notifications.redeemUnsubscribeToken, {
      token: aliceTokens.requestToken,
    });
    const aliceSubsAfterSecondRedeem = await alice.client.query(
      api.notifications.listMySubscriptions,
      {},
    );
    expect(aliceSubsAfterSecondRedeem.subscriptions.map((s) => s.itemSlug)).toEqual([item2.slug]);

    // RFC 8058 one-click HTTP POST with all_activity token disables Alice's activity emails with ZERO Set-Cookie!
    const oneClickRes = await t.fetch(
      `${COMMUNITY_NOTIFICATIONS_BASE_PATH}/unsubscribe?token=${encodeURIComponent(aliceTokens.allToken)}`,
      { method: "POST" },
    );
    expect(oneClickRes.status).toBe(200);
    expect(oneClickRes.headers.getSetCookie()).toEqual([]);
    const alicePrefs = await alice.client.query(api.notifications.getPreferences, {});
    expect(alicePrefs.emailEnabled).toBe(false);

    // Same live consent recheck for all_activity tokens after re-enabling activity emails.
    expect(
      (
        await t.query(api.notifications.inspectUnsubscribeToken, {
          token: aliceTokens.allToken,
        })
      ).status,
    ).toBe("already_used");
    await alice.client.mutation(api.notifications.updatePreferences, { emailEnabled: true });
    expect(
      (
        await t.query(api.notifications.inspectUnsubscribeToken, {
          token: aliceTokens.allToken,
        })
      ).status,
    ).toBe("valid");
    await t.mutation(api.notifications.redeemUnsubscribeToken, {
      token: aliceTokens.allToken,
    });
    expect((await alice.client.query(api.notifications.getPreferences, {})).emailEnabled).toBe(
      false,
    );

    // Authentication OTP mail stays completely independent even when activity emails are disabled!
    const otpCountBefore = sentOtpMail.length;
    const otpRes = await authFetch("/email-otp/send-verification-otp", {
      method: "POST",
      body: { email: "alice@example.test", type: "sign-in" },
    });
    expect(otpRes.status).toBe(200);
    expect(sentOtpMail.length).toBe(otpCountBefore + 1);

    // Advance past 30-day unsubscribe token TTL -> Dave's token is now expired and rejected!
    vi.advanceTimersByTime(COMMUNITY_NOTIFICATION_LIMITS.unsubscribeTokenTtlMs + 60_000);
    const expiredInspect = await t.query(api.notifications.inspectUnsubscribeToken, {
      token: daveTokens.requestToken,
    });
    expect(expiredInspect).toEqual({ status: "expired" });

    const expiredRedeem = await captureCommunityError(() =>
      t.mutation(api.notifications.redeemUnsubscribeToken, {
        token: daveTokens.requestToken,
      }),
    );
    expect(expiredRedeem.code).toBe("unsubscribe_token_expired");

    const expiredHttp = await t.fetch(
      `${COMMUNITY_NOTIFICATIONS_BASE_PATH}/unsubscribe?token=${encodeURIComponent(daveTokens.allToken)}`,
      { method: "POST" },
    );
    expect(expiredHttp.status).toBe(410);

    // Invalid token rejects cleanly.
    const invalidInspect = await t.query(api.notifications.inspectUnsubscribeToken, {
      token: "0".repeat(64),
    });
    expect(invalidInspect).toEqual({ status: "invalid" });
  });

  it("supports operator manual retry after exhausted retryable failures with identical idempotency key, suppresses hidden items before delivery, and cleans up on item deletion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T16:00:00.000Z"));

    const { t, registerVerifiedMember, sentNotificationMail, setMailBehavior, runScheduledBatch } =
      createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Owner");
    const alice = await registerVerifiedMember("alice@example.test", "Alice");
    const bob = await registerVerifiedMember("bob@example.test", "Bob");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });

    const xenon = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Browser",
      categories: ["Sync"],
    });
    const item1 = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Retryable delivery check",
      summary: "Ensure manual operator retry works.",
      kind: "feature",
      category: "Sync",
    });
    const item2 = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Hidden before delivery",
      summary: "Must not notify if hidden before send.",
      kind: "feature",
      category: "Sync",
    });

    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: item1.id,
      following: true,
    });
    await alice.client.mutation(api.notifications.setFollowing, {
      boardId: xenon.boardId,
      feedbackItemId: item2.id,
      following: true,
    });

    // Hide item2 before scheduled delivery runs -> suppressed with content_unavailable.
    await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: item2.id,
      body: "HIDDEN_ITEM_REPLY_TEXT",
    });
    await owner.client.mutation(api.moderation.moderateContent, {
      boardId: xenon.boardId,
      targetKind: "submission",
      targetId: item2.id,
      action: "hide",
      expectedVersion: item2.version,
      reason: "Hidden before notification send",
    });
    await runScheduledBatch();
    expect(sentNotificationMail).toHaveLength(0);

    // Exhaust all 5 automatic retries on 503 outage -> terminal failed (retryable: true).
    setMailBehavior("server_error");
    await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: item1.id,
      body: "Outage reply that needs manual operator retry.",
    });
    await runScheduledBatch();
    for (
      let attempt = 1;
      attempt < COMMUNITY_NOTIFICATION_LIMITS.maxDeliveryAttempts;
      attempt += 1
    ) {
      await vi.advanceTimersByTimeAsync(COMMUNITY_NOTIFICATION_LIMITS.retryMaxDelayMs + 1_000);
      await t.finishInProgressScheduledFunctions();
    }

    const failedList = await owner.client.query(api.notifications.listOperatorDeliveries, {
      boardId: xenon.boardId,
      status: "failed",
    });
    expect(failedList.entries).toHaveLength(1);
    const exhausted = failedList.entries[0]!;
    expect(exhausted.retryable).toBe(true);
    expect(exhausted.attemptCount).toBe(COMMUNITY_NOTIFICATION_LIMITS.maxDeliveryAttempts);
    expect(exhausted.lastHttpStatus).toBe(503);
    expect(exhausted.lastError).not.toContain("re_test_secret_1234567890");

    const storedRow = await t.run(
      async (ctx) =>
        await ctx.db
          .query("notificationDeliveries")
          .filter((q) => q.eq(q.field("feedbackItemId"), item1.id))
          .unique(),
    );
    const stableIdempotencyKey = storedRow!.idempotencyKey;

    // Provider recovers; owner manually triggers retryDelivery -> succeeds with identical Idempotency-Key & audit entry.
    setMailBehavior("ok");
    const retryRes = await owner.client.mutation(api.notifications.retryDelivery, {
      deliveryId: exhausted.id,
    });
    expect(retryRes.status).toBe("queued");
    expect(retryRes.maxAttempts).toBe(COMMUNITY_NOTIFICATION_LIMITS.maxDeliveryAttempts + 1);
    await runScheduledBatch();

    expect(sentNotificationMail).toHaveLength(1);
    expect(sentNotificationMail[0]!.idempotencyKey).toBe(stableIdempotencyKey);

    const audits = await owner.client.query(api.access.listAuditLogs, {
      boardId: xenon.boardId,
      action: "notification.delivery_retry",
    });
    expect(audits.entries).toHaveLength(1);

    // Verify operator delivery pagination across timestamp ties (same createdAt in one fanout batch):
    // every delivery across all pages is visited exactly once with zero duplicates and zero skips.
    const extraFollowers = [];
    for (const n of [1, 2, 3, 4, 5]) {
      extraFollowers.push(await registerVerifiedMember(`tie-${n}@example.test`, `Tie User ${n}`));
    }
    for (const follower of extraFollowers) {
      await follower.client.mutation(api.notifications.setFollowing, {
        boardId: xenon.boardId,
        feedbackItemId: item1.id,
        following: true,
      });
    }
    const tieReply = await bob.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: item1.id,
      body: "Fanout tie-breaking pagination check.",
    });
    await runScheduledBatch();

    const pagedTieIds: string[] = [];
    let cursorCreatedAt: number | undefined;
    let cursorCreationTime: number | undefined;
    let cursorId: string | undefined;
    let guard = 0;
    while (guard < 10) {
      guard += 1;
      const page = await owner.client.query(api.notifications.listOperatorDeliveries, {
        boardId: xenon.boardId,
        limit: 2,
        ...(cursorCreatedAt !== undefined ? { beforeCreatedAt: cursorCreatedAt } : {}),
        ...(cursorCreationTime !== undefined ? { beforeCreationTime: cursorCreationTime } : {}),
        ...(cursorId !== undefined ? { beforeId: cursorId } : {}),
      });
      for (const entry of page.entries) {
        if (entry.commentId === tieReply.id) {
          pagedTieIds.push(entry.id);
        }
      }
      if (!page.hasMore) break;
      cursorCreatedAt = page.nextBeforeCreatedAt;
      cursorCreationTime = page.nextBeforeCreationTime;
      cursorId = page.nextBeforeId;
    }
    expect(pagedTieIds).toHaveLength(6);
    expect(new Set(pagedTieIds).size).toBe(6);

    // Deleting item1 removes Alice's subscription cleanly.
    await owner.client.mutation(api.portal.deleteFeedbackItem, {
      boardId: xenon.boardId,
      itemSlug: item1.slug,
    });
    const remainingSubs = await alice.client.query(api.notifications.listMySubscriptions, {});
    expect(remainingSubs.subscriptions).toHaveLength(0);
  });
});
