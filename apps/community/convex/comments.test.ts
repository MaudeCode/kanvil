import { register as registerBetterAuth } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import { communityAuthBasePath } from "./auth.config";
import { COMMUNITY_INPUT_LIMITS } from "./policy";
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
      handle: participant.handle,
      displayName: participant.displayName,
      client,
    };
  }

  return { t, registerVerifiedMember };
}

describe("community discussion comments", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of Object.keys(testEnv)) {
      delete process.env[key];
    }
  });

  it("resolves live board-scoped staff badges, enforces author edit/withdraw with version protection, and scrubs withdrawn bodies", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T10:00:00.000Z"));

    const { t, registerVerifiedMember } = createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Portal Owner");
    const maintainer = await registerVerifiedMember("maint@example.test", "Xenon Maintainer");
    const alice = await registerVerifiedMember("alice@example.test", "Alice Member");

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

    await owner.client.mutation(api.access.grantBoardMaintainer, {
      boardId: xenon.boardId,
      participantHandle: maintainer.handle,
    });

    const xenonItem = await alice.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Sync vertical tab groups",
      summary: "Keep groups synced across devices.",
      kind: "feature",
      category: "Sync",
    });
    const talariaItem = await alice.client.mutation(api.portal.submitFeedback, {
      boardId: talaria.boardId,
      title: "Hinge-aware split layout",
      summary: "Snap footnotes across the hinge.",
      kind: "feature",
      category: "Layout",
    });

    // Alice posts comment 1 (safe Markdown), maintainer replies on Xenon (gets team badge) and on Talaria (no team badge!).
    vi.setSystemTime(new Date("2026-12-17T10:01:00.000Z"));
    const c1 = await alice.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      body: "Reproduced on **macOS** with `tabGroups` and [guide](https://example.com/guide).",
      requestId: "cmt-req-0001",
    });
    expect(c1.authorRole).toBeUndefined();
    expect(c1.version).toBe(1);
    expect(c1.canEdit).toBe(true);
    expect(Reflect.get(c1, "authorAuthUserId")).toBeUndefined();
    expect(Reflect.get(c1, "authorHandle")).toBeUndefined();

    // Repeated send with same requestId deduplicates cleanly without creating a second comment.
    const c1Replay = await alice.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      body: "Reproduced on **macOS** with `tabGroups` and [guide](https://example.com/guide).",
      requestId: "cmt-req-0001",
    });
    expect(c1Replay.id).toBe(c1.id);

    // Reusing the same requestId with different text rejects with conflict.
    const conflictReplay = await captureCommunityError(() =>
      alice.client.mutation(api.comments.create, {
        boardId: xenon.boardId,
        feedbackItemId: xenonItem.id,
        body: "Different reply text",
        requestId: "cmt-req-0001",
      }),
    );
    expect(conflictReplay.code).toBe("conflict");
    expect(conflictReplay.field).toBe("requestId");

    vi.setSystemTime(new Date("2026-12-17T10:02:00.000Z"));
    const c2 = await maintainer.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: xenonItem.id,
      body: "Confirmed by Xenon team.",
    });
    expect(c2.authorRole).toBe("team");

    const talariaReply = await maintainer.client.mutation(api.comments.create, {
      boardId: talaria.boardId,
      feedbackItemId: talariaItem.id,
      body: "Commenting as a regular participant on Talaria.",
    });
    expect(talariaReply.authorRole).toBeUndefined();

    // Guest reads chronological discussion and sees Xenon maintainer's team badge without edit rights.
    const guestList = await t.query(api.comments.list, {
      boardSlug: "xenon",
      itemSlug: xenonItem.slug,
    });
    expect(guestList?.commentCount).toBe(2);
    expect(guestList?.comments.map((c) => c.id)).toEqual([c1.id, c2.id]);
    expect(guestList?.comments[0]?.authorRole).toBeUndefined();
    expect(guestList?.comments[1]?.authorRole).toBe("team");
    expect(guestList?.comments.every((c) => !c.canEdit && !c.canWithdraw)).toBe(true);

    // Revoking maintainer grant immediately removes team badge from both list and get projections.
    await owner.client.mutation(api.access.revokeBoardMaintainer, {
      boardId: xenon.boardId,
      participantHandle: maintainer.handle,
    });
    const afterRevoke = await t.query(api.comments.list, {
      boardSlug: "xenon",
      itemSlug: xenonItem.slug,
    });
    expect(afterRevoke?.comments[1]?.authorRole).toBeUndefined();
    const singleAfterRevoke = await t.query(api.comments.get, { commentId: c2.id });
    expect(singleAfterRevoke?.authorRole).toBeUndefined();

    // Another user (even installation owner) cannot edit or withdraw Alice's comment.
    const ownerEditErr = await captureCommunityError(() =>
      owner.client.mutation(api.comments.edit, {
        commentId: c1.id,
        body: "Hijacked edit",
        expectedVersion: 1,
      }),
    );
    expect(ownerEditErr.code).toBe("forbidden");
    const ownerWithdrawErr = await captureCommunityError(() =>
      owner.client.mutation(api.comments.withdraw, {
        commentId: c1.id,
        expectedVersion: 1,
      }),
    );
    expect(ownerWithdrawErr.code).toBe("forbidden");

    // Author edits c1 with expectedVersion 1 -> bumps to version 2.
    vi.setSystemTime(new Date("2026-12-17T10:03:00.000Z"));
    const c1Edited = await alice.client.mutation(api.comments.edit, {
      commentId: c1.id,
      body: "Updated details on **macOS**.",
      expectedVersion: 1,
    });
    expect(c1Edited.version).toBe(2);
    expect(c1Edited.editedAt).toBeDefined();

    // Concurrent edit or withdraw with stale version 1 fails with version_conflict.
    const staleEditErr = await captureCommunityError(() =>
      alice.client.mutation(api.comments.edit, {
        commentId: c1.id,
        body: "Stale edit",
        expectedVersion: 1,
      }),
    );
    expect(staleEditErr.code).toBe("version_conflict");
    const staleWithdrawErr = await captureCommunityError(() =>
      alice.client.mutation(api.comments.withdraw, {
        commentId: c1.id,
        expectedVersion: 1,
      }),
    );
    expect(staleWithdrawErr.code).toBe("version_conflict");

    // Withdrawing c1 (which has later reply c2 after it) retains a placeholder and scrubs the body completely.
    vi.setSystemTime(new Date("2026-12-17T10:04:00.000Z"));
    const withdrawC1 = await alice.client.mutation(api.comments.withdraw, {
      commentId: c1.id,
      expectedVersion: 2,
    });
    expect(withdrawC1.withdrawn).toBe(true);
    expect(withdrawC1.retainPlaceholder).toBe(true);
    expect(withdrawC1.version).toBe(3);

    const listAfterWithdraw = await t.query(api.comments.list, {
      boardSlug: "xenon",
      itemSlug: xenonItem.slug,
    });
    expect(listAfterWithdraw?.commentCount).toBe(1);
    expect(listAfterWithdraw?.comments).toHaveLength(2);
    const placeholder = listAfterWithdraw?.comments[0];
    expect(placeholder?.id).toBe(c1.id);
    expect(placeholder?.withdrawn).toBe(true);
    expect(placeholder?.body).toBeUndefined();
    expect(placeholder?.authorName).toBeUndefined();
    expect(placeholder?.authorRole).toBeUndefined();
    expect(JSON.stringify(listAfterWithdraw)).not.toContain("Updated details");

    const singlePlaceholder = await t.query(api.comments.get, { commentId: c1.id });
    expect(singlePlaceholder?.withdrawn).toBe(true);
    expect(singlePlaceholder?.body).toBeUndefined();

    // Raw DB document also has body scrubbed.
    const rawC1 = await t.run(async (ctx) => {
      const id = ctx.db.normalizeId("feedbackComments", c1.id);
      return id ? ctx.db.get(id) : null;
    });
    expect(rawC1?.body).toBe("");

    // Editing an already-withdrawn comment fails with conflict.
    const editWithdrawnErr = await captureCommunityError(() =>
      alice.client.mutation(api.comments.edit, {
        commentId: c1.id,
        body: "Resurrect",
        expectedVersion: 3,
      }),
    );
    expect(editWithdrawnErr.code).toBe("conflict");

    // Withdrawing the trailing comment c2 (no later replies) removes it without leaving an unnecessary placeholder.
    vi.setSystemTime(new Date("2026-12-17T10:05:00.000Z"));
    const withdrawC2 = await maintainer.client.mutation(api.comments.withdraw, {
      commentId: c2.id,
      expectedVersion: 1,
    });
    expect(withdrawC2.retainPlaceholder).toBe(false);
    const listAfterTailWithdraw = await t.query(api.comments.list, {
      boardSlug: "xenon",
      itemSlug: xenonItem.slug,
    });
    expect(listAfterTailWithdraw?.commentCount).toBe(0);
    expect(listAfterTailWithdraw?.comments.map((c) => c.id)).toEqual([c1.id]);
    expect(await t.query(api.comments.get, { commentId: c2.id })).toBeNull();
  });

  it("enforces disabled comments, unsafe text, input bounds, suspended accounts, hidden parents, hidden comments, and write limits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T11:00:00.000Z"));

    const { t, registerVerifiedMember } = createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Owner");
    const member = await registerVerifiedMember("member@example.test", "Member");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });

    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Board",
      categories: ["Sync"],
    });
    const item = await member.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Test request",
      summary: "Body",
      kind: "bug",
      category: "Sync",
    });

    // Unsafe text and input bounds rejected server-side.
    for (const unsafeBody of [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "![pixel](https://evil.test/p.png)",
      "![pixel][ref]",
      "[click](javascript:alert(1))",
      "[staff](mention:user-1)",
    ]) {
      const err = await captureCommunityError(() =>
        member.client.mutation(api.comments.create, {
          boardId: board.boardId,
          feedbackItemId: item.id,
          body: unsafeBody,
        }),
      );
      expect(err.code, unsafeBody).toBe("unsupported_markup");
    }

    const emptyErr = await captureCommunityError(() =>
      member.client.mutation(api.comments.create, {
        boardId: board.boardId,
        feedbackItemId: item.id,
        body: "   ",
      }),
    );
    expect(emptyErr.code).toBe("invalid_input");

    const oversizedErr = await captureCommunityError(() =>
      member.client.mutation(api.comments.create, {
        boardId: board.boardId,
        feedbackItemId: item.id,
        body: "a".repeat(COMMUNITY_INPUT_LIMITS.commentBodyMax + 1),
      }),
    );
    expect(oversizedErr.code).toBe("invalid_input");

    const initialComment = await member.client.mutation(api.comments.create, {
      boardId: board.boardId,
      feedbackItemId: item.id,
      body: "Valid initial reply",
    });

    // Hidden comment is filtered out of public list and get, and permalink target does not leak its existence.
    const hiddenCommentId = await t.run(async (ctx) => {
      const feedbackItemId = ctx.db.normalizeId("feedbackItems", item.id);
      if (!feedbackItemId) throw new Error("Missing feedbackItemId");
      return ctx.db.insert("feedbackComments", {
        boardId: board.boardId,
        feedbackItemId,
        authorAuthUserId: member.userId,
        authorName: member.displayName,
        body: "Moderated hidden text",
        visibility: "hidden",
        version: 1,
        createdAt: Date.now() + 1000,
        updatedAt: Date.now() + 1000,
      });
    });
    const guestWithHiddenTarget = await t.query(api.comments.list, {
      boardSlug: "xenon",
      itemSlug: item.slug,
      targetCommentId: hiddenCommentId,
    });
    expect(guestWithHiddenTarget?.targetFound).toBe(false);
    expect(guestWithHiddenTarget?.comments.map((c) => c.id)).toEqual([initialComment.id]);
    expect(await t.query(api.comments.get, { commentId: hiddenCommentId })).toBeNull();
    // Board owner can inspect hidden comments through the same common visibility check.
    const ownerHiddenView = await owner.client.query(api.comments.get, {
      commentId: hiddenCommentId,
    });
    expect(ownerHiddenView?.visibility).toBe("hidden");

    // Disabled discussions block create, edit, and withdraw while allowing guests to read existing comments.
    await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: 1,
      discussionsEnabled: false,
    });
    const disabledList = await t.query(api.comments.list, {
      boardSlug: "xenon",
      itemSlug: item.slug,
    });
    expect(disabledList?.discussionsEnabled).toBe(false);
    expect(disabledList?.canComment).toBe(false);
    expect(disabledList?.comments).toHaveLength(1);

    for (const op of [
      () =>
        member.client.mutation(api.comments.create, {
          boardId: board.boardId,
          feedbackItemId: item.id,
          body: "Should fail",
        }),
      () =>
        member.client.mutation(api.comments.edit, {
          commentId: initialComment.id,
          body: "Should fail",
          expectedVersion: 1,
        }),
      () =>
        member.client.mutation(api.comments.withdraw, {
          commentId: initialComment.id,
          expectedVersion: 1,
        }),
    ]) {
      const err = await captureCommunityError(op);
      expect(err.code).toBe("participation_disabled");
    }

    // Re-enable discussions and test hidden parent enforcement.
    await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: board.boardId,
      expectedVersion: 2,
      discussionsEnabled: true,
    });
    await t.run(async (ctx) => {
      const feedbackItemId = ctx.db.normalizeId("feedbackItems", item.id);
      if (!feedbackItemId) throw new Error("Missing feedbackItemId");
      await ctx.db.patch(feedbackItemId, {
        visibility: "hidden",
        published: false,
      });
    });
    expect(
      await member.client.query(api.comments.list, { boardSlug: "xenon", itemSlug: item.slug }),
    ).toBeNull();
    expect(
      await member.client.query(api.comments.get, { commentId: initialComment.id }),
    ).toBeNull();
    const hiddenParentErr = await captureCommunityError(() =>
      member.client.mutation(api.comments.create, {
        boardId: board.boardId,
        feedbackItemId: item.id,
        body: "Reply on hidden parent",
      }),
    );
    expect(hiddenParentErr.code).toBe("not_found");

    // Restore parent visibility and verify suspension & write limits.
    await t.run(async (ctx) => {
      const feedbackItemId = ctx.db.normalizeId("feedbackItems", item.id);
      if (!feedbackItemId) throw new Error("Missing feedbackItemId");
      await ctx.db.patch(feedbackItemId, {
        visibility: "public",
        published: true,
      });
    });
    await owner.client.mutation(api.access.setParticipantSuspension, {
      participantHandle: member.handle,
      suspended: true,
      reason: "Abuse",
    });
    const suspendedErr = await captureCommunityError(() =>
      member.client.mutation(api.comments.create, {
        boardId: board.boardId,
        feedbackItemId: item.id,
        body: "Suspended reply",
      }),
    );
    expect(suspendedErr.code).toBe("account_suspended");

    await owner.client.mutation(api.access.setParticipantSuspension, {
      participantHandle: member.handle,
      suspended: false,
      reason: "Review completed",
    });
    await owner.client.mutation(api.access.updateInstallationSettings, {
      accountWriteLimitMax: 2,
      accountWriteLimitWindowMs: 60_000,
      boardWriteLimitMax: 100,
      boardWriteLimitWindowMs: 60_000,
    });
    vi.setSystemTime(new Date("2026-12-17T11:05:00.000Z"));
    await member.client.mutation(api.comments.create, {
      boardId: board.boardId,
      feedbackItemId: item.id,
      body: "Within limit 1",
    });
    await member.client.mutation(api.comments.create, {
      boardId: board.boardId,
      feedbackItemId: item.id,
      body: "Within limit 2",
    });
    const rateErr = await captureCommunityError(() =>
      member.client.mutation(api.comments.create, {
        boardId: board.boardId,
        feedbackItemId: item.id,
        body: "Exceeds limit",
      }),
    );
    expect(rateErr.code).toBe("rate_limited");
    expect(rateErr.retryAfterMs).toBeGreaterThan(0);
  });

  it("pages older replies in stable chronological order with equal-timestamp tie-breaking and anchors deep permalinks", async () => {
    const { t, registerVerifiedMember } = createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Owner");
    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });

    const board = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Board",
      categories: ["Sync"],
    });
    const item = await owner.client.mutation(api.portal.submitFeedback, {
      boardId: board.boardId,
      title: "Long discussion thread",
      summary: "Many replies.",
      kind: "feature",
      category: "Sync",
    });

    // Seed 28 comments, including 4 sharing the exact same millisecond timestamp to prove deterministic tie-breaking.
    const baseTs = Date.UTC(2026, 11, 17, 12, 0, 0);
    const seededIds: string[] = [];
    await t.run(async (ctx) => {
      const feedbackItemId = ctx.db.normalizeId("feedbackItems", item.id);
      if (!feedbackItemId) throw new Error("Missing feedbackItemId");
      for (let i = 0; i < 28; i += 1) {
        const ts = i >= 10 && i <= 13 ? baseTs + 10_000 : baseTs + i * 1_000;
        const id = await ctx.db.insert("feedbackComments", {
          boardId: board.boardId,
          feedbackItemId,
          authorAuthUserId: owner.userId,
          authorName: owner.displayName,
          body: `Reply #${i + 1}`,
          visibility: "public",
          version: 1,
          createdAt: ts,
          updatedAt: ts,
        });
        seededIds.push(id);
      }
      await ctx.db.patch(feedbackItemId, { commentCount: 28 });
    });

    // Page backwards from latest in batches of 10 until all 28 comments are collected without duplicates or omissions.
    const collected: { id: string; createdAt: number }[] = [];
    let beforeCreatedAt: number | undefined;
    let beforeId: string | undefined;
    let pages = 0;
    while (pages < 5) {
      pages += 1;
      const page = await t.query(api.comments.list, {
        boardSlug: "xenon",
        itemSlug: item.slug,
        limit: 10,
        ...(beforeCreatedAt !== undefined ? { beforeCreatedAt } : {}),
        ...(beforeId !== undefined ? { beforeId } : {}),
      });
      expect(page).not.toBeNull();
      if (!page) break;
      collected.unshift(...page.comments.map((c) => ({ id: c.id, createdAt: c.createdAt })));
      if (!page.hasOlder) break;
      beforeCreatedAt = page.olderBeforeCreatedAt;
      beforeId = page.olderBeforeId;
    }

    expect(collected).toHaveLength(28);
    expect(new Set(collected.map((c) => c.id)).size).toBe(28);
    for (let i = 1; i < collected.length; i += 1) {
      const prev = collected[i - 1]!;
      const curr = collected[i]!;
      const ordered =
        prev.createdAt < curr.createdAt || (prev.createdAt === curr.createdAt && prev.id < curr.id);
      expect(ordered).toBe(true);
    }

    // Permalink anchoring to an older comment (index 3, outside latest 10) loads a window containing it with hasOlder & hasNewer.
    const olderTargetId = seededIds[3]!;
    const anchored = await t.query(api.comments.list, {
      boardSlug: "xenon",
      itemSlug: item.slug,
      limit: 10,
      targetCommentId: olderTargetId,
    });
    expect(anchored?.targetFound).toBe(true);
    expect(anchored?.comments.some((c) => c.id === olderTargetId)).toBe(true);
    expect(anchored?.hasNewer).toBe(true);
    expect(anchored?.newerAfterCreatedAt).toBeDefined();
    expect(anchored?.newerAfterId).toBeDefined();

    // Paging newer from the anchored window advances cleanly toward the latest comment.
    const newerPage = await t.query(api.comments.list, {
      boardSlug: "xenon",
      itemSlug: item.slug,
      limit: 10,
      afterCreatedAt: anchored!.newerAfterCreatedAt!,
      afterId: anchored!.newerAfterId!,
    });
    expect(newerPage?.comments.length).toBeGreaterThan(0);
    const anchoredIds = new Set(anchored!.comments.map((c) => c.id));
    expect(newerPage?.comments.every((c) => !anchoredIds.has(c.id))).toBe(true);
  });
});
