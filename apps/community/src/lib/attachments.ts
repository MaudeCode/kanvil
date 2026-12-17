import { z } from "zod";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import type { AttachmentContentType, AttachmentParentKind } from "../../convex/exampleContent.ts";
import {
  COMMUNITY_ATTACHMENTS_BASE_PATH,
  COMMUNITY_ATTACHMENT_LIMITS,
  isAllowedAttachmentContentType,
} from "../../convex/policy.ts";

export interface StagedAttachmentDraft {
  readonly localId: string;
  readonly file: File;
  readonly filename: string;
  readonly previewObjectUrl: string | null;
  readonly status: "uploading" | "processing" | "ready" | "error";
  readonly progress: number;
  readonly altText: string;
  readonly stagedUploadId?: string;
  readonly contentType?: AttachmentContentType;
  readonly width?: number;
  readonly height?: number;
  readonly sizeBytes?: number;
  readonly error?: string;
}

export interface AttachmentUploadController {
  readonly beginUpload: (input: {
    boardId: string;
    targetKind: AttachmentParentKind;
    filename: string;
    contentType: string;
    sizeBytes: number;
    altText?: string;
  }) => Promise<{
    stagedUploadId: string;
    uploadUrl: string;
    expiresAt: number;
    maxFileBytes: number;
    maxDimensionPx: number;
  }>;
  readonly finalizeUpload: (input: {
    stagedUploadId: string;
    rawStorageId: string;
    claimedContentType: string;
    altText?: string;
  }) => Promise<{
    id: string;
    filename: string;
    altText: string;
    contentType: AttachmentContentType;
    width: number;
    height: number;
    sizeBytes: number;
    expiresAt: number;
    previewUrl: string;
  }>;
  readonly discardUpload: (input: { stagedUploadId: string }) => Promise<{ discarded: boolean }>;
  readonly uploadBytes?: (
    uploadUrl: string,
    file: File,
    options: { onProgress: (percent: number) => void; signal: AbortSignal },
  ) => Promise<{ storageId: string }>;
}

const storageUploadResponseSchema = z.object({
  storageId: z.string().min(1),
});

export function inferClientImageContentType(file: Pick<File, "type" | "name">): string {
  const explicit = file.type.trim().toLowerCase();
  if (explicit) return explicit;
  const lower = file.name.trim().toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return "";
}

export function validateClientImageFile(
  file: Pick<File, "type" | "name" | "size">,
):
  | { readonly ok: true; readonly contentType: AttachmentContentType }
  | { readonly ok: false; readonly message: string } {
  const contentType = inferClientImageContentType(file);
  if (!isAllowedAttachmentContentType(contentType)) {
    return {
      ok: false,
      message: t("community.attachments.error.unsupportedFormat"),
    };
  }
  if (!Number.isFinite(file.size) || file.size < 1) {
    return {
      ok: false,
      message: t("community.attachments.error.invalidImage"),
    };
  }
  if (file.size > COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes) {
    return {
      ok: false,
      message: t("community.attachments.error.tooLarge", {
        maxMb: Math.round(COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes / (1024 * 1024)),
      }),
    };
  }
  return { ok: true, contentType };
}

export function resolveCommunityAttachmentUrl(
  convexSiteUrl: string | null | undefined,
  attachmentPath: string,
): string | null {
  const trimmed = attachmentPath.trim();
  if (!trimmed.startsWith(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/`)) {
    return null;
  }
  if (trimmed.includes("..") || trimmed.includes("\\")) {
    return null;
  }
  if (!convexSiteUrl) {
    return trimmed;
  }
  const base = convexSiteUrl.replace(/\/+$/, "");
  return `${base}${trimmed}`;
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${formatNumber(bytes)} B`;
  if (bytes < 1024 * 1024) {
    return `${formatNumber(Math.max(1, Math.round(bytes / 1024)))} KB`;
  }
  const mb = Math.round((bytes / (1024 * 1024)) * 10) / 10;
  return `${formatNumber(mb)} MB`;
}

export function uploadBytesWithProgress(
  uploadUrl: string,
  file: File,
  options: {
    readonly onProgress: (percent: number) => void;
    readonly signal: AbortSignal;
  },
): Promise<{ readonly storageId: string }> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new DOMException("Upload aborted", "AbortError"));
      return;
    }

    const xhr = new XMLHttpRequest();
    const onAbort = () => {
      xhr.abort();
      reject(new DOMException("Upload aborted", "AbortError"));
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    xhr.open("POST", uploadUrl, true);
    const contentType = inferClientImageContentType(file) || "application/octet-stream";
    xhr.setRequestHeader("Content-Type", contentType);

    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) {
        const percent = Math.max(1, Math.min(90, Math.round((event.loaded / event.total) * 90)));
        options.onProgress(percent);
      }
    });

    xhr.addEventListener("load", () => {
      options.signal.removeEventListener("abort", onAbort);
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(`Upload failed with HTTP ${xhr.status}`));
        return;
      }
      try {
        const parsed = storageUploadResponseSchema.parse(JSON.parse(xhr.responseText));
        options.onProgress(95);
        resolve(parsed);
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Invalid upload response"));
      }
    });

    xhr.addEventListener("error", () => {
      options.signal.removeEventListener("abort", onAbort);
      reject(new Error("Upload network error"));
    });

    xhr.send(file);
  });
}

export function revokeAttachmentPreviewUrls(items: readonly StagedAttachmentDraft[]): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const item of items) {
    if (item.previewObjectUrl) {
      URL.revokeObjectURL(item.previewObjectUrl);
    }
  }
}

export function reconcileInterruptedAttachmentDrafts(
  items: readonly StagedAttachmentDraft[],
  abortedIds: ReadonlySet<string>,
  interruptedMessage: string,
): readonly StagedAttachmentDraft[] {
  let changed = false;
  const next = items.map((entry): StagedAttachmentDraft => {
    if (
      !abortedIds.has(entry.localId) &&
      entry.status !== "uploading" &&
      entry.status !== "processing"
    ) {
      return entry;
    }
    changed = true;
    return {
      localId: entry.localId,
      file: entry.file,
      filename: entry.filename,
      previewObjectUrl: entry.previewObjectUrl,
      status: "error",
      progress: 0,
      altText: entry.altText,
      error: interruptedMessage,
    };
  });
  return changed ? next : items;
}

export function extractReadyAttachmentBindings(
  items: readonly StagedAttachmentDraft[],
): { readonly stagedUploadId: string; readonly altText: string }[] {
  const result: { stagedUploadId: string; altText: string }[] = [];
  for (const item of items) {
    if (item.status === "ready" && item.stagedUploadId) {
      result.push({
        stagedUploadId: item.stagedUploadId,
        altText: item.altText.trim(),
      });
    }
  }
  return result;
}
