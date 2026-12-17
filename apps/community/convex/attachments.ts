import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { httpAction, internalMutation, internalQuery, mutation } from "./_generated/server";
import { createAuth } from "./auth";
import { readCommunityAuthConfig } from "./authEnv";
import {
  enforceWriteRateLimit,
  requireAuthenticatedActor,
  requireBoardParticipation,
  type AuthenticatedActor,
  type CommunityDbCtx,
  type ResolvedActor,
} from "./authz";
import {
  attachmentContentTypeValidator,
  attachmentParentKindValidator,
  type AttachmentParentKind,
  type PublicAttachment,
} from "./exampleContent";
import { convexId } from "./participantsHelpers";
import {
  COMMUNITY_ATTACHMENTS_BASE_PATH,
  COMMUNITY_ATTACHMENT_LIMITS,
  attachmentDeliveryPath,
  communityError,
  isAttachmentParentReadable,
  isParticipationEnabled,
  sanitizeAttachmentFilename,
  stagedAttachmentDeliveryPath,
  validateAttachmentAltText,
  validateAttachmentByteSize,
  validateAttachmentContentType,
} from "./policy";

export const attachmentBindingInputValidator = v.object({
  stagedUploadId: v.string(),
  altText: v.optional(v.string()),
});

export interface AttachmentBindingInput {
  readonly stagedUploadId: string;
  readonly altText?: string | undefined;
}

export function toPublicAttachment(doc: Doc<"feedbackAttachments">): PublicAttachment {
  const id = convexId(doc);
  return {
    id,
    filename: doc.filename,
    altText: doc.altText,
    contentType: doc.contentType,
    width: doc.width,
    height: doc.height,
    sizeBytes: doc.sizeBytes,
    url: attachmentDeliveryPath(id),
    createdAt: doc.createdAt,
  };
}

export async function loadAttachmentsForFeedbackItem(
  ctx: CommunityDbCtx,
  feedbackItemId: Id<"feedbackItems">,
): Promise<PublicAttachment[]> {
  const live = await ctx.db
    .query("feedbackAttachments")
    .withIndex("by_feedback_item_and_parent", (q) =>
      q.eq("feedbackItemId", feedbackItemId).eq("parentKind", "submission"),
    )
    .filter((q) => q.eq(q.field("deletedAt"), undefined))
    .take(COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerSubmission);
  live.sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
  return live.map(toPublicAttachment);
}

export async function loadAttachmentsForComments(
  ctx: CommunityDbCtx,
  comments: readonly Doc<"feedbackComments">[],
): Promise<Map<string, PublicAttachment[]>> {
  const map = new Map<string, PublicAttachment[]>();
  const activeComments = comments.filter((comment) => comment.withdrawnAt === undefined);
  await Promise.all(
    activeComments.map(async (comment) => {
      const commentId = convexId(comment);
      const rows = await ctx.db
        .query("feedbackAttachments")
        .withIndex("by_comment", (q) => q.eq("commentId", commentId))
        .take(COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerComment * 2);
      const live = rows.filter(
        (row) => row.parentKind === "comment" && row.deletedAt === undefined,
      );
      live.sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
      if (live.length > 0) {
        map.set(commentId, live.map(toPublicAttachment));
      }
    }),
  );
  return map;
}

// Deletes a Convex File Storage object ONLY when no live attachment or active staging row still references it.
export async function reclaimStorageIfUnreferenced(
  ctx: MutationCtx,
  storageId: Id<"_storage">,
): Promise<boolean> {
  const [liveAttachments, liveSanitizedStages, liveRawStages] = await Promise.all([
    ctx.db
      .query("feedbackAttachments")
      .withIndex("by_storage_id", (q) => q.eq("storageId", storageId))
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .take(1),
    ctx.db
      .query("stagedUploads")
      .withIndex("by_sanitized_storage_id", (q) => q.eq("sanitizedStorageId", storageId))
      .filter((q) =>
        q.or(q.eq(q.field("status"), "ready"), q.eq(q.field("status"), "pending_upload")),
      )
      .take(1),
    ctx.db
      .query("stagedUploads")
      .withIndex("by_raw_storage_id", (q) => q.eq("rawStorageId", storageId))
      .filter((q) =>
        q.or(q.eq(q.field("status"), "pending_upload"), q.eq(q.field("status"), "ready")),
      )
      .take(1),
  ]);

  if (liveAttachments.length > 0 || liveSanitizedStages.length > 0 || liveRawStages.length > 0) {
    return false;
  }

  try {
    await ctx.storage.delete(storageId);
  } catch {
    // Storage object may already have been deleted.
  }
  return true;
}

async function computeAccountAttachmentUsage(
  ctx: CommunityDbCtx,
  ownerAuthUserId: string,
  nowMs: number,
  options: { readonly excludeStagedId?: Id<"stagedUploads"> | undefined } = {},
): Promise<{
  readonly pendingStagedCount: number;
  readonly liveAttachmentCount: number;
  readonly readyStagedCount: number;
  readonly totalBytes: number;
}> {
  const [liveAttachments, pendingStages, readyStages] = await Promise.all([
    ctx.db
      .query("feedbackAttachments")
      .withIndex("by_owner", (q) => q.eq("ownerAuthUserId", ownerAuthUserId))
      .take(COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerAccount + 1),
    ctx.db
      .query("stagedUploads")
      .withIndex("by_owner_and_status", (q) =>
        q.eq("ownerAuthUserId", ownerAuthUserId).eq("status", "pending_upload"),
      )
      .take(COMMUNITY_ATTACHMENT_LIMITS.maxPendingStagedPerAccount + 1),
    ctx.db
      .query("stagedUploads")
      .withIndex("by_owner_and_status", (q) =>
        q.eq("ownerAuthUserId", ownerAuthUserId).eq("status", "ready"),
      )
      .take(COMMUNITY_ATTACHMENT_LIMITS.maxPendingStagedPerAccount + 1),
  ]);

  let liveAttachmentCount = 0;
  let totalBytes = 0;
  for (const row of liveAttachments) {
    if (row.deletedAt !== undefined) continue;
    liveAttachmentCount += 1;
    totalBytes += row.sizeBytes;
  }

  let pendingStagedCount = 0;
  for (const row of pendingStages) {
    if (row.expiresAt <= nowMs) continue;
    if (options.excludeStagedId && convexId(row) === options.excludeStagedId) continue;
    pendingStagedCount += 1;
  }

  let readyStagedCount = 0;
  for (const row of readyStages) {
    if (row.expiresAt <= nowMs) continue;
    if (options.excludeStagedId && convexId(row) === options.excludeStagedId) continue;
    readyStagedCount += 1;
    totalBytes += row.sizeBytes ?? 0;
  }

  return {
    pendingStagedCount: pendingStagedCount + readyStagedCount,
    liveAttachmentCount,
    readyStagedCount,
    totalBytes,
  };
}

