import { register as registerBetterAuth } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import { communityAuthBasePath } from "./auth.config";
import { COMMUNITY_ATTACHMENTS_BASE_PATH } from "./policy";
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

// Minimal valid 1x1 PNG bytes for testing visibility-checked screenshot delivery.
const tinyPngBytes = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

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

function createHarness() {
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
    const participant = await client.mutation(api.participants.updateDisplayName, { displayName });
    return {
      userId: session!.user.id,
      sessionId: session!.session.id,
      cookie,
      handle: participant.handle,
      displayName: participant.displayName,
      client,
    };
  }

  async function stageReadyScreenshot(
    member: Awaited<ReturnType<typeof registerVerifiedMember>>,
    boardId: string,
    targetKind: "submission" | "comment",
    filename = "evidence.png",
  ) {
    const begun = await member.client.mutation(api.attachments.beginUpload, {
      boardId,
      targetKind,
      filename,
      contentType: "image/png",
      sizeBytes: tinyPngBytes.byteLength,
      altText: "Captured screenshot",
    });
    const rawStorageId = await t.run(async (ctx) =>
      ctx.storage.store(new Blob([tinyPngBytes], { type: "image/png" })),
    );
    const sanitizedStorageId = await t.run(async (ctx) =>
      ctx.storage.store(new Blob([tinyPngBytes], { type: "image/png" })),
    );
    await member.client.mutation(internal.attachments.prepareFinalization, {
      stagedUploadId: begun.stagedUploadId,
      rawStorageId,
    });
    await member.client.mutation(internal.attachments.completeFinalization, {
      stagedUploadId: begun.stagedUploadId,
      rawStorageId,
      sanitizedStorageId,
      contentType: "image/png",
      width: 1,
      height: 1,
      sizeBytes: tinyPngBytes.byteLength,
      sha256: "a".repeat(64),
    });
    return begun.stagedUploadId;
  }

  return { t, registerVerifiedMember, stageReadyScreenshot };
}

