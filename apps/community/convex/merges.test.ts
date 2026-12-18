import { register as registerBetterAuth } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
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

function createHarness() {
  for (const [key, value] of Object.entries(testEnv)) {
    process.env[key] = value;
  }

  const sentOtpMail: CapturedMail[] = [];
  const sentNotificationMail: CapturedMail[] = [];

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url === "https://api.resend.com/emails") {
      const idempotencyKey = req.headers.get("idempotency-key");
      const parsed = resendPayloadSchema.parse(await req.json());
      const record: CapturedMail = {
        to: parsed.to[0] ?? "",
        subject: parsed.subject,
        text: parsed.text,
        idempotencyKey,
      };
      if (idempotencyKey) {
        sentNotificationMail.push(record);
      } else {
        sentOtpMail.push(record);
      }
      return new Response(JSON.stringify({ id: `mail_${Date.now()}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected external fetch during test: ${req.url}`);
  });

  const t = convexTest(schema, modules);
  registerBetterAuth(t);

  const signInWithEmailOtp = async (email: string, displayName?: string) => {
    const startRes = await t.fetch(`${communityAuthBasePath}/email-otp/send-verification-otp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: siteUrl,
      },
      body: JSON.stringify({ email, type: "sign-in" }),
    });
    expect(startRes.status).toBe(200);
    const startBody = z.object({ challenge: z.string() }).parse(await startRes.json());
    const lastMail = sentOtpMail[sentOtpMail.length - 1];
    const otp = lastMail?.text.match(/\b(\d{6})\b/)?.[1];
    if (!otp) throw new Error("OTP not found in captured email");

    const verifyRes = await t.fetch(`${communityAuthBasePath}/sign-in/email-otp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: siteUrl,
      },
      body: JSON.stringify({ email, otp, challenge: startBody.challenge }),
    });
    expect(verifyRes.status).toBe(200);
    const cookie = verifyRes.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0] ?? "")
      .filter(Boolean)
      .join("; ");
    if (!cookie) throw new Error("Expected session cookie from Better Auth");

    const sessionRes = await t.fetch(`${communityAuthBasePath}/get-session`, {
      method: "GET",
      headers: {
        Origin: siteUrl,
        Cookie: cookie,
      },
    });
    const session = sessionResponseSchema.parse(await sessionRes.json());
    if (!session) throw new Error("Expected active session");

    const identity = t.withIdentity({
      subject: session.user.id,
      sessionId: session.session.id,
    });
    if (displayName) {
      await identity.mutation(api.participants.updateDisplayName, { displayName });
    }
    return {
      userId: session.user.id,
      email: session.user.email,
      cookie,
      asUser: identity,
    };
  };

  const bootstrapOwnerAndBoard = async () => {
    const owner = await signInWithEmailOtp("owner@example.test", "Portal Owner");
    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.asUser.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    await owner.asUser.mutation(api.access.updateInstallationSettings, {
      accountWriteLimitMax: 500,
      accountWriteLimitWindowMs: 60_000,
      boardWriteLimitMax: 2000,
      boardWriteLimitWindowMs: 60_000,
    });
    const createdBoard = await owner.asUser.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon Browser",
      summary: "Public feedback for Xenon Browser",
      categories: ["General", "Sync", "Tabs"],
      votingMode: "up_down",
    });
    return {
      owner,
      board: {
        id: createdBoard.boardId,
        slug: createdBoard.slug,
      },
    };
  };

  const seedAttachment = async (options: {
    boardId: Id<"boards">;
    parentKind: "submission" | "comment";
    feedbackItemId: Id<"feedbackItems">;
    commentId?: string;
    ownerAuthUserId: string;
    filename: string;
  }): Promise<Id<"feedbackAttachments">> => {
    return await t.run(async (ctx) => {
      const normalizedCommentId = options.commentId
        ? ctx.db.normalizeId("feedbackComments", options.commentId)
        : null;
      if (options.commentId && !normalizedCommentId) {
        throw new Error(`Invalid comment id: ${options.commentId}`);
      }
      const storageId = await ctx.storage.store(
        new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
          type: "image/png",
        }),
      );
      const now = Date.now();
      const stagedUploadId = await ctx.db.insert("stagedUploads", {
        boardId: options.boardId,
        ownerAuthUserId: options.ownerAuthUserId,
        targetKind: options.parentKind,
        status: "consumed",
        sanitizedStorageId: storageId,
        contentType: "image/png",
        width: 100,
        height: 80,
        sizeBytes: 8,
        sha256: "abc123",
        filename: options.filename,
        altText: `Screenshot ${options.filename}`,
        consumedByParentKind: options.parentKind,
        consumedByParentId: normalizedCommentId ?? options.feedbackItemId,
        consumedAt: now,
        createdAt: now,
        updatedAt: now,
        expiresAt: now + 60_000,
      });
      return await ctx.db.insert("feedbackAttachments", {
        boardId: options.boardId,
        parentKind: options.parentKind,
        feedbackItemId: options.feedbackItemId,
        ...(normalizedCommentId ? { commentId: normalizedCommentId } : {}),
        ownerAuthUserId: options.ownerAuthUserId,
        stagedUploadId,
        storageId,
        contentType: "image/png",
        width: 100,
        height: 80,
        sizeBytes: 8,
        sha256: "abc123",
        filename: options.filename,
        altText: `Screenshot ${options.filename}`,
        position: 0,
        createdAt: now,
      });
    });
  };

  const drainImmediateScheduledWork = async (passes = 6) => {
    for (let i = 0; i < passes; i += 1) {
      await vi.advanceTimersByTimeAsync(1);
      await t.finishInProgressScheduledFunctions();
    }
  };

  return {
    t,
    sentNotificationMail,
    signInWithEmailOtp,
    bootstrapOwnerAndBoard,
    seedAttachment,
    drainImmediateScheduledWork,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Community duplicate consolidation and canonical resolution", () => {
  it("consolidates overlapping opposite voters, shared followers, opt-outs, hidden comments, attachments, redirects, audit logs, and one next notification", async () => {
    vi.useFakeTimers();
    const {
      t,
      sentNotificationMail,
      signInWithEmailOtp,
      bootstrapOwnerAndBoard,
      seedAttachment,
      drainImmediateScheduledWork,
    } = createHarness();
    const { owner, board } = await bootstrapOwnerAndBoard();
    const boardId = board.id;

    const alice = await signInWithEmailOtp("alice@example.test", "Alice");
    const bob = await signInWithEmailOtp("bob@example.test", "Bob");
    const carol = await signInWithEmailOtp("carol@example.test", "Carol");
    const dave = await signInWithEmailOtp("dave@example.test", "Dave");

    // Destination item in "planned" status (must be preserved after merge).
    const dest = await alice.asUser.mutation(api.portal.submitFeedback, {
      boardId,
      title: "Vertical tab groups",
      summary: "Keep vertical tabs grouped by workspace.",
      kind: "feature",
      category: "Tabs",
    });
    await t.run(async (ctx) => {
      await ctx.db.patch(dest.id, { status: "planned" });
    });

    // Duplicate source item in "under_review" status.
    const source = await bob.asUser.mutation(api.portal.submitFeedback, {
      boardId,
      title: "Group vertical tabs per workspace",
      summary: "Duplicate request with extra reproduction notes.",
      kind: "feature",
      category: "Tabs",
    });
    const sourceSubmissionAttachmentId = await seedAttachment({
      boardId,
      parentKind: "submission",
      feedbackItemId: source.id,
      ownerAuthUserId: bob.userId,
      filename: "source-shot.png",
    });

    // Overlapping voters with opposite choices:
    // - Alice: up on dest (auto on submit), down on source -> dest choice (up) wins!
    // - Bob: down on dest, up on source (auto on submit) -> dest choice (down) wins!
    // - Carol: up on source only -> migrates to dest (+1 up)!
    // - Dave: down on source only -> migrates to dest (+1 down)!
    await alice.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: source.id,
      direction: "down",
    });
    await bob.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: dest.id,
      direction: "down",
    });
    await carol.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: source.id,
      direction: "up",
    });
    await dave.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: source.id,
      direction: "down",
    });
    // Expected resulting votes on dest: Alice(up), Bob(down), Carol(up), Dave(down) => 2 up, 2 down, net 0.

    // Followers:
    // - Alice follows both dest and source (shared -> once)
    // - Bob follows source only (migrates -> follows dest)
    // - Carol followed dest then explicitly unfollowed dest (opt-out!), while still following source -> must stay opted out!
    // - Dave follows source with emailEnabled: false -> follows dest in UI, zero emails sent.
    await alice.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: dest.id,
      following: true,
    });
    await alice.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: source.id,
      following: true,
    });
    await bob.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: source.id,
      following: true,
    });
    await carol.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: dest.id,
      following: true,
    });
    await carol.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: dest.id,
      following: false,
    });
    await carol.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: source.id,
      following: true,
    });
    await dave.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: source.id,
      following: true,
    });
    await dave.asUser.mutation(api.notifications.updatePreferences, {
      emailEnabled: false,
    });

    // Comments on source: one public comment with screenshot + one hidden comment with screenshot.
    const sourcePublicComment = await carol.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "Keyboard shortcuts should jump between tab groups.",
    });
    const publicCommentAttachmentId = await seedAttachment({
      boardId,
      parentKind: "comment",
      feedbackItemId: source.id,
      commentId: sourcePublicComment.id,
      ownerAuthUserId: carol.userId,
      filename: "public-reply.png",
    });

    const sourceHiddenComment = await dave.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "Hidden abusive text that must never leak.",
    });
    const hiddenCommentAttachmentId = await seedAttachment({
      boardId,
      parentKind: "comment",
      feedbackItemId: source.id,
      commentId: sourceHiddenComment.id,
      ownerAuthUserId: dave.userId,
      filename: "hidden-reply.png",
    });
    await owner.asUser.mutation(api.moderation.moderateContent, {
      boardId,
      targetKind: "comment",
      targetId: sourceHiddenComment.id,
      action: "hide",
      expectedVersion: sourceHiddenComment.version,
      reason: "Abusive language hidden prior to merge",
    });

    // Flush any pre-merge notifications and clear mail log so we verify zero historical burst during merge.
    await drainImmediateScheduledWork();
    sentNotificationMail.length = 0;

    // Preview must show exact affected counts without exposing voter/follower lists.
    const preview = await owner.asUser.query(api.merges.preview, {
      boardId,
      sourceItemId: source.id,
      destinationItemId: dest.id,
    });
    expect(preview.eligible).toBe(true);
    if (!preview.eligible) throw new Error("Expected eligible preview");
    expect(preview.destination.status).toBe("planned");
    expect(preview.counts).toMatchObject({
      sourceComments: 1,
      sourceHiddenComments: 1,
      sourceAttachments: 3,
      sourceVotes: 4,
      overlappingVotes: 2,
      conflictingVotes: 2,
      resultingUpvotes: 2,
      resultingDownvotes: 2,
      resultingNetScore: 0,
      sourceFollowers: 4,
      sharedFollowers: 1,
      optedOutFollowers: 1,
      resultingFollowers: 3,
      chainedDuplicates: 0,
      resultingComments: 2,
    });

    // Commit merge with confirmed destination and versions.
    const commitResult = await owner.asUser.mutation(api.merges.commit, {
      boardId,
      sourceItemId: source.id,
      destinationItemId: dest.id,
      confirmedDestinationId: dest.id,
      expectedSourceVersion: preview.source.version,
      expectedDestinationVersion: preview.destination.version,
      expectedBoardVersion: preview.boardVersion,
      requestId: "merge-req-canonical-001",
      reason: "Duplicate of vertical tab groups",
    });
    await drainImmediateScheduledWork();
    expect(commitResult.status).toBe("completed");

    // Zero burst of historical notifications during merge.
    expect(sentNotificationMail).toHaveLength(0);

    // Canonical permalink redirect on source slug returns destination with redirectedFromSlug.
    const redirected = await t.query(api.portal.getItem, {
      boardSlug: board.slug,
      itemSlug: source.slug,
    });
    expect(redirected).not.toBeNull();
    expect(redirected?.id).toBe(dest.id);
    expect(redirected?.slug).toBe(dest.slug);
    expect(redirected?.redirectedFromSlug).toBe(source.slug);
    expect(redirected?.status).toBe("planned");
    expect(redirected?.upvotes).toBe(2);
    expect(redirected?.downvotes).toBe(2);
    expect(redirected?.netScore).toBe(0);
    expect(redirected?.commentCount).toBe(2);

    // One result in lists, search, rankings, and similar suggestions.
    const [boardRecent, boardTop, boardSearch, similar, statusView] = await Promise.all([
      t.query(api.portal.getBoard, { slug: board.slug, sort: "recent" }),
      t.query(api.portal.getBoard, { slug: board.slug, sort: "top" }),
      t.query(api.portal.getBoard, { slug: board.slug, q: "vertical" }),
      t.query(api.portal.suggestSimilar, { boardSlug: board.slug, query: "vertical tab groups" }),
      t.query(api.portal.status, {}),
    ]);
    expect(boardRecent?.items.map((i) => i.id)).toEqual([dest.id]);
    expect(boardTop?.items.map((i) => i.id)).toEqual([dest.id]);
    expect(boardSearch?.items.map((i) => i.id)).toEqual([dest.id]);
    expect(similar.map((i) => i.id)).toEqual([dest.id]);
    expect(statusView.items.map((i) => i.id)).toEqual([dest.id]);

    // Discussion retains attribution, public reply anchor, safe attachments, and hides hidden comments from guests.
    const guestComments = await t.query(api.comments.list, {
      boardSlug: board.slug,
      itemSlug: source.slug,
      targetCommentId: sourcePublicComment.id,
    });
    expect(guestComments?.feedbackItemId).toBe(dest.id);
    expect(guestComments?.targetFound).toBe(true);
    expect(guestComments?.commentCount).toBe(2);
    expect(guestComments?.comments.some((c) => c.id === sourcePublicComment.id)).toBe(true);
    expect(guestComments?.comments.some((c) => c.mergedFromSlug === source.slug)).toBe(true);
    expect(guestComments?.comments.some((c) => c.id === sourceHiddenComment.id)).toBe(false);

    // Manager still sees hidden comment with moderation state intact.
    const managerComments = await owner.asUser.query(api.comments.list, {
      boardSlug: board.slug,
      itemSlug: dest.slug,
    });
    const hiddenForManager = managerComments?.comments.find((c) => c.id === sourceHiddenComment.id);
    expect(hiddenForManager?.visibility).toBe("hidden");

    // Attachment delivery: preserved source & public comment screenshots readable; hidden comment screenshot returns 404 to guest.
    const [srcAttRes, pubAttRes, hiddenAttRes] = await Promise.all([
      t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${sourceSubmissionAttachmentId}`),
      t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${publicCommentAttachmentId}`),
      t.fetch(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/${hiddenCommentAttachmentId}`),
    ]);
    expect(srcAttRes.status).toBe(200);
    expect(pubAttRes.status).toBe(200);
    expect(hiddenAttRes.status).toBe(404);

    // Followers: Alice & Bob & Dave follow dest; Carol stays opted out.
    const [aliceSub, bobSub, carolSub, daveSub] = await Promise.all([
      alice.asUser.query(api.notifications.getItemSubscription, {
        boardSlug: board.slug,
        itemSlug: source.slug,
      }),
      bob.asUser.query(api.notifications.getItemSubscription, {
        boardSlug: board.slug,
        itemSlug: dest.slug,
      }),
      carol.asUser.query(api.notifications.getItemSubscription, {
        boardSlug: board.slug,
        itemSlug: dest.slug,
      }),
      dave.asUser.query(api.notifications.getItemSubscription, {
        boardSlug: board.slug,
        itemSlug: dest.slug,
      }),
    ]);
    expect(aliceSub.following).toBe(true);
    expect(bobSub.following).toBe(true);
    expect(carolSub.following).toBe(false);
    expect(daveSub.following).toBe(true);

    // Audit record created for feedback.merge.
    const auditLogs = await owner.asUser.query(api.access.listAuditLogs, {
      boardId,
      action: "feedback.merge",
    });
    expect(auditLogs.entries).toHaveLength(1);
    expect(auditLogs.entries[0]?.action).toBe("feedback.merge");

    // Source item identity preserved in DB for later sync; delivery history preserved.
    const preservedSource = await t.run(async (ctx) => ctx.db.get(source.id));
    expect(preservedSource?.mergedIntoFeedbackItemId).toBe(dest.id);
    expect(preservedSource?.slug).toBe(source.slug);

    // Posting ONE new reply sends ONE notification each to Alice and Bob (Dave disabled email, Carol opted out, owner is actor).
    await owner.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id, // Even writing via old source ID resolves canonically!
      body: "Thanks everyone, this is on our milestone list.",
    });
    await drainImmediateScheduledWork();

    const recipients = sentNotificationMail.map((mail) => mail.to).toSorted();
    expect(recipients).toEqual(["alice@example.test", "bob@example.test"]);
    expect(
      sentNotificationMail.every((mail) => mail.text.includes(`/p/${dest.slug}#comment-`)),
    ).toBe(true);
  });

  it("rejects self, cross-board, cyclic, hidden, incompatible, and stale merges and collapses chains", async () => {
    vi.useFakeTimers();
    const { t, signInWithEmailOtp, bootstrapOwnerAndBoard, drainImmediateScheduledWork } =
      createHarness();
    const { owner, board } = await bootstrapOwnerAndBoard();
    const otherBoard = await owner.asUser.mutation(api.access.createBoard, {
      slug: "mobile",
      name: "Xenon Mobile",
      summary: "Mobile feedback",
      categories: ["General"],
    });
    const member = await signInWithEmailOtp("member@example.test", "Member");

    const itemA = await member.asUser.mutation(api.portal.submitFeedback, {
      boardId: board.id,
      title: "Feature A",
      summary: "First duplicate feature.",
      kind: "feature",
      category: "General",
    });
    const itemB = await member.asUser.mutation(api.portal.submitFeedback, {
      boardId: board.id,
      title: "Feature B",
      summary: "Intermediate duplicate feature.",
      kind: "feature",
      category: "General",
    });
    const itemC = await member.asUser.mutation(api.portal.submitFeedback, {
      boardId: board.id,
      title: "Feature C",
      summary: "Final canonical feature.",
      kind: "feature",
      category: "General",
    });
    const bugItem = await member.asUser.mutation(api.portal.submitFeedback, {
      boardId: board.id,
      title: "Crash on startup",
      summary: "Bug report incompatible with feature merge.",
      kind: "bug",
      category: "General",
    });
    const hiddenItem = await member.asUser.mutation(api.portal.submitFeedback, {
      boardId: board.id,
      title: "Hidden post",
      summary: "Will be hidden before merge attempt.",
      kind: "feature",
      category: "General",
    });
    await owner.asUser.mutation(api.moderation.moderateContent, {
      boardId: board.id,
      targetKind: "submission",
      targetId: hiddenItem.id,
      action: "hide",
      expectedVersion: hiddenItem.version,
      reason: "Hidden by moderator",
    });
    const otherBoardItem = await member.asUser.mutation(api.portal.submitFeedback, {
      boardId: otherBoard.boardId,
      title: "Other board feature",
      summary: "Lives on a different board.",
      kind: "feature",
      category: "General",
    });

    // Unauthorized member rejected.
    const unauthErr = await captureCommunityError(() =>
      member.asUser.mutation(api.merges.commit, {
        boardId: board.id,
        sourceItemId: itemA.id,
        destinationItemId: itemB.id,
        confirmedDestinationId: itemB.id,
        expectedSourceVersion: itemA.version,
        expectedDestinationVersion: itemB.version,
        requestId: "req-unauth-001",
      }),
    );
    expect(unauthErr.code).toBe("forbidden");

    // Self merge rejected.
    const selfErr = await captureCommunityError(() =>
      owner.asUser.mutation(api.merges.commit, {
        boardId: board.id,
        sourceItemId: itemA.id,
        destinationItemId: itemA.id,
        confirmedDestinationId: itemA.id,
        expectedSourceVersion: itemA.version,
        expectedDestinationVersion: itemA.version,
        requestId: "req-self-001",
      }),
    );
    expect(selfErr.code).toBe("merge_self");

    // Cross-board merge rejected.
    const crossErr = await captureCommunityError(() =>
      owner.asUser.mutation(api.merges.commit, {
        boardId: board.id,
        sourceItemId: itemA.id,
        destinationItemId: otherBoardItem.id,
        confirmedDestinationId: otherBoardItem.id,
        expectedSourceVersion: itemA.version,
        expectedDestinationVersion: otherBoardItem.version,
        requestId: "req-cross-001",
      }),
    );
    expect(crossErr.code).toBe("merge_cross_board");

    // Hidden merge rejected.
    const hiddenErr = await captureCommunityError(() =>
      owner.asUser.mutation(api.merges.commit, {
        boardId: board.id,
        sourceItemId: hiddenItem.id,
        destinationItemId: itemB.id,
        confirmedDestinationId: itemB.id,
        expectedSourceVersion: hiddenItem.version + 1,
        expectedDestinationVersion: itemB.version,
        requestId: "req-hidden-001",
      }),
    );
    expect(hiddenErr.code).toBe("merge_hidden");

    // Incompatible kind (bug -> feature) rejected.
    const incompatErr = await captureCommunityError(() =>
      owner.asUser.mutation(api.merges.commit, {
        boardId: board.id,
        sourceItemId: bugItem.id,
        destinationItemId: itemB.id,
        confirmedDestinationId: itemB.id,
        expectedSourceVersion: bugItem.version,
        expectedDestinationVersion: itemB.version,
        requestId: "req-incompat-001",
      }),
    );
    expect(incompatErr.code).toBe("merge_incompatible");

    // Stale version rejected.
    const staleErr = await captureCommunityError(() =>
      owner.asUser.mutation(api.merges.commit, {
        boardId: board.id,
        sourceItemId: itemA.id,
        destinationItemId: itemB.id,
        confirmedDestinationId: itemB.id,
        expectedSourceVersion: 99,
        expectedDestinationVersion: itemB.version,
        requestId: "req-stale-001",
      }),
    );
    expect(staleErr.code).toBe("version_conflict");

    // Chain collapse: merge A -> B, then merge B -> C.
    await owner.asUser.mutation(api.merges.commit, {
      boardId: board.id,
      sourceItemId: itemA.id,
      destinationItemId: itemB.id,
      confirmedDestinationId: itemB.id,
      expectedSourceVersion: itemA.version,
      expectedDestinationVersion: itemB.version,
      requestId: "req-chain-ab",
    });
    await drainImmediateScheduledWork();

    // Cyclic attempt: B -> A must be rejected with merge_cycle.
    const cycleErr = await captureCommunityError(() =>
      owner.asUser.mutation(api.merges.commit, {
        boardId: board.id,
        sourceItemId: itemB.id,
        destinationItemId: itemA.id,
        confirmedDestinationId: itemA.id,
        expectedSourceVersion: itemB.version + 1,
        expectedDestinationVersion: itemA.version + 1,
        requestId: "req-cycle-ba",
      }),
    );
    expect(cycleErr.code).toBe("merge_cycle");

    // Now merge B -> C (collapses chain A -> B -> C to A -> C and B -> C).
    const previewBC = await owner.asUser.query(api.merges.preview, {
      boardId: board.id,
      sourceItemId: itemB.id,
      destinationItemId: itemC.id,
    });
    expect(previewBC.eligible).toBe(true);
    if (!previewBC.eligible) throw new Error("Expected eligible B -> C preview");
    expect(previewBC.counts.chainedDuplicates).toBe(1);

    const mergeBC = await owner.asUser.mutation(api.merges.commit, {
      boardId: board.id,
      sourceItemId: itemB.id,
      destinationItemId: itemC.id,
      confirmedDestinationId: itemC.id,
      expectedSourceVersion: previewBC.source.version,
      expectedDestinationVersion: previewBC.destination.version,
      requestId: "req-chain-bc",
    });
    await drainImmediateScheduledWork();
    expect(mergeBC.chainsCollapsed).toBe(1);

    // Stored chain collapsed directly to C, and permalink A resolves to C in one hop.
    const storedA = await t.run(async (ctx) => ctx.db.get(itemA.id));
    expect(storedA?.mergedIntoFeedbackItemId).toBe(itemC.id);

    const resolvedFromA = await t.query(api.portal.getItem, {
      boardSlug: board.slug,
      itemSlug: itemA.slug,
    });
    expect(resolvedFromA?.id).toBe(itemC.id);
    expect(resolvedFromA?.redirectedFromSlug).toBe(itemA.slug);

    const boardList = await t.query(api.portal.getBoard, { slug: board.slug });
    expect(boardList?.items.map((item) => item.id).toSorted()).toEqual(
      [bugItem.id, itemC.id].toSorted(),
    );
  });

  it("handles bounded multi-batch merges with concurrent replies, votes, unfollows, moderation, interruption, and idempotent retry", async () => {
    vi.useFakeTimers();
    const {
      t,
      sentNotificationMail,
      signInWithEmailOtp,
      bootstrapOwnerAndBoard,
      drainImmediateScheduledWork,
    } = createHarness();
    const { owner, board } = await bootstrapOwnerAndBoard();
    const boardId = board.id;

    const u1 = await signInWithEmailOtp("u1@example.test", "User One");
    const u2 = await signInWithEmailOtp("u2@example.test", "User Two");
    const u3 = await signInWithEmailOtp("u3@example.test", "User Three");
    const u4 = await signInWithEmailOtp("u4@example.test", "User Four");

    const dest = await u1.asUser.mutation(api.portal.submitFeedback, {
      boardId,
      title: "Canonical multi-batch target",
      summary: "Primary request.",
      kind: "feature",
      category: "Sync",
    });
    const source = await u2.asUser.mutation(api.portal.submitFeedback, {
      boardId,
      title: "Large duplicate thread",
      summary: "Duplicate thread with multiple comments, votes, and followers.",
      kind: "feature",
      category: "Sync",
    });

    // Add 4 comments on source (c1 carries a requestId to prove idempotent retry across mid-merge and post-merge;
    // c3 will be moderated mid-merge).
    const c1 = await u2.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "First source comment",
      requestId: "cmt-source-retry-001",
    });
    const c2 = await u3.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "Second source comment",
    });
    const c3 = await u4.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "Third source comment to hide mid-merge",
    });
    const c4 = await u2.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "Fourth source comment",
    });

    // Votes on source: u1 (overlapping up alongside auto up on dest!), u2 (up, auto), u3 (up), u4 (up).
    await u1.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: source.id,
      direction: "up",
    });
    await u3.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: source.id,
      direction: "up",
    });
    await u4.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: source.id,
      direction: "up",
    });

    // Followers: u1 on dest; u2, u3, u4 on source.
    await u1.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: dest.id,
      following: true,
    });
    for (const user of [u2, u3, u4]) {
      await user.asUser.mutation(api.notifications.setFollowing, {
        boardId,
        feedbackItemId: source.id,
        following: true,
      });
    }

    await drainImmediateScheduledWork();
    sentNotificationMail.length = 0;

    // Start bounded merge with batchSize: 2 — pauses in_progress while scheduled batches are held by fake timers.
    const batch1 = await owner.asUser.mutation(api.merges.commit, {
      boardId,
      sourceItemId: source.id,
      destinationItemId: dest.id,
      confirmedDestinationId: dest.id,
      expectedSourceVersion: source.version,
      expectedDestinationVersion: dest.version,
      requestId: "req-multibatch-001",
      batchSize: 2,
    });
    expect(batch1.status).toBe("in_progress");
    expect(batch1.batchesProcessed).toBe(1);

    // Consistent canonical view DURING the move (before remaining batches run):
    const midComments = await t.query(api.comments.list, {
      boardSlug: board.slug,
      itemSlug: dest.slug,
    });
    expect(midComments?.commentCount).toBe(5); // 4 source replies + 1 preserved source post
    expect(midComments?.comments.map((c) => c.id)).toEqual(
      expect.arrayContaining([c1.id, c2.id, c3.id, c4.id]),
    );

    // Concurrent changes DURING the move:
    // 1. Retrying c1 with its original requestId before receipt migration must deduplicate, not create a duplicate.
    const midRetryC1 = await u2.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "First source comment",
      requestId: "cmt-source-retry-001",
    });
    expect(midRetryC1.id).toBe(c1.id);

    // 2. Concurrent reply posted via OLD source ID -> lands on canonical dest; fanout waits until follower union completes!
    const concurrentReply = await u1.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "Concurrent reply while merge is in progress",
    });
    expect(concurrentReply.feedbackItemId).toBe(dest.id);

    // 3. Concurrent unvote by overlapping voter u1 (valid votes on BOTH dest and source!) -> must NOT resurrect source vote!
    await u1.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: dest.id,
      direction: null,
    });

    // 4. Concurrent unvote by u3 (whose vote is still on source!) -> must NOT be resurrected by votes batch!
    await u3.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: source.id,
      direction: null,
    });

    // 3. Concurrent vote switch by u4 (whose vote is still on source!) -> switches from up to down without double counting!
    await u4.asUser.mutation(api.portal.setVote, {
      boardId,
      itemId: dest.id,
      direction: "down",
    });

    // 4. Concurrent unfollow by u3 (whose subscription is still on source!) -> must NOT receive notification or stay subscribed!
    await u3.asUser.mutation(api.notifications.setFollowing, {
      boardId,
      feedbackItemId: source.id,
      following: false,
    });

    // 5. Concurrent moderation hiding c3 while still unmoved -> must stay hidden and not double-count!
    await owner.asUser.mutation(api.moderation.moderateContent, {
      boardId,
      targetKind: "comment",
      targetId: c3.id,
      action: "hide",
      expectedVersion: c3.version,
      reason: "Hidden concurrently during merge",
    });

    // Immediately hidden from guests even mid-merge!
    const midGuestCommentsAfterHide = await t.query(api.comments.list, {
      boardSlug: board.slug,
      itemSlug: dest.slug,
    });
    expect(midGuestCommentsAfterHide?.comments.some((c) => c.id === c3.id)).toBe(false);

    // Simulate interruption & client retry with the SAME requestId -> resumes the same operation cleanly!
    const resumed = await owner.asUser.mutation(api.merges.commit, {
      boardId,
      sourceItemId: source.id,
      destinationItemId: dest.id,
      confirmedDestinationId: dest.id,
      expectedSourceVersion: source.version,
      expectedDestinationVersion: dest.version,
      requestId: "req-multibatch-001",
      batchSize: 2,
    });
    expect(resumed.operationId).toBe(batch1.operationId);
    expect(resumed.batchesProcessed).toBeGreaterThan(batch1.batchesProcessed);

    // Drain remaining scheduled batches and pending notification fanout.
    await drainImmediateScheduledWork();

    const finalOp = await owner.asUser.query(api.merges.getOperation, {
      boardId,
      operationId: batch1.operationId,
    });
    expect(finalOp?.status).toBe("completed");
    expect(finalOp?.batchesProcessed).toBeGreaterThan(2);

    // Verify final exact counts on canonical destination:
    // Votes: u1 (overlapping voter who unvoted -> none), u2 (up migrated from source), u3 (unvoted -> none), u4 (switched to down) => 1 up, 1 down, net 0.
    const finalDest = await u1.asUser.query(api.portal.getItem, {
      boardSlug: board.slug,
      itemSlug: dest.slug,
    });
    expect(finalDest?.viewerVote).toBeNull();
    expect(finalDest?.upvotes).toBe(1);
    expect(finalDest?.downvotes).toBe(1);
    expect(finalDest?.netScore).toBe(0);
    // Comments: preserved source post (1) + c1 + c2 + c4 (c3 hidden!) + concurrentReply = 5 public comments.
    expect(finalDest?.commentCount).toBe(5);

    // Post-merge retry of c1 with original requestId succeeds cleanly after receipt migration,
    // while reusing that requestId with a different body rejects with conflict.
    const postRetryC1 = await u2.asUser.mutation(api.comments.create, {
      boardId,
      feedbackItemId: source.id,
      body: "First source comment",
      requestId: "cmt-source-retry-001",
    });
    expect(postRetryC1.id).toBe(c1.id);
    const conflictRetryC1 = await captureCommunityError(() =>
      u2.asUser.mutation(api.comments.create, {
        boardId,
        feedbackItemId: source.id,
        body: "Modified payload on reused requestId",
        requestId: "cmt-source-retry-001",
      }),
    );
    expect(conflictRetryC1.code).toBe("conflict");

    const finalGuestComments = await t.query(api.comments.list, {
      boardSlug: board.slug,
      itemSlug: dest.slug,
    });
    expect(finalGuestComments?.comments.some((c) => c.id === c3.id)).toBe(false);
    expect(finalGuestComments?.comments.some((c) => c.id === concurrentReply.id)).toBe(true);
    expect(finalGuestComments?.comments).toHaveLength(5);

    // Verify u3's concurrent unfollow stuck and u2 + u4 received ONE notification each for u1's concurrent reply!
    const u3Sub = await u3.asUser.query(api.notifications.getItemSubscription, {
      boardSlug: board.slug,
      itemSlug: dest.slug,
    });
    expect(u3Sub.following).toBe(false);
    expect(sentNotificationMail.map((m) => m.to).toSorted()).toEqual([
      "u2@example.test",
      "u4@example.test",
    ]);
  });
});