async function assertAccountAttachmentQuotas(
  ctx: CommunityDbCtx,
  ownerAuthUserId: string,
  nowMs: number,
  options: {
    readonly additionalBytes: number;
    readonly additionalCount: number;
    readonly checkPendingLimit?: boolean;
    readonly excludeStagedId?: Id<"stagedUploads"> | undefined;
  },
): Promise<void> {
  const usage = await computeAccountAttachmentUsage(ctx, ownerAuthUserId, nowMs, {
    excludeStagedId: options.excludeStagedId,
  });
  if (
    options.checkPendingLimit &&
    usage.pendingStagedCount >= COMMUNITY_ATTACHMENT_LIMITS.maxPendingStagedPerAccount
  ) {
    throw communityError(
      "attachment_quota_exceeded",
      "Too many pending screenshot uploads. Remove or submit existing uploads first.",
      { scope: "account", field: "attachments" },
    );
  }
  if (
    usage.liveAttachmentCount + usage.readyStagedCount + options.additionalCount >
    COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerAccount
  ) {
    throw communityError(
      "attachment_quota_exceeded",
      "Your account has reached its screenshot attachment limit.",
      { scope: "account", field: "attachments" },
    );
  }
  if (
    usage.totalBytes + options.additionalBytes >
    COMMUNITY_ATTACHMENT_LIMITS.maxAccountStorageBytes
  ) {
    throw communityError(
      "attachment_quota_exceeded",
      "Your account has reached its screenshot storage quota.",
      { scope: "account", field: "attachments" },
    );
  }
}

async function pruneOwnerExpiredStaging(
  ctx: MutationCtx,
  ownerAuthUserId: string,
  nowMs: number,
): Promise<void> {
  const [pending, ready] = await Promise.all([
    ctx.db
      .query("stagedUploads")
      .withIndex("by_owner_and_status", (q) =>
        q.eq("ownerAuthUserId", ownerAuthUserId).eq("status", "pending_upload"),
      )
      .take(16),
    ctx.db
      .query("stagedUploads")
      .withIndex("by_owner_and_status", (q) =>
        q.eq("ownerAuthUserId", ownerAuthUserId).eq("status", "ready"),
      )
      .take(16),
  ]);
  for (const row of [...pending, ...ready]) {
    if (row.expiresAt > nowMs) continue;
    const rawStorageId = row.rawStorageId;
    const sanitizedStorageId = row.sanitizedStorageId;
    await ctx.db.delete(convexId(row));
    if (rawStorageId) {
      await reclaimStorageIfUnreferenced(ctx, rawStorageId);
    }
    if (sanitizedStorageId) {
      await reclaimStorageIfUnreferenced(ctx, sanitizedStorageId);
    }
  }
}

