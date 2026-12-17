import { register as registerBetterAuth } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { communityAuthBasePath } from "./auth.config";
import { sanitizeUploadedImageBytes } from "./imageSanitizer";
import { convexId } from "./participantsHelpers";
import { COMMUNITY_ATTACHMENTS_BASE_PATH, COMMUNITY_ATTACHMENT_LIMITS } from "./policy";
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

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngTextChunk(keyword: string, text: string): Buffer {
  const data = Buffer.from(`${keyword}\0${text}`, "latin1");
  const type = Buffer.from("tEXt", "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([type, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, type, data, crcBuf]);
}

// Inserts a standard PNG tEXt metadata chunk immediately before IEND.
function injectPngTextMetadata(png: Buffer, keyword: string, value: string): Buffer {
  const iendStart = png.length - 12;
  const textChunk = makePngTextChunk(keyword, value);
  return Buffer.concat([png.subarray(0, iendStart), textChunk, png.subarray(iendStart)]);
}

// Inserts a standard JPEG COM metadata segment immediately after SOI (0xFF 0xD8).
function injectJpegCommentMetadata(jpeg: Buffer, comment: string): Buffer {
  const payload = Buffer.from(comment, "utf8");
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = 0xfe;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), header, payload, jpeg.subarray(2)]);
}

async function createTinyPng(width = 8, height = 6, withMetadata = false): Promise<Buffer> {
  const base = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 64, g: 128, b: 224, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  return withMetadata ? injectPngTextMetadata(base, "Comment", "SECRET-EXIF-GPS-37.7749") : base;
}

async function createTinyJpeg(width = 10, height = 8, withMetadata = false): Promise<Buffer> {
  const base = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 220, g: 100, b: 40 },
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  return withMetadata ? injectJpegCommentMetadata(base, "PRIVATE-CAMERA-SERIAL-998877") : base;
}

async function createTinyWebp(width = 12, height = 10): Promise<Buffer> {
  return await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 24, g: 180, b: 120, alpha: 1 },
    },
  })
    .webp({ quality: 85 })
    .toBuffer();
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

  async function storeRawBytes(bytes: Uint8Array, contentType: string): Promise<Id<"_storage">> {
    return await t.run(async (ctx) => {
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      return await ctx.storage.store(new Blob([buf], { type: contentType }));
    });
  }

  async function stageValidScreenshot(
    member: Awaited<ReturnType<typeof registerVerifiedMember>>,
    options: {
      boardId: string;
      targetKind: "submission" | "comment";
      filename: string;
      contentType: "image/png" | "image/jpeg" | "image/webp";
      bytes: Buffer;
      altText?: string;
    },
  ) {
    const began = await member.client.mutation(api.attachments.beginUpload, {
      boardId: options.boardId,
      targetKind: options.targetKind,
      filename: options.filename,
      contentType: options.contentType,
      sizeBytes: options.bytes.length,
      ...(options.altText !== undefined ? { altText: options.altText } : {}),
    });
    const rawStorageId = await storeRawBytes(options.bytes, options.contentType);
    const finalized = await member.client.action(api.attachmentActions.finalizeUpload, {
      stagedUploadId: began.stagedUploadId,
      rawStorageId,
      claimedContentType: options.contentType,
      ...(options.altText !== undefined ? { altText: options.altText } : {}),
    });
    return { began, rawStorageId, finalized };
  }

  return { t, registerVerifiedMember, storeRawBytes, stageValidScreenshot };
}