describe("community moderation, abuse reporting, and participant suspensions", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of Object.keys(testEnv)) {
      delete process.env[key];
    }
  });

  it("bounds submission bursts and requires explicit reasons for installation suspension", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T12:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();

    const owner = await registerVerifiedMember("owner@example.test", "Portal Owner");
    const member = await registerVerifiedMember("member@example.test", "Burst Member");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Fast keyboard-first browser.",
      categories: ["General"],
    });

    vi.advanceTimersByTime(65_000);

    // Installation suspension must require a non-empty reason.
    const missingReasonErr = await captureCommunityError(() =>
      owner.client.mutation(api.access.setParticipantSuspension, {
        participantHandle: member.handle,
        suspended: true,
        reason: "   ",
      }),
    );
    expect(missingReasonErr.code).toBe("invalid_input");
    expect(missingReasonErr.field).toBe("reason");

    // Non-manager rapid submission bursts must be bounded below the general 20/min account write limit,
    // and suspected spam signals must surface in the moderation queue without taking down the posts.
    for (let i = 1; i <= 6; i += 1) {
      await member.client.mutation(api.portal.submitFeedback, {
        boardId: board.boardId,
        title: `Burst submission ${i}`,
        summary: `Testing burst submission details ${i}.`,
        kind: "feature",
        category: "General",
      });
    }
    const burstErr = await captureCommunityError(() =>
      member.client.mutation(api.portal.submitFeedback, {
        boardId: board.boardId,
        title: "Burst submission 7",
        summary: "Seventh rapid submission must be bounded.",
        kind: "feature",
        category: "General",
      }),
    );
    expect(burstErr.code).toBe("rate_limited");
    expect(burstErr.scope).toBe("account");
    expect(burstErr.retryAfterMs).toBeGreaterThan(0);

    // Suspected spam items surfaced automatically while remaining public until reviewed.
    const spamQueue = await owner.client.query(api.moderation.listQueue, {
      boardSlug: "xenon",
      sourceKind: "suspected_spam",
      disposition: "open",
    });
    expect(spamQueue.entries.length).toBeGreaterThanOrEqual(3);
    expect(spamQueue.entries[0]?.spamSignals).toContain("submission_burst");
    expect(spamQueue.entries[0]?.targetVisibility).toBe("public");
  });

  it("suppresses duplicate reports, bounds repeated reports, surfaces link/duplicate spam, and keeps reports private without auto-hiding", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T13:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();

    const owner = await registerVerifiedMember("owner2@example.test", "Owner Two");
    const author = await registerVerifiedMember("author@example.test", "Post Author");
    const reporterA = await registerVerifiedMember("rep-a@example.test", "Reporter Alice");
    const reporterB = await registerVerifiedMember("rep-b@example.test", "Reporter Bob");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "talaria",
      name: "Talaria",
      summary: "Dual-screen reader companion.",
      categories: ["General"],
    });

    vi.advanceTimersByTime(65_000);

    // Excessive links post triggers automated suspected_spam without taking the post down.
    const linkHeavyPost = await author.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Check all these promo links",
      summary:
        "See https://one.invalid https://two.invalid https://three.invalid https://four.invalid for details.",
      kind: "suggestion",
      category: "General",
    });
    expect(linkHeavyPost.visibility).toBe("public");

    // Normal post + comment for abuse reporting.
    const normalPost = await author.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Sync reader highlights offline",
      summary: "Store highlights locally when disconnected.",
      kind: "feature",
      category: "General",
    });
    const comment = await author.client.mutation(api.comments.create, {
      boardId: board.boardId,
      feedbackItemId: normalPost.id,
      body: "Adding a duplicate reply body to test spam detection later.",
    });
    // Duplicate comment text also triggers suspected_spam without hiding the comment.
    const dupComment = await author.client.mutation(api.comments.create, {
      boardId: board.boardId,
      feedbackItemId: normalPost.id,
      body: "Adding a duplicate reply body to test spam detection later.",
    });
    expect(dupComment.visibility).toBe("public");

    // Guests cannot report content.
    const guestErr = await captureCommunityError(() =>
      t.mutation(api.moderation.reportContent, {
        boardId: board.boardId,
        targetKind: "submission",
        targetId: normalPost.id,
        reasonCategory: "spam",
        reason: "Guest probe",
      }),
    );
    expect(guestErr.code).toBe("unauthenticated");

    // Report requires a valid plain-text reason without markup.
    const markupErr = await captureCommunityError(() =>
      reporterA.client.mutation(api.moderation.reportContent, {
        boardId: board.boardId,
        targetKind: "submission",
        targetId: normalPost.id,
        reasonCategory: "spam",
        reason: "<script>alert(1)</script> bad",
      }),
    );
    expect(markupErr.code).toBe("unsupported_markup");

    // First report succeeds; duplicate report by same member is suppressed without inflating reportCount.
    const firstReport = await reporterA.client.mutation(api.moderation.reportContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: normalPost.id,
      reasonCategory: "spam",
      reason: "Private abuse report note from Alice",
    });
    expect(firstReport).toMatchObject({ status: "submitted", suppressed: false });

    const duplicateReport = await reporterA.client.mutation(api.moderation.reportContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: normalPost.id,
      reasonCategory: "harassment",
      reason: "Second duplicate click from Alice",
    });
    expect(duplicateReport).toEqual({
      queueItemId: firstReport.queueItemId,
      status: "duplicate_suppressed",
      suppressed: true,
    });

    // Second distinct member reporting increments reportCount and adds multiple_reports signal,
    // yet reports alone NEVER take down the post.
    const secondReport = await reporterB.client.mutation(api.moderation.reportContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: normalPost.id,
      reasonCategory: "off_topic",
      reason: "Private abuse report note from Bob",
    });
    expect(secondReport).toEqual({
      queueItemId: firstReport.queueItemId,
      status: "submitted",
      suppressed: false,
    });

    const publicItem = await t.query(api.portal.getItem, {
      boardSlug: "talaria",
      itemSlug: normalPost.slug,
    });
    expect(publicItem?.visibility).toBe("public");
    // Private reporter identities, report reasons, and queue data never appear on public payloads.
    const serializedPublic = JSON.stringify({
      item: publicItem,
      status: await t.query(api.portal.status, {}),
      board: await t.query(api.portal.getBoard, { slug: "talaria" }),
      comments: await t.query(api.comments.list, {
        boardSlug: "talaria",
        itemSlug: normalPost.slug,
      }),
    });
    expect(serializedPublic).not.toContain("Private abuse report note");
    expect(serializedPublic).not.toContain(reporterA.handle);
    expect(serializedPublic).not.toContain(reporterB.handle);
    expect(serializedPublic).not.toContain("reportCount");

    // Repeated reports are bounded by the dedicated per-account report limit (5 per 10 min).
    // Reporter A already used 2 report slots (first + duplicate). Use 3 more, then 6th must fail with rate_limited.
    await reporterA.client.mutation(api.moderation.reportContent, {
      boardId: board.boardId,
      targetKind: "comment",
      targetId: comment.id,
      reasonCategory: "inappropriate",
      reason: "Reporting first comment",
    });
    await reporterA.client.mutation(api.moderation.reportContent, {
      boardId: board.boardId,
      targetKind: "comment",
      targetId: dupComment.id,
      reasonCategory: "spam",
      reason: "Reporting duplicate comment",
    });
    await reporterA.client.mutation(api.moderation.reportContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: linkHeavyPost.id,
      reasonCategory: "spam",
      reason: "Reporting link heavy post",
    });
    const reportLimitErr = await captureCommunityError(() =>
      reporterA.client.mutation(api.moderation.reportContent, {
        boardId: board.boardId,
        targetKind: "submission",
        targetId: normalPost.id,
        reasonCategory: "other",
        reason: "Sixth report inside window must fail",
      }),
    );
    expect(reportLimitErr.code).toBe("rate_limited");
    expect(reportLimitErr.scope).toBe("account");

    // Owner sees indexed queue with accurate report counts, duplicate suppression, and automated spam signals.
    const allOpen = await owner.client.query(api.moderation.listQueue, {
      boardSlug: "talaria",
      disposition: "open",
    });
    const reportedEntry = allOpen.entries.find((e) => e.id === firstReport.queueItemId);
    expect(reportedEntry).toMatchObject({
      reportCount: 2,
      spamSignals: ["multiple_reports"],
      targetVisibility: "public",
    });
    expect(reportedEntry?.reports).toHaveLength(2);

    const linkEntry = allOpen.entries.find((e) => e.feedbackItemId === linkHeavyPost.id);
    expect(linkEntry?.spamSignals).toContain("excessive_links");
    const dupCommentEntry = allOpen.entries.find((e) => e.commentId === dupComment.id);
    expect(dupCommentEntry?.spamSignals).toContain("duplicate_content");
  });

  it("enforces two-board maintainer isolation, indexed queue filters, competing decision conflicts, and private audit logs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T14:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();

    const owner = await registerVerifiedMember("owner3@example.test", "Owner Three");
    const maintA1 = await registerVerifiedMember("maint-a1@example.test", "Maintainer Alpha 1");
    const maintA2 = await registerVerifiedMember("maint-a2@example.test", "Maintainer Alpha 2");
    const maintB = await registerVerifiedMember("maint-b@example.test", "Maintainer Beta");
    const member = await registerVerifiedMember("member3@example.test", "Community Member");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    const boardA = await owner.client.mutation(api.access.createBoard, {
      slug: "alpha",
      name: "Alpha",
      summary: "Alpha board",
      categories: ["General"],
    });
    const boardB = await owner.client.mutation(api.access.createBoard, {
      slug: "beta",
      name: "Beta",
      summary: "Beta board",
      categories: ["General"],
    });
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: boardA.boardId,
      participantHandle: maintA1.handle,
    });
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: boardA.boardId,
      participantHandle: maintA2.handle,
    });
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: boardB.boardId,
      participantHandle: maintB.handle,
    });

    vi.advanceTimersByTime(65_000);

    const postA = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardA.boardId,
      title: "Alpha request to review",
      summary: "Alpha body",
      kind: "feature",
      category: "General",
    });
    const postB = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardB.boardId,
      title: "Beta request to review",
      summary: "Beta body",
      kind: "bug",
      category: "General",
    });
    const commentB = await member.client.mutation(api.comments.create, {
      boardId: boardB.boardId,
      feedbackItemId: postB.id,
      body: "Beta comment to report",
    });

    const reportA = await owner.client.mutation(api.moderation.reportContent, {
      boardId: boardA.boardId,
      targetKind: "submission",
      targetId: postA.id,
      reasonCategory: "off_topic",
      reason: "Off-topic on Alpha",
    });
    const reportB = await owner.client.mutation(api.moderation.reportContent, {
      boardId: boardB.boardId,
      targetKind: "comment",
      targetId: commentB.id,
      reasonCategory: "harassment",
      reason: "Abusive comment on Beta",
    });

    // Ordinary members cannot read the moderation queue or moderate content.
    expect(
      (await captureCommunityError(() => member.client.query(api.moderation.listQueue, {}))).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.moderation.decideQueueItem, {
            queueItemId: reportA.queueItemId,
            expectedVersion: 1,
            action: "dismiss",
            reason: "Trying to dismiss own report",
          }),
        )
      ).code,
    ).toBe("forbidden");

    // Maintainer A only sees Alpha's queue and cannot access or act on Beta.
    const maintAQueue = await maintA1.client.query(api.moderation.listQueue, {});
    expect(maintAQueue.entries.map((entry) => entry.boardSlug)).toEqual(["alpha"]);
    expect(
      (
        await captureCommunityError(() =>
          maintA1.client.query(api.moderation.listQueue, { boardSlug: "beta" }),
        )
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          maintA1.client.mutation(api.moderation.decideQueueItem, {
            queueItemId: reportB.queueItemId,
            expectedVersion: 1,
            action: "hide_content",
            reason: "Cross-board moderation attempt",
          }),
        )
      ).code,
    ).toBe("forbidden");

    // Maintainer A cannot suspend across the installation.
    expect(
      (
        await captureCommunityError(() =>
          maintA1.client.mutation(api.moderation.decideQueueItem, {
            queueItemId: reportA.queueItemId,
            expectedVersion: 1,
            action: "suspend_installation",
            reason: "Escalation attempt",
          }),
        )
      ).code,
    ).toBe("forbidden");

    // Competing decisions on the same queue item: Maintainer A1 succeeds with expectedVersion=1,
    // Maintainer A2 fails with version_conflict using stale expectedVersion=1.
    const firstDecision = await maintA1.client.mutation(api.moderation.decideQueueItem, {
      queueItemId: reportA.queueItemId,
      expectedVersion: 1,
      action: "dismiss",
      reason: "Reviewed and confirmed in scope for Alpha",
    });
    expect(firstDecision).toMatchObject({
      disposition: "dismissed",
      outcome: "dismissed",
      version: 2,
    });

    const competingErr = await captureCommunityError(() =>
      maintA2.client.mutation(api.moderation.decideQueueItem, {
        queueItemId: reportA.queueItemId,
        expectedVersion: 1,
        action: "hide_content",
        reason: "Competing hide decision with stale version",
      }),
    );
    expect(competingErr.code).toBe("version_conflict");

    // Indexed filters by board, targetKind, and disposition return exact subsets.
    const ownerCommentsOpen = await owner.client.query(api.moderation.listQueue, {
      targetKind: "comment",
      disposition: "open",
    });
    expect(ownerCommentsOpen.entries.map((entry) => entry.id)).toEqual([reportB.queueItemId]);

    const ownerDismissed = await owner.client.query(api.moderation.listQueue, {
      boardSlug: "alpha",
      disposition: "dismissed",
    });
    expect(ownerDismissed.entries.map((entry) => entry.id)).toEqual([reportA.queueItemId]);
    expect(ownerDismissed.entries[0]?.resolutionReason).toBe(
      "Reviewed and confirmed in scope for Alpha",
    );

    // Restricted audit log captures actor, target, action, outcome, and reason.
    const auditLogs = await maintA1.client.query(api.access.listAuditLogs, {
      boardId: boardA.boardId,
      action: "moderation.report_dismiss",
    });
    expect(auditLogs.entries).toHaveLength(1);
    expect(auditLogs.entries[0]?.actorHandle).toBe(maintA1.handle);
    expect(auditLogs.entries[0]?.targetHandle).toBe(member.handle);
    expect(auditLogs.entries[0]?.metadata).toContain("Reviewed and confirmed in scope for Alpha");
    expect(auditLogs.entries[0]?.metadata).toContain("dismissed");
  });

  it("applies hide and restore immediately across search, ranking, detail, comments, and screenshot URLs, without overriding hidden parents or archived boards", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T15:00:00.000Z"));
    const { t, registerVerifiedMember, stageReadyScreenshot } = createHarness();

    const owner = await registerVerifiedMember("owner4@example.test", "Owner Four");
    const maintainer = await registerVerifiedMember("maint4@example.test", "Board Maintainer");
    const author = await registerVerifiedMember("author4@example.test", "Screenshot Author");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Fast browser",
      categories: ["Sync"],
    });
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: board.boardId,
      participantHandle: maintainer.handle,
    });

    vi.advanceTimersByTime(65_000);

    const subStageId = await stageReadyScreenshot(author, board.boardId, "submission", "post.png");
    const item = await author.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Synchronize split tabs cleanly",
      summary: "Ensure split tab panes synchronize state reliably.",
      kind: "feature",
      category: "Sync",
      attachments: [{ stagedUploadId: subStageId, altText: "Split tab pane screenshot" }],
    });
    const postAttachment = item.attachments?.[0];
    expect(postAttachment).toBeDefined();

    const commentStageId = await stageReadyScreenshot(
      author,
      board.boardId,
      "comment",
      "reply.png",
    );
    const comment = await author.client.mutation(api.comments.create, {
      boardId: board.boardId,
      feedbackItemId: item.id,
      body: "Attached follow-up screenshot for split tabs.",
      attachments: [{ stagedUploadId: commentStageId, altText: "Reply screenshot" }],
    });
    const commentAttachment = comment.attachments?.[0];
    expect(commentAttachment).toBeDefined();

    // Baseline: guest reads every public surface including both screenshot links.
    expect((await t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${postAttachment!.id}`)).status).toBe(
      200,
    );
    expect(
      (await t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${commentAttachment!.id}`)).status,
    ).toBe(200);
    expect(
      (await t.query(api.portal.getBoard, { slug: "xenon", sort: "top" }))?.items,
    ).toHaveLength(1);
    expect(
      (await t.query(api.portal.getBoard, { slug: "xenon", q: "synchronize" }))?.items,
    ).toHaveLength(1);
    expect(
      await t.query(api.portal.suggestSimilar, { boardSlug: "xenon", query: "synchronize split" }),
    ).toHaveLength(1);

    // 1. Hide the comment first: disappears from comments.list, comments.get, and its screenshot URL returns 404.
    const hideCommentRes = await maintainer.client.mutation(api.moderation.moderateContent, {
      boardId: board.boardId,
      targetKind: "comment",
      targetId: comment.id,
      action: "hide",
      expectedVersion: comment.version,
      reason: "Off-topic screenshot reply",
    });
    expect(hideCommentRes.visibility).toBe("hidden");
    expect(hideCommentRes.effectivePublic).toBe(false);

    expect(await t.query(api.comments.get, { commentId: comment.id })).toBeNull();
    expect(
      (await t.query(api.comments.list, { boardSlug: "xenon", itemSlug: item.slug }))?.comments,
    ).toHaveLength(0);
    expect(
      (await t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${commentAttachment!.id}`)).status,
    ).toBe(404);
    // Author's existing session cannot edit or withdraw the hidden comment.
    expect(
      (
        await captureCommunityError(() =>
          author.client.mutation(api.comments.edit, {
            commentId: comment.id,
            body: "Attempt to edit hidden comment",
            expectedVersion: hideCommentRes.version,
          }),
        )
      ).code,
    ).toBe("not_found");

    // 2. Hide the parent request too: disappears from discovery, list, ranking, search, suggestions, detail, and earlier screenshot link.
    const hideItemRes = await maintainer.client.mutation(api.moderation.moderateContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: item.id,
      action: "hide",
      expectedVersion: item.version,
      reason: "Hidden during spam investigation",
    });
    expect(hideItemRes.visibility).toBe("hidden");

    expect((await t.query(api.portal.status, {})).items).toHaveLength(0);
    expect(
      (await t.query(api.portal.getBoard, { slug: "xenon", sort: "top" }))?.items,
    ).toHaveLength(0);
    expect(
      (await t.query(api.portal.getBoard, { slug: "xenon", sort: "trending" }))?.items,
    ).toHaveLength(0);
    expect(
      (await t.query(api.portal.getBoard, { slug: "xenon", q: "synchronize" }))?.items,
    ).toHaveLength(0);
    expect(
      await t.query(api.portal.suggestSimilar, { boardSlug: "xenon", query: "synchronize split" }),
    ).toHaveLength(0);
    expect(
      await t.query(api.portal.getItem, { boardSlug: "xenon", itemSlug: item.slug }),
    ).toBeNull();
    expect(
      await t.query(api.comments.list, { boardSlug: "xenon", itemSlug: item.slug }),
    ).toBeNull();
    expect((await t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${postAttachment!.id}`)).status).toBe(
      404,
    );
    // Author's existing session cannot vote or comment on the hidden request.
    expect(
      (
        await captureCommunityError(() =>
          author.client.mutation(api.portal.setVote, {
            boardId: board.boardId,
            itemId: item.id,
            direction: null,
          }),
        )
      ).code,
    ).toBe("not_found");

    // 3. Restoring the comment while parent request is STILL hidden must NOT override the hidden parent!
    const restoreCommentWhileParentHidden = await maintainer.client.mutation(
      api.moderation.moderateContent,
      {
        boardId: board.boardId,
        targetKind: "comment",
        targetId: comment.id,
        action: "restore",
        expectedVersion: hideCommentRes.version,
        reason: "Comment itself cleared review",
      },
    );
    expect(restoreCommentWhileParentHidden.visibility).toBe("public");
    expect(restoreCommentWhileParentHidden.effectivePublic).toBe(false);
    expect(
      await t.query(api.portal.getItem, { boardSlug: "xenon", itemSlug: item.slug }),
    ).toBeNull();
    expect(await t.query(api.comments.get, { commentId: comment.id })).toBeNull();
    expect(
      (await t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${commentAttachment!.id}`)).status,
    ).toBe(404);

    // 4. Restoring the parent request restores BOTH the request, its comment, and BOTH earlier screenshot links!
    const restoreItemRes = await maintainer.client.mutation(api.moderation.moderateContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: item.id,
      action: "restore",
      expectedVersion: hideItemRes.version,
      reason: "Investigation cleared request",
    });
    expect(restoreItemRes.visibility).toBe("public");
    expect(restoreItemRes.effectivePublic).toBe(true);

    expect((await t.query(api.portal.status, {})).items).toHaveLength(1);
    expect(
      (await t.query(api.portal.getBoard, { slug: "xenon", sort: "top" }))?.items,
    ).toHaveLength(1);
    expect(
      (await t.query(api.portal.getBoard, { slug: "xenon", q: "synchronize" }))?.items,
    ).toHaveLength(1);
    expect(
      await t.query(api.portal.suggestSimilar, { boardSlug: "xenon", query: "synchronize split" }),
    ).toHaveLength(1);
    expect(
      (await t.query(api.portal.getItem, { boardSlug: "xenon", itemSlug: item.slug }))?.id,
    ).toBe(item.id);
    expect(
      (await t.query(api.comments.list, { boardSlug: "xenon", itemSlug: item.slug }))?.comments,
    ).toHaveLength(1);
    expect((await t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${postAttachment!.id}`)).status).toBe(
      200,
    );
    expect(
      (await t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${commentAttachment!.id}`)).status,
    ).toBe(200);
    // Verify private moderation reasons never leak in restored public payloads.
    const restoredPublicJson = JSON.stringify({
      item: await t.query(api.portal.getItem, { boardSlug: "xenon", itemSlug: item.slug }),
      comments: await t.query(api.comments.list, { boardSlug: "xenon", itemSlug: item.slug }),
    });
    expect(restoredPublicJson).not.toContain("Investigation cleared request");
    expect(restoredPublicJson).not.toContain("Hidden during spam investigation");

    // 5. Archiving the board and restoring a hidden request must NEVER override the archived board!
    const hideAgain = await maintainer.client.mutation(api.moderation.moderateContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: item.id,
      action: "hide",
      expectedVersion: restoreItemRes.version,
      reason: "Hide before archive check",
    });
    await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: board.version,
      archived: true,
    });
    const restoreOnArchived = await maintainer.client.mutation(api.moderation.moderateContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: item.id,
      action: "restore",
      expectedVersion: hideAgain.version,
      reason: "Restore attempt on archived board",
    });
    expect(restoreOnArchived.effectivePublic).toBe(false);
    expect((await t.query(api.portal.status, {})).boards).toHaveLength(0);
    expect(
      await t.query(api.portal.getItem, { boardSlug: "xenon", itemSlug: item.slug }),
    ).toBeNull();
    expect((await t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${postAttachment!.id}`)).status).toBe(
      404,
    );
  });

  it("enforces discussion lock and board-scoped vs installation-wide suspensions immediately on existing sessions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T16:00:00.000Z"));
    const { t, registerVerifiedMember, stageReadyScreenshot } = createHarness();

    const owner = await registerVerifiedMember("owner5@example.test", "Owner Five");
    const maintA = await registerVerifiedMember("maint5a@example.test", "Maintainer A");
    const member = await registerVerifiedMember("member5@example.test", "Active Member");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    const boardA = await owner.client.mutation(api.access.createBoard, {
      slug: "board-a",
      name: "Board A",
      summary: "Board A",
      categories: ["General"],
    });
    const boardB = await owner.client.mutation(api.access.createBoard, {
      slug: "board-b",
      name: "Board B",
      summary: "Board B",
      categories: ["General"],
    });
    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: boardA.boardId,
      participantHandle: maintA.handle,
    });

    vi.advanceTimersByTime(65_000);

    const itemA = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardA.boardId,
      title: "Heated thread on Board A",
      summary: "Initial post body",
      kind: "suggestion",
      category: "General",
    });
    const itemB = await member.client.mutation(api.portal.submitFeedback, {
      boardId: boardB.boardId,
      title: "Open thread on Board B",
      summary: "Board B body",
      kind: "feature",
      category: "General",
    });
    const replyA = await member.client.mutation(api.comments.create, {
      boardId: boardA.boardId,
      feedbackItemId: itemA.id,
      body: "Initial reply on Board A",
    });

    // 1. Locking discussion blocks create, edit, and withdraw immediately on existing sessions,
    // without exposing private lock reason in public queries.
    const locked = await maintA.client.mutation(api.moderation.moderateContent, {
      boardId: boardA.boardId,
      targetKind: "submission",
      targetId: itemA.id,
      action: "lock_discussion",
      expectedVersion: itemA.version,
      reason: "Private lock reason: thread derailed",
    });
    expect(locked.discussionLocked).toBe(true);

    const lockedItemView = await t.query(api.portal.getItem, {
      boardSlug: "board-a",
      itemSlug: itemA.slug,
    });
    expect(lockedItemView?.discussionLocked).toBe(true);
    expect(JSON.stringify(lockedItemView)).not.toContain("Private lock reason");

    const lockedComments = await member.client.query(api.comments.list, {
      boardSlug: "board-a",
      itemSlug: itemA.slug,
    });
    expect(lockedComments?.discussionLocked).toBe(true);
    expect(lockedComments?.canComment).toBe(false);

    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.comments.create, {
            boardId: boardA.boardId,
            feedbackItemId: itemA.id,
            body: "Reply while locked",
          }),
        )
      ).code,
    ).toBe("discussion_locked");
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.comments.edit, {
            commentId: replyA.id,
            body: "Edit while locked",
            expectedVersion: replyA.version,
          }),
        )
      ).code,
    ).toBe("discussion_locked");
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.comments.withdraw, {
            commentId: replyA.id,
            expectedVersion: replyA.version,
          }),
        )
      ).code,
    ).toBe("discussion_locked");

    // Unlock restores discussion writes.
    await maintA.client.mutation(api.moderation.moderateContent, {
      boardId: boardA.boardId,
      targetKind: "submission",
      targetId: itemA.id,
      action: "unlock_discussion",
      expectedVersion: locked.version,
      reason: "Discussion cooled down",
    });
    const afterUnlockReply = await member.client.mutation(api.comments.create, {
      boardId: boardA.boardId,
      feedbackItemId: itemA.id,
      body: "Reply after unlock succeeds",
    });
    expect(afterUnlockReply.body).toBe("Reply after unlock succeeds");

    // 2. Stage a screenshot on Board A BEFORE suspension to prove existing staged uploads are also blocked.
    const preSuspensionStaged = await stageReadyScreenshot(member, boardA.boardId, "submission");

    // Board A maintainer cannot suspend the owner or suspend on Board B.
    expect(
      (
        await captureCommunityError(() =>
          maintA.client.mutation(api.moderation.setBoardSuspension, {
            boardId: boardA.boardId,
            participantHandle: owner.handle,
            suspended: true,
            reason: "Attempt to suspend owner",
          }),
        )
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await captureCommunityError(() =>
          maintA.client.mutation(api.moderation.setBoardSuspension, {
            boardId: boardB.boardId,
            participantHandle: member.handle,
            suspended: true,
            reason: "Cross-board suspension attempt",
          }),
        )
      ).code,
    ).toBe("forbidden");

    // Board A maintainer suspends member on Board A only.
    await maintA.client.mutation(api.moderation.setBoardSuspension, {
      boardId: boardA.boardId,
      participantHandle: member.handle,
      suspended: true,
      reason: "Repeated spam on Board A",
    });

    const viewerAfterBoardSuspend = await member.client.query(api.auth.viewer, {});
    expect(viewerAfterBoardSuspend.authenticated).toBe(true);
    if (viewerAfterBoardSuspend.authenticated) {
      expect(viewerAfterBoardSuspend.access.suspended).toBe(false);
      expect(viewerAfterBoardSuspend.access.suspendedBoardIds).toEqual([boardA.boardId]);
    }

    // Existing session is immediately blocked from EVERY write on Board A (submit, vote, comment, edit, upload, report)...
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.portal.submitFeedback, {
            boardId: boardA.boardId,
            title: "Blocked post",
            summary: "Blocked",
            kind: "feature",
            category: "General",
          }),
        )
      ).code,
    ).toBe("account_suspended");
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.portal.setVote, {
            boardId: boardA.boardId,
            itemId: itemA.id,
            direction: null,
          }),
        )
      ).code,
    ).toBe("account_suspended");
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.comments.create, {
            boardId: boardA.boardId,
            feedbackItemId: itemA.id,
            body: "Blocked comment",
          }),
        )
      ).code,
    ).toBe("account_suspended");
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.comments.edit, {
            commentId: replyA.id,
            body: "Blocked edit",
            expectedVersion: replyA.version,
          }),
        )
      ).code,
    ).toBe("account_suspended");
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.attachments.updateStagedAltText, {
            stagedUploadId: preSuspensionStaged,
            altText: "Blocked update",
          }),
        )
      ).code,
    ).toBe("account_suspended");
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.moderation.reportContent, {
            boardId: boardA.boardId,
            targetKind: "submission",
            targetId: itemA.id,
            reasonCategory: "other",
            reason: "Blocked report while board suspended",
          }),
        )
      ).code,
    ).toBe("account_suspended");

    // ...while Board B remains completely unaffected!
    const boardBReply = await member.client.mutation(api.comments.create, {
      boardId: boardB.boardId,
      feedbackItemId: itemB.id,
      body: "Board B participation still works",
    });
    expect(boardBReply.body).toBe("Board B participation still works");

    // Board suspension list shows only Board A's suspension for Maintainer A.
    const boardASuspensions = await maintA.client.query(api.moderation.listBoardSuspensions, {});
    expect(boardASuspensions).toHaveLength(1);
    expect(boardASuspensions[0]).toMatchObject({
      boardSlug: "board-a",
      participantHandle: member.handle,
      reason: "Repeated spam on Board A",
    });

    // Reinstating on Board A immediately restores Board A participation.
    await maintA.client.mutation(api.moderation.setBoardSuspension, {
      boardId: boardA.boardId,
      participantHandle: member.handle,
      suspended: false,
      reason: "Suspension period ended",
    });
    const afterReinstateReply = await member.client.mutation(api.comments.create, {
      boardId: boardA.boardId,
      feedbackItemId: itemA.id,
      body: "Participation restored on Board A",
    });
    expect(afterReinstateReply.body).toBe("Participation restored on Board A");

    // 3. Installation-wide suspension by Owner blocks BOTH Board A and Board B immediately.
    await owner.client.mutation(api.moderation.setInstallationSuspension, {
      participantHandle: member.handle,
      suspended: true,
      reason: "Severe cross-board abuse",
    });
    expect(
      (
        await captureCommunityError(() =>
          member.client.mutation(api.comments.create, {
            boardId: boardB.boardId,
            feedbackItemId: itemB.id,
            body: "Blocked across installation",
          }),
        )
      ).code,
    ).toBe("account_suspended");

    // Owner reinstates across installation.
    await owner.client.mutation(api.moderation.setInstallationSuspension, {
      participantHandle: member.handle,
      suspended: false,
      reason: "Appeal accepted by owner",
    });
    const afterGlobalReinstate = await member.client.mutation(api.comments.create, {
      boardId: boardB.boardId,
      feedbackItemId: itemB.id,
      body: "Restored across installation",
    });
    expect(afterGlobalReinstate.body).toBe("Restored across installation");
  });

  it("finds open submission cases past many open comment cases and drains all moderation records on item deletion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T16:00:00.000Z"));
    const { t, registerVerifiedMember } = createHarness();
    const owner = await registerVerifiedMember("cleanup-owner@example.test", "Cleanup Owner");
    const author = await registerVerifiedMember("cleanup-author@example.test", "Cleanup Author");
    const reporterA = await registerVerifiedMember("cleanup-rep-a@example.test", "Reporter A");
    const reporterB = await registerVerifiedMember("cleanup-rep-b@example.test", "Reporter B");

    const { token } = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token });
    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "cleanup-board",
      name: "Cleanup Board",
      summary: "Regression coverage for submission lookup and batch deletion.",
      categories: ["General"],
    });
    const item = await author.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Heavily discussed request",
      summary: "Has many open comment moderation cases alongside its own submission case.",
      kind: "feature",
      category: "General",
    });

    // Seed 120 open comment queue items + 121 reports + 1 open submission queue item
    // so the submission case sits well past the old take(8) lookup and deletion exceeds cleanupBatchSize (100).
    const seededSubmissionQueueId = await t.run(async (ctx) => {
      const boardId = ctx.db.normalizeId("boards", board.boardId)!;
      const feedbackItemId = ctx.db.normalizeId("feedbackItems", item.id)!;
      const now = Date.now();
      for (let i = 0; i < 120; i += 1) {
        const commentId = await ctx.db.insert("feedbackComments", {
          boardId,
          feedbackItemId,
          authorAuthUserId: author.userId,
          authorHandle: author.handle,
          authorName: "Cleanup Author",
          body: `Comment ${i}`,
          visibility: "public",
          version: 1,
          createdAt: now + i,
          updatedAt: now + i,
        });
        const qId = await ctx.db.insert("moderationQueueItems", {
          boardId,
          boardSlug: "cleanup-board",
          boardName: "Cleanup Board",
          targetKind: "comment",
          sourceKind: "report",
          disposition: "open",
          feedbackItemId,
          commentId,
          targetSlug: item.slug,
          targetTitle: item.title,
          targetExcerpt: `Comment ${i}`,
          targetAuthorAuthUserId: author.userId,
          targetAuthorHandle: author.handle,
          targetAuthorDisplayName: "Cleanup Author",
          reportCount: 1,
          spamSignals: [],
          latestReasonCategory: "spam",
          latestReason: `Comment report ${i}`,
          version: 1,
          createdAt: now + i,
          updatedAt: now + i,
        });
        await ctx.db.insert("moderationReports", {
          boardId,
          queueItemId: qId,
          targetKind: "comment",
          feedbackItemId,
          commentId,
          reporterAuthUserId: reporterA.userId,
          reporterHandle: reporterA.handle,
          reporterDisplayName: "Reporter A",
          reasonCategory: "spam",
          reason: `Comment report ${i}`,
          createdAt: now + i,
        });
      }
      const submissionQueueId = await ctx.db.insert("moderationQueueItems", {
        boardId,
        boardSlug: "cleanup-board",
        boardName: "Cleanup Board",
        targetKind: "submission",
        sourceKind: "report",
        disposition: "open",
        feedbackItemId,
        targetSlug: item.slug,
        targetTitle: item.title,
        targetExcerpt: item.summary,
        targetAuthorAuthUserId: author.userId,
        targetAuthorHandle: author.handle,
        targetAuthorDisplayName: "Cleanup Author",
        reportCount: 1,
        spamSignals: [],
        latestReasonCategory: "spam",
        latestReason: "Initial submission report",
        version: 1,
        createdAt: now + 500,
        updatedAt: now + 500,
      });
      await ctx.db.insert("moderationReports", {
        boardId,
        queueItemId: submissionQueueId,
        targetKind: "submission",
        feedbackItemId,
        reporterAuthUserId: reporterA.userId,
        reporterHandle: reporterA.handle,
        reporterDisplayName: "Reporter A",
        reasonCategory: "spam",
        reason: "Initial submission report",
        createdAt: now + 500,
      });
      return submissionQueueId;
    });

    // Duplicate report by Reporter A still finds and suppresses on the existing submission case despite 120 open comment cases.
    const dup = await reporterA.client.mutation(api.moderation.reportContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: item.id,
      reasonCategory: "spam",
      reason: "Duplicate submission report",
    });
    expect(dup).toEqual({
      queueItemId: seededSubmissionQueueId,
      status: "duplicate_suppressed",
      suppressed: true,
    });

    // Second reporter aggregates onto the same submission case rather than creating a second one.
    const agg = await reporterB.client.mutation(api.moderation.reportContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: item.id,
      reasonCategory: "spam",
      reason: "Second reporter confirms spam",
    });
    expect(agg).toEqual({
      queueItemId: seededSubmissionQueueId,
      status: "submitted",
      suppressed: false,
    });

    // Direct submission moderation finds and resolves that exact open submission case.
    await owner.client.mutation(api.moderation.moderateContent, {
      boardId: board.boardId,
      targetKind: "submission",
      targetId: item.id,
      action: "hide",
      expectedVersion: item.version,
      reason: "Hidden via direct moderation",
    });
    const resolvedSubmissionCase = await t.run(async (ctx) => ctx.db.get(seededSubmissionQueueId));
    expect(resolvedSubmissionCase?.disposition).toBe("actioned");
    expect(resolvedSubmissionCase?.outcome).toBe("content_hidden");

    // Deleting the request drains all 121 queue items and 122 reports across scheduled batches, leaving zero orphans.
    await owner.client.mutation(api.portal.deleteFeedbackItem, {
      boardId: board.boardId,
      itemSlug: item.slug,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const remaining = await t.run(async (ctx) => {
      const feedbackItemId = ctx.db.normalizeId("feedbackItems", item.id)!;
      const queueRows = await ctx.db
        .query("moderationQueueItems")
        .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", feedbackItemId))
        .collect();
      const reportRows = await ctx.db
        .query("moderationReports")
        .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", feedbackItemId))
        .collect();
      return { queueCount: queueRows.length, reportCount: reportRows.length };
    });
    expect(remaining).toEqual({ queueCount: 0, reportCount: 0 });
  });
});