// Step 1 of the shared Community upload lifecycle (used by both request and reply composers).
export const beginUpload = mutation({
  args: {
    boardId: v.string(),
    targetKind: attachmentParentKindValidator,
    filename: v.string(),
    contentType: v.string(),
    sizeBytes: v.number(),
    altText: v.optional(v.string()),
  },
  returns: v.object({
    stagedUploadId: v.string(),
    uploadUrl: v.string(),
    expiresAt: v.number(),
    maxFileBytes: v.number(),
    maxDimensionPx: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const participationKind = args.targetKind === "submission" ? "submission" : "discussion";
    const { actor, board } = await requireBoardParticipation(ctx, args.boardId, participationKind);
    const boardId = convexId(board);

    const contentType = validateAttachmentContentType(args.contentType);
    const sizeBytes = validateAttachmentByteSize(args.sizeBytes);
    const filename = sanitizeAttachmentFilename(args.filename, contentType);
    const altText = validateAttachmentAltText(args.altText);

    await enforceWriteRateLimit(ctx, { actor, board, nowMs: now });
    await pruneOwnerExpiredStaging(ctx, actor.authUserId, now);
    await assertAccountAttachmentQuotas(ctx, actor.authUserId, now, {
      additionalBytes: sizeBytes,
      additionalCount: 1,
      checkPendingLimit: true,
    });

    const uploadUrl = await ctx.storage.generateUploadUrl();
    const expiresAt = now + COMMUNITY_ATTACHMENT_LIMITS.stagingTtlMs;
    const stagedUploadId = await ctx.db.insert("stagedUploads", {
      boardId,
      ownerAuthUserId: actor.authUserId,
      targetKind: args.targetKind,
      status: "pending_upload",
      contentType,
      filename,
      altText,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });

    return {
      stagedUploadId,
      uploadUrl,
      expiresAt,
      maxFileBytes: COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes,
      maxDimensionPx: COMMUNITY_ATTACHMENT_LIMITS.maxDimensionPx,
    };
  },
});

async function reclaimUnreferencedRawCandidate(
  ctx: MutationCtx,
  stagedId: Id<"stagedUploads">,
  rawStorageId: string,
): Promise<void> {
  const normalizedRawStorageId = ctx.db.system.normalizeId("_storage", rawStorageId);
  if (!normalizedRawStorageId) return;
  const storageMeta = await ctx.db.system.get(normalizedRawStorageId);
  if (!storageMeta) return;
  const [existingAttachmentRef, existingSanitizedRef, existingRawRef] = await Promise.all([
    ctx.db
      .query("feedbackAttachments")
      .withIndex("by_storage_id", (q) => q.eq("storageId", normalizedRawStorageId))
      .take(1),
    ctx.db
      .query("stagedUploads")
      .withIndex("by_sanitized_storage_id", (q) =>
        q.eq("sanitizedStorageId", normalizedRawStorageId),
      )
      .take(1),
    ctx.db
      .query("stagedUploads")
      .withIndex("by_raw_storage_id", (q) => q.eq("rawStorageId", normalizedRawStorageId))
      .take(1),
  ]);
  if (
    existingAttachmentRef.length > 0 ||
    existingSanitizedRef.length > 0 ||
    existingRawRef.some((row) => convexId(row) !== stagedId)
  ) {
    return;
  }
  await reclaimStorageIfUnreferenced(ctx, normalizedRawStorageId);
}

export const prepareFinalization = internalMutation({
  args: {
    stagedUploadId: v.string(),
    rawStorageId: v.string(),
  },
  returns: v.union(
    v.object({
      ok: v.literal(true),
      stagedUploadId: v.id("stagedUploads"),
      rawStorageId: v.id("_storage"),
      filename: v.string(),
      altText: v.string(),
    }),
    v.object({
      ok: v.literal(false),
      errorCode: v.union(
        v.literal("file_too_large"),
        v.literal("conflict"),
        v.literal("participation_disabled"),
      ),
      errorMessage: v.string(),
      field: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);
    const stagedId = ctx.db.normalizeId("stagedUploads", args.stagedUploadId);
    const staged = stagedId ? await ctx.db.get(stagedId) : null;
    if (!staged) {
      throw communityError("not_found", "Staged screenshot upload was not found.", {
        field: "attachments",
      });
    }
    if (staged.ownerAuthUserId !== actor.authUserId) {
      throw communityError("forbidden", "You can only finalize your own screenshot uploads.", {
        field: "attachments",
      });
    }
    if (staged.status !== "pending_upload") {
      throw communityError(
        "conflict",
        "This screenshot upload was already finalized or discarded.",
        {
          field: "attachments",
        },
      );
    }
    if (staged.expiresAt <= now) {
      // Return a rejection payload instead of throwing so the expired status and raw upload reclamation commit.
      await ctx.db.patch(stagedId!, { status: "expired", updatedAt: now });
      await reclaimUnreferencedRawCandidate(ctx, stagedId!, args.rawStorageId);
      return {
        ok: false as const,
        errorCode: "conflict" as const,
        errorMessage: "This screenshot upload expired. Upload it again.",
        field: "attachments",
      };
    }

    const board = await ctx.db.get(staged.boardId);
    const participationKind = staged.targetKind === "submission" ? "submission" : "discussion";
    if (!board || !isParticipationEnabled(board, participationKind)) {
      await ctx.db.patch(stagedId!, { status: "discarded", updatedAt: now });
      await reclaimUnreferencedRawCandidate(ctx, stagedId!, args.rawStorageId);
      return {
        ok: false as const,
        errorCode: "participation_disabled" as const,
        errorMessage: "Participation is disabled on this board.",
      };
    }

    const normalizedRawStorageId = ctx.db.system.normalizeId("_storage", args.rawStorageId);
    const storageMeta = normalizedRawStorageId
      ? await ctx.db.system.get(normalizedRawStorageId)
      : null;
    if (!normalizedRawStorageId || !storageMeta) {
      throw communityError("invalid_image", "Uploaded screenshot bytes could not be found.", {
        field: "file",
      });
    }
    const [existingAttachmentRef, existingSanitizedRef, existingRawRef] = await Promise.all([
      ctx.db
        .query("feedbackAttachments")
        .withIndex("by_storage_id", (q) => q.eq("storageId", normalizedRawStorageId))
        .take(1),
      ctx.db
        .query("stagedUploads")
        .withIndex("by_sanitized_storage_id", (q) =>
          q.eq("sanitizedStorageId", normalizedRawStorageId),
        )
        .take(1),
      ctx.db
        .query("stagedUploads")
        .withIndex("by_raw_storage_id", (q) => q.eq("rawStorageId", normalizedRawStorageId))
        .take(1),
    ]);
    if (
      existingAttachmentRef.length > 0 ||
      existingSanitizedRef.length > 0 ||
      existingRawRef.some((row) => convexId(row) !== stagedId)
    ) {
      throw communityError(
        "forbidden",
        "This uploaded storage object is already associated with another screenshot.",
        { field: "file" },
      );
    }
    if (storageMeta.size < 1 || storageMeta.size > COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes) {
      // Return a rejection payload instead of throwing so the discarded status and raw storage deletion commit.
      await ctx.db.patch(stagedId!, { status: "discarded", updatedAt: now });
      await reclaimStorageIfUnreferenced(ctx, normalizedRawStorageId);
      return {
        ok: false as const,
        errorCode: "file_too_large" as const,
        errorMessage: `Screenshots must be at most ${Math.round(COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes / (1024 * 1024))} MB.`,
        field: "file",
      };
    }

    await ctx.db.patch(stagedId!, {
      rawStorageId: normalizedRawStorageId,
      updatedAt: now,
    });

    return {
      ok: true as const,
      stagedUploadId: stagedId!,
      rawStorageId: normalizedRawStorageId,
      filename: staged.filename,
      altText: staged.altText,
    };
  },
});

export const failFinalization = internalMutation({
  args: {
    stagedUploadId: v.string(),
    rawStorageId: v.id("_storage"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const stagedId = ctx.db.normalizeId("stagedUploads", args.stagedUploadId);
    const staged = stagedId ? await ctx.db.get(stagedId) : null;
    if (staged && staged.status === "pending_upload") {
      await ctx.db.patch(stagedId!, {
        status: "discarded",
        rawStorageId: undefined,
        updatedAt: now,
      });
    }
    await reclaimStorageIfUnreferenced(ctx, args.rawStorageId);
    return null;
  },
});

export const reclaimAbandonedStorage = internalMutation({
  args: {
    storageId: v.id("_storage"),
    reason: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const deleted = await reclaimStorageIfUnreferenced(ctx, args.storageId);
    if (!deleted) {
      await ctx.db.insert("storageReclaimQueue", {
        storageId: args.storageId,
        reason: args.reason,
        createdAt: Date.now(),
      });
    }
    return null;
  },
});

export const completeFinalization = internalMutation({
  args: {
    stagedUploadId: v.string(),
    rawStorageId: v.id("_storage"),
    sanitizedStorageId: v.id("_storage"),
    contentType: attachmentContentTypeValidator,
    width: v.number(),
    height: v.number(),
    sizeBytes: v.number(),
    sha256: v.string(),
    altText: v.optional(v.string()),
  },
  returns: v.object({
    id: v.string(),
    filename: v.string(),
    altText: v.string(),
    contentType: attachmentContentTypeValidator,
    width: v.number(),
    height: v.number(),
    sizeBytes: v.number(),
    expiresAt: v.number(),
    previewUrl: v.string(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);
    const stagedId = ctx.db.normalizeId("stagedUploads", args.stagedUploadId);
    const staged = stagedId ? await ctx.db.get(stagedId) : null;
    if (!staged) {
      throw communityError("not_found", "Staged screenshot upload was not found.", {
        field: "attachments",
      });
    }
    if (staged.ownerAuthUserId !== actor.authUserId) {
      throw communityError("forbidden", "You can only finalize your own screenshot uploads.", {
        field: "attachments",
      });
    }
    if (staged.status !== "pending_upload" || staged.expiresAt <= now) {
      throw communityError("conflict", "This screenshot upload expired or was already processed.", {
        field: "attachments",
      });
    }

    const board = await ctx.db.get(staged.boardId);
    const participationKind = staged.targetKind === "submission" ? "submission" : "discussion";
    if (!board || !isParticipationEnabled(board, participationKind)) {
      throw communityError("participation_disabled", "Participation is disabled on this board.");
    }

    const altText =
      args.altText !== undefined ? validateAttachmentAltText(args.altText) : staged.altText;
    const filename = sanitizeAttachmentFilename(staged.filename, args.contentType);

    await assertAccountAttachmentQuotas(ctx, actor.authUserId, now, {
      additionalBytes: args.sizeBytes,
      additionalCount: 1,
      excludeStagedId: stagedId!,
    });

    await ctx.db.patch(stagedId!, {
      status: "ready",
      rawStorageId: undefined,
      sanitizedStorageId: args.sanitizedStorageId,
      contentType: args.contentType,
      width: args.width,
      height: args.height,
      sizeBytes: args.sizeBytes,
      sha256: args.sha256,
      filename,
      altText,
      updatedAt: now,
    });

    // Always delete the raw unsanitized upload immediately once sanitized bytes are committed.
    await reclaimStorageIfUnreferenced(ctx, args.rawStorageId);

    return {
      id: stagedId!,
      filename,
      altText,
      contentType: args.contentType,
      width: args.width,
      height: args.height,
      sizeBytes: args.sizeBytes,
      expiresAt: staged.expiresAt,
      previewUrl: stagedAttachmentDeliveryPath(stagedId!),
    };
  },
});

export const updateStagedAltText = mutation({
  args: {
    stagedUploadId: v.string(),
    altText: v.string(),
  },
  returns: v.object({
    id: v.string(),
    altText: v.string(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await requireAuthenticatedActor(ctx);
    const stagedId = ctx.db.normalizeId("stagedUploads", args.stagedUploadId);
    const staged = stagedId ? await ctx.db.get(stagedId) : null;
    if (!staged) {
      throw communityError("not_found", "Staged screenshot upload was not found.");
    }
    if (staged.ownerAuthUserId !== actor.authUserId) {
      throw communityError("forbidden", "You can only edit your own screenshot uploads.");
    }
    if (staged.status !== "ready" || staged.expiresAt <= now) {
      throw communityError("conflict", "This staged upload is no longer editable.");
    }
    const altText = validateAttachmentAltText(args.altText);
    await ctx.db.patch(stagedId!, { altText, updatedAt: now });
    return { id: stagedId!, altText };
  },
});

export const discardStagedUpload = mutation({
  args: {
    stagedUploadId: v.string(),
  },
  returns: v.object({
    discarded: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const actor = await requireAuthenticatedActor(ctx);
    const stagedId = ctx.db.normalizeId("stagedUploads", args.stagedUploadId);
    const staged = stagedId ? await ctx.db.get(stagedId) : null;
    if (!staged) {
      return { discarded: false };
    }
    if (staged.ownerAuthUserId !== actor.authUserId) {
      throw communityError("forbidden", "You can only discard your own screenshot uploads.");
    }
    if (staged.status === "consumed") {
      throw communityError("conflict", "Cannot discard an already attached screenshot.");
    }
    const rawStorageId = staged.rawStorageId;
    const sanitizedStorageId = staged.sanitizedStorageId;
    await ctx.db.delete(stagedId!);
    if (rawStorageId) {
      await reclaimStorageIfUnreferenced(ctx, rawStorageId);
    }
    if (sanitizedStorageId) {
      await reclaimStorageIfUnreferenced(ctx, sanitizedStorageId);
    }
    return { discarded: true };
  },
});

// Pre-validates and normalizes attachment inputs before checking receipts or mutating state.
export function normalizeAttachmentBindings(
  raw: readonly AttachmentBindingInput[] | undefined,
  parentKind: AttachmentParentKind,
): readonly { readonly stagedUploadId: string; readonly altText?: string }[] {
  if (!raw || raw.length === 0) return [];
  const maxPerParent =
    parentKind === "submission"
      ? COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerSubmission
      : COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerComment;
  if (raw.length > maxPerParent) {
    throw communityError(
      "attachment_limit_reached",
      `You can attach at most ${maxPerParent} screenshots.`,
      { field: "attachments" },
    );
  }
  const seen = new Set<string>();
  return raw.map((entry) => {
    const stagedUploadId = entry.stagedUploadId.trim();
    if (!stagedUploadId || seen.has(stagedUploadId)) {
      throw communityError("invalid_input", "Each staged screenshot can only be attached once.", {
        field: "attachments",
      });
    }
    seen.add(stagedUploadId);
    const altText =
      entry.altText !== undefined ? validateAttachmentAltText(entry.altText) : undefined;
    return altText !== undefined ? { stagedUploadId, altText } : { stagedUploadId };
  });
}

// Atomically binds ready, owner-owned, single-use staged uploads to a newly created submission or comment.
export async function bindStagedUploadsToParent(
  ctx: MutationCtx,
  options: {
    readonly actor: AuthenticatedActor;
    readonly board: Doc<"boards">;
    readonly parentKind: AttachmentParentKind;
    readonly feedbackItemId: Id<"feedbackItems">;
    readonly commentId?: Id<"feedbackComments"> | undefined;
    readonly bindings: readonly { readonly stagedUploadId: string; readonly altText?: string }[];
    readonly nowMs: number;
  },
): Promise<PublicAttachment[]> {
  if (options.bindings.length === 0) return [];
  const boardId = convexId(options.board);
  const resolvedRows: {
    readonly staged: Doc<"stagedUploads">;
    readonly stagedId: Id<"stagedUploads">;
    readonly altText: string;
  }[] = [];

  for (const binding of options.bindings) {
    const stagedId = ctx.db.normalizeId("stagedUploads", binding.stagedUploadId);
    const staged = stagedId ? await ctx.db.get(stagedId) : null;
    if (!staged) {
      throw communityError(
        "not_found",
        "One of the staged screenshots could not be found. Upload it again.",
        { field: "attachments" },
      );
    }
    if (staged.ownerAuthUserId !== options.actor.authUserId) {
      throw communityError("forbidden", "You can only attach your own uploaded screenshots.", {
        field: "attachments",
      });
    }
    if (staged.boardId !== boardId) {
      throw communityError("forbidden", "This uploaded screenshot belongs to a different board.", {
        field: "attachments",
      });
    }
    if (staged.targetKind !== options.parentKind) {
      throw communityError(
        "invalid_input",
        "This uploaded screenshot was prepared for a different composer.",
        { field: "attachments" },
      );
    }
    if (staged.status === "consumed") {
      throw communityError("conflict", "This uploaded screenshot has already been attached.", {
        field: "attachments",
      });
    }
    const existingBinding = await ctx.db
      .query("feedbackAttachments")
      .withIndex("by_staged_upload_id", (q) => q.eq("stagedUploadId", stagedId!))
      .take(1);
    if (existingBinding.length > 0) {
      throw communityError("conflict", "This uploaded screenshot has already been attached.", {
        field: "attachments",
      });
    }
    if (
      staged.status !== "ready" ||
      staged.expiresAt <= options.nowMs ||
      !staged.sanitizedStorageId ||
      !staged.contentType ||
      staged.width === undefined ||
      staged.height === undefined ||
      staged.sizeBytes === undefined ||
      !staged.sha256
    ) {
      throw communityError(
        "conflict",
        "One of the staged screenshots expired or is not ready. Upload it again.",
        { field: "attachments" },
      );
    }

    const altText =
      binding.altText !== undefined ? validateAttachmentAltText(binding.altText) : staged.altText;
    resolvedRows.push({ staged, stagedId: stagedId!, altText });
  }

  // Re-verify account live attachment count and storage quota atomically before binding.
  const liveAttachments = await ctx.db
    .query("feedbackAttachments")
    .withIndex("by_owner", (q) => q.eq("ownerAuthUserId", options.actor.authUserId))
    .take(COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerAccount + 1);
  let liveCount = 0;
  let liveBytes = 0;
  for (const row of liveAttachments) {
    if (row.deletedAt !== undefined) continue;
    liveCount += 1;
    liveBytes += row.sizeBytes;
  }
  const incomingBytes = resolvedRows.reduce((sum, entry) => sum + (entry.staged.sizeBytes ?? 0), 0);
  if (liveCount + resolvedRows.length > COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerAccount) {
    throw communityError(
      "attachment_quota_exceeded",
      "Your account has reached its screenshot attachment limit.",
      { scope: "account", field: "attachments" },
    );
  }
  if (liveBytes + incomingBytes > COMMUNITY_ATTACHMENT_LIMITS.maxAccountStorageBytes) {
    throw communityError(
      "attachment_quota_exceeded",
      "Your account has reached its screenshot storage quota.",
      { scope: "account", field: "attachments" },
    );
  }

  const parentId =
    options.parentKind === "comment" && options.commentId
      ? options.commentId
      : options.feedbackItemId;
  const created: PublicAttachment[] = [];

  for (let index = 0; index < resolvedRows.length; index += 1) {
    const entry = resolvedRows[index]!;
    const { staged, stagedId, altText } = entry;
    await ctx.db.patch(stagedId, {
      status: "consumed",
      consumedByParentKind: options.parentKind,
      consumedByParentId: parentId,
      consumedAt: options.nowMs,
      altText,
      updatedAt: options.nowMs,
    });

    const attachmentId = await ctx.db.insert("feedbackAttachments", {
      boardId,
      parentKind: options.parentKind,
      feedbackItemId: options.feedbackItemId,
      ...(options.commentId !== undefined ? { commentId: options.commentId } : {}),
      ownerAuthUserId: options.actor.authUserId,
      stagedUploadId: stagedId,
      storageId: staged.sanitizedStorageId!,
      contentType: staged.contentType!,
      width: staged.width!,
      height: staged.height!,
      sizeBytes: staged.sizeBytes!,
      sha256: staged.sha256!,
      filename: staged.filename,
      altText,
      position: index,
      createdAt: options.nowMs,
    });
    const inserted = await ctx.db.get(attachmentId);
    if (inserted) {
      created.push(toPublicAttachment(inserted));
    }
  }

  return created;
}

// Immediately unlinks and reclaims attachments for a withdrawn/deleted comment without deleting shared live blobs.
export async function deleteAttachmentsForComment(
  ctx: MutationCtx,
  commentId: Id<"feedbackComments">,
): Promise<number> {
  const rows = await ctx.db
    .query("feedbackAttachments")
    .withIndex("by_comment", (q) => q.eq("commentId", commentId))
    .take(COMMUNITY_ATTACHMENT_LIMITS.cleanupBatchSize);
  let removed = 0;
  for (const row of rows) {
    const storageId = row.storageId;
    await ctx.db.delete(convexId(row));
    await reclaimStorageIfUnreferenced(ctx, storageId);
    removed += 1;
  }
  return removed;
}

// Deletes attachments belonging to a feedback item (and any of its comments) in bounded batches.
export async function deleteAttachmentsForFeedbackItem(
  ctx: MutationCtx,
  feedbackItemId: Id<"feedbackItems">,
): Promise<{ readonly deleted: number; readonly hasMore: boolean }> {
  const batch = await ctx.db
    .query("feedbackAttachments")
    .withIndex("by_feedback_item", (q) => q.eq("feedbackItemId", feedbackItemId))
    .take(COMMUNITY_ATTACHMENT_LIMITS.cleanupBatchSize + 1);
  const toDelete = batch.slice(0, COMMUNITY_ATTACHMENT_LIMITS.cleanupBatchSize);
  for (const row of toDelete) {
    const storageId = row.storageId;
    await ctx.db.delete(convexId(row));
    await reclaimStorageIfUnreferenced(ctx, storageId);
  }
  const hasMore = batch.length > COMMUNITY_ATTACHMENT_LIMITS.cleanupBatchSize;
  if (hasMore) {
    await ctx.scheduler.runAfter(0, internal.attachments.cleanupDeletedItemAttachments, {
      feedbackItemId,
    });
  }
  return { deleted: toDelete.length, hasMore };
}

export const cleanupDeletedItemAttachments = internalMutation({
  args: {
    feedbackItemId: v.id("feedbackItems"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await deleteAttachmentsForFeedbackItem(ctx, args.feedbackItemId);
    return null;
  },
});

function normalizeCleanupBatchSize(raw: number | undefined): number {
  const fallback = COMMUNITY_ATTACHMENT_LIMITS.cleanupBatchSize;
  const value = raw !== undefined && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(1, Math.min(fallback, value));
}

async function sweepUnreferencedStoragePage(
  ctx: MutationCtx,
  options: {
    readonly cutoffMs: number;
    readonly cursor: string | null;
    readonly batchSize: number;
    readonly scheduleNext: boolean;
  },
): Promise<{
  readonly scanned: number;
  readonly deleted: number;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}> {
  const page = await ctx.db.system
    .query("_storage")
    .withIndex("by_creation_time", (q) => q.lt("_creationTime", options.cutoffMs))
    .order("asc")
    .paginate({
      cursor: options.cursor,
      numItems: options.batchSize,
    });

  let deleted = 0;
  for (const entry of page.page) {
    if (await reclaimStorageIfUnreferenced(ctx, convexId(entry))) {
      deleted += 1;
    }
  }

  const hasMore =
    !page.isDone && Boolean(page.continueCursor) && page.continueCursor !== options.cursor;
  const nextCursor = hasMore ? page.continueCursor : null;

  if (options.scheduleNext && nextCursor !== null) {
    await ctx.scheduler.runAfter(0, internal.attachments.sweepUnreferencedStorage, {
      cutoffMs: options.cutoffMs,
      cursor: nextCursor,
      batchSize: options.batchSize,
    });
  }

  return {
    scanned: page.page.length,
    deleted,
    nextCursor,
    hasMore,
  };
}

export const sweepUnreferencedStorage = internalMutation({
  args: {
    cutoffMs: v.number(),
    cursor: v.union(v.string(), v.null()),
    batchSize: v.optional(v.number()),
  },
  returns: v.object({
    scanned: v.number(),
    deleted: v.number(),
    nextCursor: v.union(v.string(), v.null()),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const batchSize = normalizeCleanupBatchSize(args.batchSize);
    return await sweepUnreferencedStoragePage(ctx, {
      cutoffMs: args.cutoffMs,
      cursor: args.cursor,
      batchSize,
      scheduleNext: true,
    });
  },
});

// Periodic and operator-callable cleanup: reclaims expired staging rows, orphaned/soft-deleted
// attachment records, queued unreferenced files, and aged unreferenced `_storage` blobs without
// ever deleting a storage object that still has a live attachment or active staging reference.
export const reclaimExpiredAndOrphaned = internalMutation({
  args: {
    nowMs: v.optional(v.number()),
    batchSize: v.optional(v.number()),
    storageCursor: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.object({
    expiredStagingRemoved: v.number(),
    orphanedAttachmentsRemoved: v.number(),
    queuedReclaimsProcessed: v.number(),
    unreferencedStorageScanned: v.number(),
    storageObjectsDeleted: v.number(),
    nextStorageCursor: v.union(v.string(), v.null()),
    hasMoreStorage: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = args.nowMs ?? Date.now();
    const batchSize = normalizeCleanupBatchSize(args.batchSize);

    let expiredStagingRemoved = 0;
    let orphanedAttachmentsRemoved = 0;
    let queuedReclaimsProcessed = 0;
    let storageObjectsDeleted = 0;

    // 1. Reclaim expired staged uploads that were never bound to a live parent (index skips consumed rows).
    const reclaimableStatuses = ["pending_upload", "ready", "expired", "discarded"] as const;
    for (const status of reclaimableStatuses) {
      const remaining = batchSize - expiredStagingRemoved;
      if (remaining <= 0) break;
      const expiredCandidates = await ctx.db
        .query("stagedUploads")
        .withIndex("by_status_and_expires_at", (q) => q.eq("status", status).lte("expiresAt", now))
        .take(remaining);
      for (const staged of expiredCandidates) {
        const rawStorageId = staged.rawStorageId;
        const sanitizedStorageId = staged.sanitizedStorageId;
        await ctx.db.delete(convexId(staged));
        expiredStagingRemoved += 1;
        if (rawStorageId && (await reclaimStorageIfUnreferenced(ctx, rawStorageId))) {
          storageObjectsDeleted += 1;
        }
        if (sanitizedStorageId && (await reclaimStorageIfUnreferenced(ctx, sanitizedStorageId))) {
          storageObjectsDeleted += 1;
        }
      }
    }

    // 2. Reclaim soft-deleted or orphaned attachment records whose parent was removed or withdrawn.
    const deletedAttachments = await ctx.db
      .query("feedbackAttachments")
      .withIndex("by_deleted_at", (q) => q.gt("deletedAt", 0))
      .take(batchSize);
    for (const attachment of deletedAttachments) {
      const storageId = attachment.storageId;
      await ctx.db.delete(convexId(attachment));
      orphanedAttachmentsRemoved += 1;
      if (await reclaimStorageIfUnreferenced(ctx, storageId)) {
        storageObjectsDeleted += 1;
      }
    }

    const recentAttachments = await ctx.db
      .query("feedbackAttachments")
      .withIndex("by_board")
      .take(batchSize);
    for (const attachment of recentAttachments) {
      if (attachment.deletedAt !== undefined) continue;
      const item = await ctx.db.get(attachment.feedbackItemId);
      let orphaned = !item || item.visibility === "removed";
      if (!orphaned && attachment.parentKind === "comment") {
        const comment = attachment.commentId ? await ctx.db.get(attachment.commentId) : null;
        if (!comment || comment.visibility === "removed" || comment.withdrawnAt !== undefined) {
          orphaned = true;
        }
      }
      if (!orphaned) continue;
      const storageId = attachment.storageId;
      await ctx.db.delete(convexId(attachment));
      orphanedAttachmentsRemoved += 1;
      if (await reclaimStorageIfUnreferenced(ctx, storageId)) {
        storageObjectsDeleted += 1;
      }
    }

    // 3. Process deferred storage reclaim queue entries.
    const queued = await ctx.db
      .query("storageReclaimQueue")
      .withIndex("by_created_at")
      .take(batchSize);
    for (const entry of queued) {
      await ctx.db.delete(convexId(entry));
      queuedReclaimsProcessed += 1;
      if (await reclaimStorageIfUnreferenced(ctx, entry.storageId)) {
        storageObjectsDeleted += 1;
      }
    }

    // 4. Sweep aged unreferenced `_storage` blobs (for example raw uploads where finalizeUpload was never called).
    const storageCutoffMs = now - COMMUNITY_ATTACHMENT_LIMITS.stagingTtlMs;
    const storageSweep = await sweepUnreferencedStoragePage(ctx, {
      cutoffMs: storageCutoffMs,
      cursor: args.storageCursor ?? null,
      batchSize,
      scheduleNext: args.storageCursor === undefined,
    });
    storageObjectsDeleted += storageSweep.deleted;

    return {
      expiredStagingRemoved,
      orphanedAttachmentsRemoved,
      queuedReclaimsProcessed,
      unreferencedStorageScanned: storageSweep.scanned,
      storageObjectsDeleted,
      nextStorageCursor: storageSweep.nextCursor,
      hasMoreStorage: storageSweep.hasMore,
    };
  },
});

async function resolveActorByAuthUserId(
  ctx: CommunityDbCtx,
  authUserId: string | null | undefined,
): Promise<ResolvedActor> {
  if (!authUserId) {
    return {
      authenticated: false,
      suspended: false,
      emailVerified: false,
      isOwner: false,
      rawIsOwner: false,
      maintainerBoardIds: new Set<string>(),
      rawMaintainerBoardIds: new Set<string>(),
      participant: null,
    };
  }
  const [participant, ownerRoles, grants] = await Promise.all([
    ctx.db
      .query("participants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
      .unique(),
    ctx.db
      .query("installationRoles")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
      .collect(),
    ctx.db
      .query("boardGrants")
      .withIndex("by_auth_user_id", (q) => q.eq("authUserId", authUserId))
      .collect(),
  ]);
  const suspended = participant?.suspendedAt !== undefined;
  const rawIsOwner = ownerRoles.some((entry) => entry.role === "owner");
  const rawMaintainerBoardIds = new Set<string>(
    grants.filter((entry) => entry.role === "maintainer").map((entry) => entry.boardId),
  );
  return {
    authenticated: true,
    authUserId,
    emailVerified: true,
    authName: participant?.displayName ?? null,
    authImage: participant?.avatarUrl ?? null,
    suspended,
    isOwner: suspended ? false : rawIsOwner,
    rawIsOwner,
    maintainerBoardIds: suspended ? new Set<string>() : rawMaintainerBoardIds,
    rawMaintainerBoardIds,
    participant,
  };
}

// Re-checks live parent visibility (board, feedback item, and comment) on every attachment read.
export const resolveAttachmentDelivery = internalQuery({
  args: {
    attachmentId: v.string(),
    viewerAuthUserId: v.optional(v.string()),
  },
  returns: v.union(
    v.null(),
    v.object({
      storageId: v.id("_storage"),
      contentType: attachmentContentTypeValidator,
      filename: v.string(),
      sizeBytes: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const attachmentId = ctx.db.normalizeId("feedbackAttachments", args.attachmentId);
    if (!attachmentId) return null;
    const attachment = await ctx.db.get(attachmentId);
    if (!attachment || attachment.deletedAt !== undefined) return null;

    const [actor, board, item, comment] = await Promise.all([
      resolveActorByAuthUserId(ctx, args.viewerAuthUserId),
      ctx.db.get(attachment.boardId),
      ctx.db.get(attachment.feedbackItemId),
      attachment.parentKind === "comment" && attachment.commentId
        ? ctx.db.get(attachment.commentId)
        : Promise.resolve(undefined),
    ]);
    if (!board || !item) return null;
    if (
      !isAttachmentParentReadable(
        actor,
        board,
        item,
        attachment.parentKind === "comment" ? (comment ?? null) : undefined,
      )
    ) {
      return null;
    }

    return {
      storageId: attachment.storageId,
      contentType: attachment.contentType,
      filename: attachment.filename,
      sizeBytes: attachment.sizeBytes,
    };
  },
});

// Strictly private, owner-bound staged screenshot preview resolution.
export const resolveStagedDelivery = internalQuery({
  args: {
    stagedUploadId: v.string(),
    viewerAuthUserId: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      storageId: v.id("_storage"),
      contentType: attachmentContentTypeValidator,
      filename: v.string(),
      sizeBytes: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const now = Date.now();
    const actor = await resolveActorByAuthUserId(ctx, args.viewerAuthUserId);
    if (!actor.authenticated || actor.suspended) return null;

    const stagedId = ctx.db.normalizeId("stagedUploads", args.stagedUploadId);
    if (!stagedId) return null;
    const staged = await ctx.db.get(stagedId);
    if (!staged) return null;
    if (
      staged.ownerAuthUserId !== actor.authUserId ||
      staged.status !== "ready" ||
      staged.expiresAt <= now ||
      !staged.sanitizedStorageId ||
      !staged.contentType ||
      staged.sizeBytes === undefined
    ) {
      return null;
    }

    return {
      storageId: staged.sanitizedStorageId,
      contentType: staged.contentType,
      filename: staged.filename,
      sizeBytes: staged.sizeBytes,
    };
  },
});

function buildCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin) return {};
  const config = readCommunityAuthConfig();
  if (!config.trustedOrigins.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "Authorization, better-auth-cookie, content-type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    Vary: "Origin",
  };
}

function safeInlineDispositionFilename(filename: string): string {
  const ascii = filename
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\;\r\n]/g, "_")
    .trim();
  return ascii || "screenshot";
}

function responseHeaders(
  request: Request,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "cross-origin",
    ...buildCorsHeaders(request),
    ...extra,
  };
}

async function resolveHttpViewerAuthUserId(
  ctx: Parameters<Parameters<typeof httpAction>[0]>[0],
  request: Request,
): Promise<string | null> {
  try {
    const identity = await ctx.auth.getUserIdentity();
    if (identity?.subject) {
      return identity.subject;
    }
  } catch {
    // Fall through to session cookie resolution.
  }

  const rawCookie = request.headers.get("cookie");
  const crossDomainCookie = request.headers.get("better-auth-cookie");
  if (!rawCookie && !crossDomainCookie) {
    return null;
  }
  try {
    const headers = new Headers(request.headers);
    if (crossDomainCookie && !rawCookie) {
      headers.set("cookie", crossDomainCookie);
    }
    const auth = createAuth(ctx);
    const session = await auth.api.getSession({ headers });
    return session?.user?.id ?? null;
  } catch {
    return null;
  }
}

export const serveAttachmentOptions = httpAction(async (_ctx, request) => {
  return new Response(null, {
    status: 204,
    headers: responseHeaders(request),
  });
});

// Visibility-checked HTTP delivery endpoint for sanitized Community screenshots.
// Streams sanitized bytes directly from Convex File Storage without issuing permanent public URLs.
export const serveAttachment = httpAction(async (ctx, request) => {
  const url = new URL(request.url);
  const prefix = `${COMMUNITY_ATTACHMENTS_BASE_PATH}/`;
  if (!url.pathname.startsWith(prefix)) {
    return new Response("Not found", { status: 404, headers: responseHeaders(request) });
  }
  const rest = url.pathname.slice(prefix.length);
  if (!rest) {
    return new Response("Not found", { status: 404, headers: responseHeaders(request) });
  }

  const viewerAuthUserId = await resolveHttpViewerAuthUserId(ctx, request);

  if (rest.startsWith("staged/")) {
    const rawStagedId = rest.slice("staged/".length);
    if (!rawStagedId || rawStagedId.includes("/")) {
      return new Response("Not found", { status: 404, headers: responseHeaders(request) });
    }
    if (!viewerAuthUserId) {
      return new Response("Unauthorized", { status: 401, headers: responseHeaders(request) });
    }
    let stagedUploadId: string;
    try {
      stagedUploadId = decodeURIComponent(rawStagedId);
    } catch {
      return new Response("Not found", { status: 404, headers: responseHeaders(request) });
    }
    const resolved = await ctx.runQuery(internal.attachments.resolveStagedDelivery, {
      stagedUploadId,
      viewerAuthUserId,
    });
    if (!resolved) {
      return new Response("Not found", { status: 404, headers: responseHeaders(request) });
    }
    const blob = await ctx.storage.get(resolved.storageId);
    if (!blob) {
      return new Response("Not found", { status: 404, headers: responseHeaders(request) });
    }
    return new Response(blob, {
      status: 200,
      headers: responseHeaders(request, {
        "Content-Type": resolved.contentType,
        "Content-Length": String(blob.size),
        "Content-Disposition": `inline; filename="${safeInlineDispositionFilename(resolved.filename)}"`,
      }),
    });
  }

  if (rest.includes("/")) {
    return new Response("Not found", { status: 404, headers: responseHeaders(request) });
  }

  let attachmentId: string;
  try {
    attachmentId = decodeURIComponent(rest);
  } catch {
    return new Response("Not found", { status: 404, headers: responseHeaders(request) });
  }

  const resolved = await ctx.runQuery(internal.attachments.resolveAttachmentDelivery, {
    attachmentId,
    ...(viewerAuthUserId ? { viewerAuthUserId } : {}),
  });
  if (!resolved) {
    return new Response("Not found", { status: 404, headers: responseHeaders(request) });
  }

  const blob = await ctx.storage.get(resolved.storageId);
  if (!blob) {
    return new Response("Not found", { status: 404, headers: responseHeaders(request) });
  }

  return new Response(blob, {
    status: 200,
    headers: responseHeaders(request, {
      "Content-Type": resolved.contentType,
      "Content-Length": String(blob.size),
      "Content-Disposition": `inline; filename="${safeInlineDispositionFilename(resolved.filename)}"`,
    }),
  });
});
