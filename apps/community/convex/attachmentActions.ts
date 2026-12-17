"use node";

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action } from "./_generated/server";
import { attachmentContentTypeValidator, type AttachmentContentType } from "./exampleContent";
import { sanitizeUploadedImageBytes } from "./imageSanitizer";
import { communityError } from "./policy";

export const stagedUploadSummaryValidator = v.object({
  id: v.string(),
  filename: v.string(),
  altText: v.string(),
  contentType: attachmentContentTypeValidator,
  width: v.number(),
  height: v.number(),
  sizeBytes: v.number(),
  expiresAt: v.number(),
  previewUrl: v.string(),
});

export interface StagedUploadSummary {
  readonly id: string;
  readonly filename: string;
  readonly altText: string;
  readonly contentType: AttachmentContentType;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly expiresAt: number;
  readonly previewUrl: string;
}

// Validates, fully decodes, strips metadata via pixel re-encoding, stores sanitized bytes
// in Convex File Storage, and immediately removes the raw unsanitized upload.
export const finalizeUpload = action({
  args: {
    stagedUploadId: v.string(),
    rawStorageId: v.string(),
    claimedContentType: v.string(),
    altText: v.optional(v.string()),
  },
  returns: stagedUploadSummaryValidator,
  handler: async (ctx, args): Promise<StagedUploadSummary> => {
    const prepared = await ctx.runMutation(internal.attachments.prepareFinalization, {
      stagedUploadId: args.stagedUploadId,
      rawStorageId: args.rawStorageId,
    });
    if (!prepared.ok) {
      throw communityError(
        prepared.errorCode,
        prepared.errorMessage,
        prepared.field ? { field: prepared.field } : {},
      );
    }

    const cleanupFailure = async () => {
      try {
        await ctx.runMutation(internal.attachments.failFinalization, {
          stagedUploadId: args.stagedUploadId,
          rawStorageId: prepared.rawStorageId,
        });
      } catch {
        // Best-effort cleanup if staging row already expired or was discarded.
      }
    };

    const rawBlob = await ctx.storage.get(prepared.rawStorageId);
    if (!rawBlob) {
      await cleanupFailure();
      throw communityError("invalid_image", "Uploaded screenshot bytes could not be found.", {
        field: "file",
      });
    }

    const rawBytes = new Uint8Array(await rawBlob.arrayBuffer());
    let sanitized;
    try {
      sanitized = await sanitizeUploadedImageBytes(rawBytes, args.claimedContentType);
    } catch (error) {
      await cleanupFailure();
      throw error;
    }

    const sanitizedBuffer = new ArrayBuffer(sanitized.bytes.byteLength);
    new Uint8Array(sanitizedBuffer).set(sanitized.bytes);
    const sanitizedBlob = new Blob([sanitizedBuffer], { type: sanitized.contentType });
    const sanitizedStorageId = await ctx.storage.store(sanitizedBlob);

    try {
      const completed: StagedUploadSummary = await ctx.runMutation(
        internal.attachments.completeFinalization,
        {
          stagedUploadId: args.stagedUploadId,
          rawStorageId: prepared.rawStorageId,
          sanitizedStorageId,
          contentType: sanitized.contentType,
          width: sanitized.width,
          height: sanitized.height,
          sizeBytes: sanitized.sizeBytes,
          sha256: sanitized.sha256,
          ...(args.altText !== undefined ? { altText: args.altText } : {}),
        },
      );
      return completed;
    } catch (error) {
      try {
        await ctx.runMutation(internal.attachments.reclaimAbandonedStorage, {
          storageId: sanitizedStorageId,
          reason: "finalize_commit_failed",
        });
      } catch {
        // Reclaim sweep will still clean up if immediate deletion fails.
      }
      await cleanupFailure();
      throw error;
    }
  },
});