describe("community screenshot attachments", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of Object.keys(testEnv)) {
      delete process.env[key];
    }
  });

  it("sanitizes PNG, JPEG, and WebP by re-encoding without metadata, rejects mismatched/active/oversize/corrupt files, and serves only sanitized bytes through visibility-checked HTTP", async () => {
    const pngWithMeta = await createTinyPng(16, 12, true);
    expect(pngWithMeta.toString("latin1")).toContain("SECRET-EXIF-GPS-37.7749");
    const sanitizedPng = await sanitizeUploadedImageBytes(pngWithMeta, "image/png");
    expect(sanitizedPng.contentType).toBe("image/png");
    expect(sanitizedPng.width).toBe(16);
    expect(sanitizedPng.height).toBe(12);
    expect(Buffer.from(sanitizedPng.bytes).toString("latin1")).not.toContain("SECRET-EXIF-GPS");
    expect(Buffer.from(sanitizedPng.bytes).toString("latin1")).not.toContain("tEXt");

    const jpegWithMeta = await createTinyJpeg(20, 14, true);
    expect(jpegWithMeta.toString("latin1")).toContain("PRIVATE-CAMERA-SERIAL-998877");
    const sanitizedJpeg = await sanitizeUploadedImageBytes(jpegWithMeta, "image/jpeg");
    expect(sanitizedJpeg.contentType).toBe("image/jpeg");
    expect(sanitizedJpeg.width).toBe(20);
    expect(sanitizedJpeg.height).toBe(14);
    expect(Buffer.from(sanitizedJpeg.bytes).toString("latin1")).not.toContain(
      "PRIVATE-CAMERA-SERIAL",
    );

    const webp = await createTinyWebp(14, 10);
    const sanitizedWebp = await sanitizeUploadedImageBytes(webp, "image/webp");
    expect(sanitizedWebp.contentType).toBe("image/webp");
    expect(sanitizedWebp.width).toBe(14);
    expect(sanitizedWebp.height).toBe(10);

    // Mismatched format (JPEG bytes claiming PNG).
    const mismatchErr = await captureCommunityError(() =>
      sanitizeUploadedImageBytes(jpegWithMeta, "image/png"),
    );
    expect(mismatchErr.code).toBe("unsupported_image_format");

    // Active content (SVG pretending to be PNG, and PNG+script polyglot appended after IEND).
    const svgErr = await captureCommunityError(() =>
      sanitizeUploadedImageBytes(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
        "image/png",
      ),
    );
    expect(svgErr.code).toBe("active_content_rejected");

    const polyglotPng = Buffer.concat([pngWithMeta, Buffer.from("<script>alert(1)</script>")]);
    const polyglotErr = await captureCommunityError(() =>
      sanitizeUploadedImageBytes(polyglotPng, "image/png"),
    );
    expect(polyglotErr.code).toBe("active_content_rejected");

    // Corrupt truncated PNG fails actual decode.
    const corruptPng = pngWithMeta.subarray(0, 24);
    const corruptErr = await captureCommunityError(() =>
      sanitizeUploadedImageBytes(corruptPng, "image/png"),
    );
    expect(corruptErr.code).toBe("invalid_image");

    // Oversize bytes (> 5 MiB) and oversize dimensions (4097x1 tiny compressed PNG).
    const oversizeBytesErr = await captureCommunityError(() =>
      sanitizeUploadedImageBytes(
        new Uint8Array(COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes + 1),
        "image/png",
      ),
    );
    expect(oversizeBytesErr.code).toBe("file_too_large");

    const oversizeDimsPng = await createTinyPng(COMMUNITY_ATTACHMENT_LIMITS.maxDimensionPx + 1, 1);
    expect(oversizeDimsPng.length).toBeLessThan(10_000);
    const oversizeDimsErr = await captureCommunityError(() =>
      sanitizeUploadedImageBytes(oversizeDimsPng, "image/png"),
    );
    expect(oversizeDimsErr.code).toBe("file_too_large");
  });

  it("enforces owner-bound private staging, single-use binding, idempotent retries, per-parent count, account quotas, and immediate raw-upload cleanup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T12:00:00.000Z"));

    const { t, registerVerifiedMember, storeRawBytes, stageValidScreenshot } = createHarness();
    const owner = await registerVerifiedMember("owner@example.test", "Portal Owner");
    const alice = await registerVerifiedMember("alice@example.test", "Alice Reporter");
    const bob = await registerVerifiedMember("bob@example.test", "Bob Intruder");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    const xenon = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Browser feedback",
      categories: ["UI"],
    });

    const pngBytes = await createTinyPng(12, 10, true);
    const stagedA = await stageValidScreenshot(alice, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "sidebar-bug.png",
      contentType: "image/png",
      bytes: pngBytes,
      altText: "Collapsed sidebar clipping on narrow pane",
    });

    // Raw upload blob was immediately deleted after sanitization.
    const rawStillExists = await t.run(
      async (ctx) => (await ctx.storage.get(stagedA.rawStorageId)) !== null,
    );
    expect(rawStillExists).toBe(false);

    // Private staging preview works ONLY for the owner, never guests or another user.
    const guestStagedRes = await t.fetch(stagedA.finalized.previewUrl);
    expect(guestStagedRes.status).toBe(401);

    const bobStagedRes = await t.fetch(stagedA.finalized.previewUrl, {
      headers: { cookie: bob.cookie, origin: siteUrl },
    });
    expect(bobStagedRes.status).toBe(404);

    const aliceStagedRes = await t.fetch(stagedA.finalized.previewUrl, {
      headers: { cookie: alice.cookie, origin: siteUrl },
    });
    expect(aliceStagedRes.status).toBe(200);
    expect(aliceStagedRes.headers.get("content-type")).toBe("image/png");
    expect(aliceStagedRes.headers.get("cache-control")).toBe("no-store");
    expect(aliceStagedRes.headers.get("x-content-type-options")).toBe("nosniff");
    const previewBytes = Buffer.from(await aliceStagedRes.arrayBuffer());
    expect(previewBytes.toString("latin1")).not.toContain("SECRET-EXIF-GPS");

    // Another user cannot attach Alice's staged upload ID, update its alt text, or discard it.
    const stealAttachErr = await captureCommunityError(() =>
      bob.client.mutation(api.portal.submitFeedback, {
        boardId: xenon.boardId,
        title: "Stolen screenshot attempt",
        summary: "Trying to bind another user's staged ID.",
        kind: "bug",
        category: "UI",
        attachments: [{ stagedUploadId: stagedA.finalized.id }],
      }),
    );
    expect(stealAttachErr.code).toBe("forbidden");

    const stealDiscardErr = await captureCommunityError(() =>
      bob.client.mutation(api.attachments.discardStagedUpload, {
        stagedUploadId: stagedA.finalized.id,
      }),
    );
    expect(stealDiscardErr.code).toBe("forbidden");

    // Bad format during finalize deletes raw upload immediately so unsanitized bytes never linger.
    const badBegin = await alice.client.mutation(api.attachments.beginUpload, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "fake.png",
      contentType: "image/png",
      sizeBytes: 64,
    });
    const badRawId = await storeRawBytes(Buffer.from("<svg onload=alert(1)/>"), "image/png");
    const badFinalizeErr = await captureCommunityError(() =>
      alice.client.action(api.attachmentActions.finalizeUpload, {
        stagedUploadId: badBegin.stagedUploadId,
        rawStorageId: badRawId,
        claimedContentType: "image/png",
      }),
    );
    expect(badFinalizeErr.code).toBe("active_content_rejected");
    const badRawExists = await t.run(async (ctx) => (await ctx.storage.get(badRawId)) !== null);
    expect(badRawExists).toBe(false);

    // Oversize raw upload that bypassed declared size is rejected AND its cleanup commits (not rolled back).
    const oversizeBegin = await alice.client.mutation(api.attachments.beginUpload, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "oversize.png",
      contentType: "image/png",
      sizeBytes: 128,
    });
    const oversizeRawId = await t.run(async (ctx) => {
      const oversizeBytes = new Uint8Array(COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes + 16);
      return await ctx.storage.store(new Blob([oversizeBytes], { type: "image/png" }));
    });
    const oversizeFinalizeErr = await captureCommunityError(() =>
      alice.client.action(api.attachmentActions.finalizeUpload, {
        stagedUploadId: oversizeBegin.stagedUploadId,
        rawStorageId: oversizeRawId,
        claimedContentType: "image/png",
      }),
    );
    expect(oversizeFinalizeErr.code).toBe("file_too_large");
    expect(await t.run(async (ctx) => (await ctx.storage.get(oversizeRawId)) !== null)).toBe(false);
    const oversizeStagedStatus = await t.run(async (ctx) => {
      const row = await ctx.db.get(
        ctx.db.normalizeId("stagedUploads", oversizeBegin.stagedUploadId)!,
      );
      return row?.status ?? null;
    });
    expect(oversizeStagedStatus).toBe("discarded");

    // Alice binds two screenshots to her submission with a stable requestId.
    const stagedA2 = await stageValidScreenshot(alice, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "second-shot.png",
      contentType: "image/png",
      bytes: pngBytes,
      altText: "Second submission screenshot",
    });
    const createdItem = await alice.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Sidebar overlaps narrow pane",
      summary: "Attached sanitized screenshot of the clipped edge.",
      kind: "bug",
      category: "UI",
      requestId: "req-attach-submit-001",
      attachments: [
        {
          stagedUploadId: stagedA.finalized.id,
          altText: "Sidebar edge clipped at 390px viewport",
        },
        {
          stagedUploadId: stagedA2.finalized.id,
          altText: "Second submission screenshot",
        },
      ],
    });
    expect(createdItem.attachments).toHaveLength(2);
    const attached = createdItem.attachments![0]!;
    expect(attached.altText).toBe("Sidebar edge clipped at 390px viewport");
    expect(attached.url).toBe(
      `${COMMUNITY_ATTACHMENTS_BASE_PATH}/${encodeURIComponent(attached.id)}`,
    );
    expect(attached.url).not.toContain("convex.cloud/api/storage");

    // Even when 18 comment attachments exist at position 0 on the same item, portal.getItem still
    // returns ALL submission attachments (filtered by parentKind in the index before applying limits).
    await t.run(async (ctx) => {
      const itemId = ctx.db.normalizeId("feedbackItems", createdItem.id)!;
      const boardId = ctx.db.normalizeId("boards", xenon.boardId)!;
      const subRow = await ctx.db.get(ctx.db.normalizeId("feedbackAttachments", attached.id)!);
      const commentId = await ctx.db.insert("feedbackComments", {
        boardId,
        feedbackItemId: itemId,
        authorAuthUserId: alice.userId,
        authorName: "Alice Member",
        body: "Many screenshots in discussion",
        visibility: "public",
        version: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      for (let i = 0; i < 18; i += 1) {
        await ctx.db.insert("feedbackAttachments", {
          boardId,
          parentKind: "comment",
          feedbackItemId: itemId,
          commentId,
          ownerAuthUserId: alice.userId,
          stagedUploadId: subRow!.stagedUploadId,
          storageId: subRow!.storageId,
          contentType: "image/png",
          width: 12,
          height: 8,
          sizeBytes: subRow!.sizeBytes,
          sha256: subRow!.sha256,
          filename: `comment-shot-${i}.png`,
          altText: `Comment shot ${i}`,
          position: 0,
          createdAt: Date.now() + i,
        });
      }
    });
    const loadedItemWithManyCommentShots = await t.query(api.portal.getItem, {
      boardSlug: "xenon",
      itemSlug: createdItem.slug,
    });
    expect(loadedItemWithManyCommentShots?.attachments).toHaveLength(2);
    expect(loadedItemWithManyCommentShots?.attachments?.map((entry) => entry.altText)).toEqual([
      "Sidebar edge clipped at 390px viewport",
      "Second submission screenshot",
    ]);

    // Idempotent retry with same requestId returns the same item and attachment without double-binding.
    const retriedItem = await alice.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Sidebar overlaps narrow pane",
      summary: "Attached sanitized screenshot of the clipped edge.",
      kind: "bug",
      category: "UI",
      requestId: "req-attach-submit-001",
      attachments: [
        {
          stagedUploadId: stagedA.finalized.id,
          altText: "Sidebar edge clipped at 390px viewport",
        },
        {
          stagedUploadId: stagedA2.finalized.id,
          altText: "Second submission screenshot",
        },
      ],
    });
    expect(retriedItem.id).toBe(createdItem.id);
    expect(retriedItem.attachments?.[0]?.id).toBe(attached.id);

    // Repeat commit with a NEW requestId trying to reuse the already-bound stagedUploadId fails.
    const repeatCommitErr = await captureCommunityError(() =>
      alice.client.mutation(api.portal.submitFeedback, {
        boardId: xenon.boardId,
        title: "Second post reusing staging",
        summary: "Should fail because staged upload was already bound once.",
        kind: "bug",
        category: "UI",
        requestId: "req-attach-submit-002",
        attachments: [{ stagedUploadId: stagedA.finalized.id }],
      }),
    );
    expect(repeatCommitErr.code).toBe("conflict");

    // Guest reads the sanitized screenshot through the visibility-checked HTTP endpoint.
    const guestItem = await t.query(api.portal.getItem, {
      boardSlug: "xenon",
      itemSlug: createdItem.slug,
    });
    expect(guestItem?.attachments).toHaveLength(2);
    const guestImgRes = await t.fetch(attached.url);
    expect(guestImgRes.status).toBe(200);
    expect(guestImgRes.headers.get("content-type")).toBe("image/png");
    expect(guestImgRes.headers.get("cache-control")).toBe("no-store");
    expect(guestImgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(guestImgRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    const deliveredBytes = Buffer.from(await guestImgRes.arrayBuffer());
    expect(deliveredBytes.toString("latin1")).not.toContain("SECRET-EXIF-GPS");

    // Per-parent count limit (> 4) is enforced on submitFeedback and comments.create.
    const fiveFakeIds = ["a", "b", "c", "d", "e"].map((id) => ({ stagedUploadId: id }));
    const tooManyErr = await captureCommunityError(() =>
      alice.client.mutation(api.comments.create, {
        boardId: xenon.boardId,
        feedbackItemId: createdItem.id,
        body: "Five screenshots should fail.",
        attachments: fiveFakeIds,
      }),
    );
    expect(tooManyErr.code).toBe("attachment_limit_reached");

    // Account storage quota is enforced without allocating 100 MiB in RAM.
    const dummyStorageId = await storeRawBytes(pngBytes, "image/png");
    await t.run(async (ctx) => {
      const stagedDoc = await ctx.db.query("stagedUploads").first();
      const boardId = ctx.db.normalizeId("boards", xenon.boardId)!;
      const itemId = ctx.db.normalizeId("feedbackItems", createdItem.id)!;
      await ctx.db.insert("feedbackAttachments", {
        boardId,
        parentKind: "submission",
        feedbackItemId: itemId,
        ownerAuthUserId: bob.userId,
        stagedUploadId: convexId(stagedDoc!),
        storageId: dummyStorageId,
        contentType: "image/png",
        width: 10,
        height: 10,
        sizeBytes: COMMUNITY_ATTACHMENT_LIMITS.maxAccountStorageBytes - 10,
        sha256: "synthetic-quota-sha",
        filename: "quota-fill.png",
        altText: "",
        position: 99,
        createdAt: Date.now(),
      });
    });
    const quotaErr = await captureCommunityError(() =>
      bob.client.mutation(api.attachments.beginUpload, {
        boardId: xenon.boardId,
        targetKind: "comment",
        filename: "over-quota.png",
        contentType: "image/png",
        sizeBytes: 100,
      }),
    );
    expect(quotaErr.code).toBe("attachment_quota_exceeded");
  });

  it("withdraws access when a parent is hidden, archived, withdrawn, or removed, and reclaims expired staging and unreferenced files without deleting shared live references", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 17, 14, 0, 0);
    vi.setSystemTime(startMs);

    const { t, registerVerifiedMember, stageValidScreenshot } = createHarness();
    const owner = await registerVerifiedMember("owner2@example.test", "Portal Owner");
    const alice = await registerVerifiedMember("alice2@example.test", "Alice Member");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    const xenon = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Browser feedback",
      categories: ["UI"],
    });

    const jpegBytes = await createTinyJpeg(10, 8, true);
    const webpBytes = await createTinyWebp(12, 10);

    // Attach one screenshot to a submission and one to a comment.
    const stagedSub = await stageValidScreenshot(alice, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "post.jpg",
      contentType: "image/jpeg",
      bytes: jpegBytes,
      altText: "Post screenshot",
    });
    const item = await alice.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Visual glitch in dark theme",
      summary: "Screenshot attached.",
      kind: "bug",
      category: "UI",
      attachments: [{ stagedUploadId: stagedSub.finalized.id }],
    });
    const subUrl = item.attachments![0]!.url;

    const stagedComment = await stageValidScreenshot(alice, {
      boardId: xenon.boardId,
      targetKind: "comment",
      filename: "reply.webp",
      contentType: "image/webp",
      bytes: webpBytes,
      altText: "Reply screenshot",
    });
    const comment = await alice.client.mutation(api.comments.create, {
      boardId: xenon.boardId,
      feedbackItemId: item.id,
      body: "Here is another angle.",
      attachments: [{ stagedUploadId: stagedComment.finalized.id }],
    });
    const commentUrl = comment.attachments![0]!.url;

    // Both URLs serve 200 to guests while public.
    expect((await t.fetch(subUrl)).status).toBe(200);
    expect((await t.fetch(commentUrl)).status).toBe(200);

    // 1. Hide board (unpublished) -> guest immediately gets 404 on both submission and comment URLs.
    const unpublished = await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: xenon.boardId,
      published: false,
      expectedVersion: xenon.version,
    });
    expect((await t.fetch(subUrl)).status).toBe(404);
    expect((await t.fetch(commentUrl)).status).toBe(404);

    // Re-publish -> access returns.
    const republished = await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: xenon.boardId,
      published: true,
      expectedVersion: unpublished.version,
    });
    expect((await t.fetch(subUrl)).status).toBe(200);
    expect((await t.fetch(commentUrl)).status).toBe(200);

    // 2. Archive board -> guest immediately gets 404.
    const archived = await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: xenon.boardId,
      archived: true,
      expectedVersion: republished.version,
    });
    expect((await t.fetch(subUrl)).status).toBe(404);
    expect((await t.fetch(commentUrl)).status).toBe(404);

    await owner.client.mutation(api.access.updateBoardPolicy, {
      boardId: xenon.boardId,
      archived: false,
      expectedVersion: archived.version,
    });
    expect((await t.fetch(subUrl)).status).toBe(200);

    // 3. Hide parent item -> both item and comment attachments return 404 to guests.
    await t.run(async (ctx) => {
      await ctx.db.patch(ctx.db.normalizeId("feedbackItems", item.id)!, { visibility: "hidden" });
    });
    expect((await t.fetch(subUrl)).status).toBe(404);
    expect((await t.fetch(commentUrl)).status).toBe(404);
    await t.run(async (ctx) => {
      await ctx.db.patch(ctx.db.normalizeId("feedbackItems", item.id)!, { visibility: "public" });
    });

    // 4. Hide comment -> comment attachment returns 404 while submission attachment stays 200.
    await t.run(async (ctx) => {
      await ctx.db.patch(ctx.db.normalizeId("feedbackComments", comment.id)!, {
        visibility: "hidden",
      });
    });
    expect((await t.fetch(subUrl)).status).toBe(200);
    expect((await t.fetch(commentUrl)).status).toBe(404);
    await t.run(async (ctx) => {
      await ctx.db.patch(ctx.db.normalizeId("feedbackComments", comment.id)!, {
        visibility: "public",
      });
    });

    // 5. Withdraw comment -> comment attachment is immediately deleted, stale URL returns 404, storage reclaimed.
    const commentStorageId = await t.run(async (ctx) => {
      const row = await ctx.db.get(
        ctx.db.normalizeId("feedbackAttachments", comment.attachments![0]!.id)!,
      );
      return row?.storageId ?? null;
    });
    expect(commentStorageId).not.toBeNull();
    await alice.client.mutation(api.comments.withdraw, {
      commentId: comment.id,
      expectedVersion: comment.version,
    });
    expect((await t.fetch(commentUrl)).status).toBe(404);
    expect(await t.run(async (ctx) => (await ctx.storage.get(commentStorageId!)) !== null)).toBe(
      false,
    );

    // 6. Shared live reference safety: create a second live feedbackItem sharing the exact same storageId as item.
    const sharedStorageId = await t.run(async (ctx) => {
      const row = await ctx.db.get(
        ctx.db.normalizeId("feedbackAttachments", item.attachments![0]!.id)!,
      );
      return row?.storageId ?? null;
    });
    expect(sharedStorageId).not.toBeNull();

    const survivorItem = await alice.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Live item sharing storage reference",
      summary: "Must retain its live blob when another item referencing it is removed.",
      kind: "feature",
      category: "UI",
    });
    const survivorAttachmentId = await t.run(async (ctx) => {
      const stagedDoc = await ctx.db.query("stagedUploads").first();
      const boardId = ctx.db.normalizeId("boards", xenon.boardId)!;
      const survivorId = ctx.db.normalizeId("feedbackItems", survivorItem.id)!;
      return await ctx.db.insert("feedbackAttachments", {
        boardId,
        parentKind: "submission",
        feedbackItemId: survivorId,
        ownerAuthUserId: alice.userId,
        stagedUploadId: convexId(stagedDoc!),
        storageId: sharedStorageId!,
        contentType: "image/jpeg",
        width: 10,
        height: 8,
        sizeBytes: jpegBytes.length,
        sha256: "shared-live-sha",
        filename: "shared.jpg",
        altText: "Shared live reference",
        position: 0,
        createdAt: Date.now(),
      });
    });

    // Another participant cannot hijack an already-referenced live storageId as rawStorageId.
    const bob = await registerVerifiedMember("bob2@example.test", "Bob Member");
    const hijackAttempt = await bob.client.mutation(api.attachments.beginUpload, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "hijack.jpg",
      contentType: "image/jpeg",
      sizeBytes: jpegBytes.length,
    });
    const hijackErr = await captureCommunityError(() =>
      bob.client.action(api.attachmentActions.finalizeUpload, {
        stagedUploadId: hijackAttempt.stagedUploadId,
        rawStorageId: sharedStorageId!,
        claimedContentType: "image/jpeg",
      }),
    );
    expect(hijackErr.code).toBe("forbidden");
    expect(await t.run(async (ctx) => (await ctx.storage.get(sharedStorageId!)) !== null)).toBe(
      true,
    );

    // Delete the first item -> its URL returns 404, BUT sharedStorageId is NOT deleted because survivorAttachment still references it!
    await owner.client.mutation(api.portal.deleteFeedbackItem, {
      boardId: xenon.boardId,
      itemSlug: item.slug,
    });
    expect((await t.fetch(subUrl)).status).toBe(404);
    expect(await t.run(async (ctx) => (await ctx.storage.get(sharedStorageId!)) !== null)).toBe(
      true,
    );
    expect(
      (
        await t.fetch(
          `${COMMUNITY_ATTACHMENTS_BASE_PATH}/${encodeURIComponent(survivorAttachmentId)}`,
        )
      ).status,
    ).toBe(200);

    // 7. Stage an upload, advance past TTL without binding, and run scheduled cleanup with batchSize: 1
    // (older consumed staging rows must never starve reclamation of expired unconsumed staging rows).
    const expiring = await stageValidScreenshot(alice, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "abandoned.png",
      contentType: "image/png",
      bytes: await createTinyPng(6, 6),
    });
    const expiringStorageId = await t.run(async (ctx) => {
      const row = await ctx.db.get(ctx.db.normalizeId("stagedUploads", expiring.finalized.id)!);
      return row?.sanitizedStorageId ?? null;
    });
    expect(expiringStorageId).not.toBeNull();

    const afterExpiry = startMs + COMMUNITY_ATTACHMENT_LIMITS.stagingTtlMs + 60_000;
    vi.setSystemTime(afterExpiry);

    // Expired staged upload can no longer be previewed or bound.
    const expiredPreviewRes = await t.fetch(expiring.finalized.previewUrl, {
      headers: { cookie: alice.cookie, origin: siteUrl },
    });
    expect(expiredPreviewRes.status).toBe(404);

    const firstBatch = await t.mutation(internal.attachments.reclaimExpiredAndOrphaned, {
      nowMs: afterExpiry,
      batchSize: 1,
    });
    expect(firstBatch.expiredStagingRemoved).toBe(1);
    const secondBatch = await t.mutation(internal.attachments.reclaimExpiredAndOrphaned, {
      nowMs: afterExpiry,
      batchSize: 1,
    });
    expect(secondBatch.expiredStagingRemoved).toBe(1);
    expect(
      firstBatch.storageObjectsDeleted + secondBatch.storageObjectsDeleted,
    ).toBeGreaterThanOrEqual(1);
    expect(await t.run(async (ctx) => (await ctx.storage.get(expiringStorageId!)) !== null)).toBe(
      false,
    );
    // Shared live reference still intact after cleanup sweep!
    expect(await t.run(async (ctx) => (await ctx.storage.get(sharedStorageId!)) !== null)).toBe(
      true,
    );

    // Late finalization after staging TTL expiry commits both expired status and raw blob reclamation.
    const lateBegin = await alice.client.mutation(api.attachments.beginUpload, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "late-raw.png",
      contentType: "image/png",
      sizeBytes: 64,
    });
    const lateRawId = await t.run(async (ctx) => {
      const tiny = await createTinyPng(4, 4);
      const buf = new ArrayBuffer(tiny.byteLength);
      new Uint8Array(buf).set(tiny);
      return await ctx.storage.store(new Blob([buf], { type: "image/png" }));
    });
    const afterLateExpiry = afterExpiry + COMMUNITY_ATTACHMENT_LIMITS.stagingTtlMs + 60_000;
    vi.setSystemTime(afterLateExpiry);
    const lateErr = await captureCommunityError(() =>
      alice.client.action(api.attachmentActions.finalizeUpload, {
        stagedUploadId: lateBegin.stagedUploadId,
        rawStorageId: lateRawId,
        claimedContentType: "image/png",
      }),
    );
    expect(lateErr.code).toBe("conflict");
    expect(await t.run(async (ctx) => (await ctx.storage.get(lateRawId)) !== null)).toBe(false);
    expect(
      await t.run(async (ctx) => {
        const row = await ctx.db.get(
          ctx.db.normalizeId("stagedUploads", lateBegin.stagedUploadId)!,
        );
        return row?.status ?? null;
      }),
    ).toBe("expired");
  });

  it("reclaims aged unfinalized raw _storage blobs across paginated batches while keeping live, active staged, and non-expired blobs intact", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 11, 17, 15, 0, 0);
    vi.setSystemTime(startMs);

    const { t, registerVerifiedMember, storeRawBytes, stageValidScreenshot } = createHarness();
    const owner = await registerVerifiedMember("owner3@example.test", "Portal Owner");
    const alice = await registerVerifiedMember("alice3@example.test", "Alice Reporter");

    const issued = await t.mutation(internal.access.issueBootstrapToken, {});
    await owner.client.mutation(api.access.claimOwnerBootstrap, { token: issued.token });
    const xenon = await owner.client.mutation(api.access.createBoard, {
      slug: "xenon",
      name: "Xenon",
      summary: "Browser feedback",
      categories: ["UI"],
    });

    const pngBytes = await createTinyPng(8, 8);

    // 1. Two older live attachments created BEFORE the abandoned raw upload so a bounded batchSize=1
    // sweep must advance via cursor pagination rather than stalling on older live blobs.
    const stagedLiveA = await stageValidScreenshot(alice, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "live-a.png",
      contentType: "image/png",
      bytes: pngBytes,
      altText: "Live screenshot A",
    });
    const stagedLiveB = await stageValidScreenshot(alice, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "live-b.png",
      contentType: "image/png",
      bytes: pngBytes,
      altText: "Live screenshot B",
    });
    const liveItem = await alice.client.mutation(api.portal.submitFeedback, {
      boardId: xenon.boardId,
      title: "Live item with two screenshots",
      summary: "These blobs must survive storage reclamation.",
      kind: "bug",
      category: "UI",
      attachments: [
        { stagedUploadId: stagedLiveA.finalized.id },
        { stagedUploadId: stagedLiveB.finalized.id },
      ],
    });
    const liveAttachmentIds = liveItem.attachments!.map((entry) => entry.id);
    const liveStorageIds = await t.run(async (ctx) => {
      const ids: Id<"_storage">[] = [];
      for (const id of liveAttachmentIds) {
        const row = await ctx.db.get(ctx.db.normalizeId("feedbackAttachments", id)!);
        if (row) ids.push(row.storageId);
      }
      return ids;
    });
    expect(liveStorageIds).toHaveLength(2);

    // 2. Aged blobs referenced by active stagedUploads rows (both by_raw_storage_id and by_sanitized_storage_id)
    // must be protected even after their _storage creation time passes stagingTtlMs.
    const inFlightRawId = await storeRawBytes(pngBytes, "image/png");
    const activeReadySanitizedId = await storeRawBytes(pngBytes, "image/png");
    const afterExpiry = startMs + COMMUNITY_ATTACHMENT_LIMITS.stagingTtlMs + 60_000;
    await t.run(async (ctx) => {
      const boardId = ctx.db.normalizeId("boards", xenon.boardId)!;
      await ctx.db.insert("stagedUploads", {
        boardId,
        ownerAuthUserId: alice.userId,
        targetKind: "submission",
        status: "pending_upload",
        rawStorageId: inFlightRawId,
        contentType: "image/png",
        filename: "in-flight.png",
        altText: "",
        createdAt: startMs,
        updatedAt: startMs,
        expiresAt: afterExpiry + 60_000,
      });
      await ctx.db.insert("stagedUploads", {
        boardId,
        ownerAuthUserId: alice.userId,
        targetKind: "submission",
        status: "ready",
        sanitizedStorageId: activeReadySanitizedId,
        contentType: "image/png",
        width: 8,
        height: 8,
        sizeBytes: pngBytes.length,
        sha256: "active-ready-sha",
        filename: "active-ready.png",
        altText: "",
        createdAt: startMs,
        updatedAt: startMs,
        expiresAt: afterExpiry + 60_000,
      });
    });

    // 3. Abandoned unfinalized raw upload: participant calls beginUpload and POSTs raw bytes to
    // Convex storage, then intentionally never calls finalizeUpload.
    await alice.client.mutation(api.attachments.beginUpload, {
      boardId: xenon.boardId,
      targetKind: "submission",
      filename: "never-finalized.png",
      contentType: "image/png",
      sizeBytes: pngBytes.length,
    });
    const abandonedRawId = await storeRawBytes(pngBytes, "image/png");

    // Within the grace window (at exact stagingTtlMs boundary), the unfinalized blob stays intact.
    const atBoundary = startMs + COMMUNITY_ATTACHMENT_LIMITS.stagingTtlMs;
    vi.setSystemTime(atBoundary);
    await t.mutation(internal.attachments.reclaimExpiredAndOrphaned, {
      nowMs: atBoundary,
      batchSize: 1,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run(async (ctx) => (await ctx.storage.get(abandonedRawId)) !== null)).toBe(true);

    // 4. A fresh unfinalized raw blob uploaded within the TTL window before the sweep must remain intact.
    vi.setSystemTime(afterExpiry - 60_000);
    const freshUnfinalizedId = await storeRawBytes(pngBytes, "image/png");

    // 5. After TTL expiry, run a bounded batchSize=1 sweep and flush scheduled continuations.
    vi.setSystemTime(afterExpiry);
    await t.mutation(internal.attachments.reclaimExpiredAndOrphaned, {
      nowMs: afterExpiry,
      batchSize: 1,
    });
    // Bounded batchSize=1 only inspects the first older live blob on the initial page.
    expect(await t.run(async (ctx) => (await ctx.storage.get(abandonedRawId)) !== null)).toBe(true);

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // Abandoned unfinalized raw blob older than stagingTtlMs is reclaimed.
    expect(await t.run(async (ctx) => (await ctx.storage.get(abandonedRawId)) !== null)).toBe(
      false,
    );

    // Live attachments, active stagedUploads references, and non-expired unfinalized blobs remain intact.
    for (const storageId of liveStorageIds) {
      expect(await t.run(async (ctx) => (await ctx.storage.get(storageId)) !== null)).toBe(true);
    }
    for (const attachment of liveItem.attachments!) {
      expect((await t.fetch(attachment.url)).status).toBe(200);
    }
    expect(await t.run(async (ctx) => (await ctx.storage.get(inFlightRawId)) !== null)).toBe(true);
    expect(
      await t.run(async (ctx) => (await ctx.storage.get(activeReadySanitizedId)) !== null),
    ).toBe(true);
    expect(await t.run(async (ctx) => (await ctx.storage.get(freshUnfinalizedId)) !== null)).toBe(
      true,
    );
  });
});
