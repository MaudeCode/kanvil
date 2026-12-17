import { useEffect, useRef, type ChangeEvent, type Dispatch, type SetStateAction } from "react";
import { ImagePlus, RotateCw, X } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Spinner } from "@kanvil/ui/spinner";
import type { AttachmentParentKind } from "../../convex/exampleContent.ts";
import { COMMUNITY_ATTACHMENT_LIMITS } from "../../convex/policy.ts";
import {
  formatAttachmentSize,
  reconcileInterruptedAttachmentDrafts,
  revokeAttachmentPreviewUrls,
  uploadBytesWithProgress,
  validateClientImageFile,
  type AttachmentUploadController,
  type StagedAttachmentDraft,
} from "../lib/attachments.ts";
import { extractCommunityError, formatCommunityError } from "../lib/auth-client.ts";

function createLocalAttachmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createPreviewObjectUrl(file: File): string | null {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }
  try {
    return URL.createObjectURL(file);
  } catch {
    return null;
  }
}

function formatUploadError(error: unknown): string {
  const extracted = extractCommunityError(error);
  const code = extracted.code.trim().toLowerCase();
  if (
    code === "file_too_large" ||
    code === "unsupported_image_format" ||
    code === "invalid_image" ||
    code === "active_content_rejected" ||
    code === "attachment_limit_reached" ||
    code === "attachment_quota_exceeded" ||
    code === "rate_limited" ||
    code === "participation_disabled" ||
    code === "account_suspended" ||
    code === "unauthenticated" ||
    code === "forbidden" ||
    code === "unsupported_markup" ||
    code === "conflict"
  ) {
    return formatCommunityError(error);
  }
  return t("community.attachments.error.uploadFailed");
}

export function ScreenshotUploader({
  boardId,
  targetKind,
  items,
  setItems,
  uploader,
  disabled = false,
  maxCount = targetKind === "submission"
    ? COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerSubmission
    : COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerComment,
  onMutated,
}: {
  boardId: string;
  targetKind: AttachmentParentKind;
  items: readonly StagedAttachmentDraft[];
  setItems: Dispatch<SetStateAction<readonly StagedAttachmentDraft[]>>;
  uploader?: AttachmentUploadController | undefined;
  disabled?: boolean;
  maxCount?: number;
  onMutated?: () => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const mountedRef = useRef(true);
  const setItemsRef = useRef(setItems);

  useEffect(() => {
    setItemsRef.current = setItems;
  }, [setItems]);

  useEffect(() => {
    mountedRef.current = true;
    const controllers = controllersRef.current;
    return () => {
      mountedRef.current = false;
      const abortedIds = new Set<string>();
      for (const [localId, controller] of controllers.entries()) {
        abortedIds.add(localId);
        controller.abort();
      }
      controllers.clear();
      // Reconcile any in-flight uploads into retryable error state so retained parent drafts
      // (for example when a dialog closes mid-upload) never stay stuck in uploading/processing.
      if (abortedIds.size > 0) {
        const message = t("community.attachments.error.uploadFailed");
        setItemsRef.current((current) =>
          reconcileInterruptedAttachmentDrafts(current, abortedIds, message),
        );
      }
    };
  }, []);

  const patchItem = (
    localId: string,
    updater: (current: StagedAttachmentDraft) => StagedAttachmentDraft,
  ) => {
    if (!mountedRef.current) return;
    setItems((current) =>
      current.map((entry) => (entry.localId === localId ? updater(entry) : entry)),
    );
  };

  const runUpload = async (draft: StagedAttachmentDraft) => {
    if (!uploader) {
      patchItem(draft.localId, (entry) => ({
        ...entry,
        status: "error",
        progress: 0,
        error: t("community.attachments.error.uploadFailed"),
      }));
      return;
    }

    const validation = validateClientImageFile(draft.file);
    if (!validation.ok) {
      patchItem(draft.localId, (entry) => ({
        ...entry,
        status: "error",
        progress: 0,
        error: validation.message,
      }));
      return;
    }

    const abortController = new AbortController();
    controllersRef.current.set(draft.localId, abortController);
    let stagedUploadId: string | undefined;

    try {
      const began = await uploader.beginUpload({
        boardId,
        targetKind,
        filename: draft.filename,
        contentType: validation.contentType,
        sizeBytes: draft.file.size,
        ...(draft.altText.trim() ? { altText: draft.altText.trim() } : {}),
      });
      const currentStagedId = began.stagedUploadId;
      stagedUploadId = currentStagedId;

      if (abortController.signal.aborted) {
        void uploader.discardUpload({ stagedUploadId: currentStagedId }).catch(() => {});
        return;
      }

      patchItem(draft.localId, (entry) => ({
        ...entry,
        stagedUploadId: currentStagedId,
        status: "uploading",
        progress: 5,
      }));

      const uploadFn = uploader.uploadBytes ?? uploadBytesWithProgress;
      const uploaded = await uploadFn(began.uploadUrl, draft.file, {
        signal: abortController.signal,
        onProgress: (percent) => {
          patchItem(draft.localId, (entry) =>
            entry.status === "uploading" ? { ...entry, progress: percent } : entry,
          );
        },
      });

      if (abortController.signal.aborted) {
        void uploader.discardUpload({ stagedUploadId }).catch(() => {});
        return;
      }

      patchItem(draft.localId, (entry) => ({
        ...entry,
        status: "processing",
        progress: 95,
      }));

      const finalized = await uploader.finalizeUpload({
        stagedUploadId,
        rawStorageId: uploaded.storageId,
        claimedContentType: validation.contentType,
        ...(draft.altText.trim() ? { altText: draft.altText.trim() } : {}),
      });

      if (abortController.signal.aborted) {
        void uploader.discardUpload({ stagedUploadId: finalized.id }).catch(() => {});
        return;
      }

      patchItem(draft.localId, (entry) => {
        const next: StagedAttachmentDraft = {
          localId: entry.localId,
          file: entry.file,
          filename: finalized.filename,
          previewObjectUrl: entry.previewObjectUrl,
          status: "ready",
          progress: 100,
          altText: entry.altText || finalized.altText,
          stagedUploadId: finalized.id,
          contentType: finalized.contentType,
          width: finalized.width,
          height: finalized.height,
          sizeBytes: finalized.sizeBytes,
        };
        return next;
      });
      onMutated?.();
    } catch (error) {
      if (abortController.signal.aborted) return;
      if (stagedUploadId) {
        void uploader.discardUpload({ stagedUploadId }).catch(() => {});
      }
      const errorMessage = formatUploadError(error);
      patchItem(draft.localId, (entry) => ({
        localId: entry.localId,
        file: entry.file,
        filename: entry.filename,
        previewObjectUrl: entry.previewObjectUrl,
        status: "error",
        progress: 0,
        altText: entry.altText,
        error: errorMessage,
      }));
    } finally {
      if (controllersRef.current.get(draft.localId) === abortController) {
        controllersRef.current.delete(draft.localId);
      }
    }
  };

  const handleFilesSelected = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    if (selected.length === 0) return;

    const remaining = Math.max(0, maxCount - items.length);
    const acceptedFiles = selected.slice(0, remaining);
    if (acceptedFiles.length === 0) return;

    const newDrafts: StagedAttachmentDraft[] = acceptedFiles.map((file) => {
      const previewObjectUrl = createPreviewObjectUrl(file);
      return {
        localId: createLocalAttachmentId(),
        file,
        filename: file.name || "screenshot.png",
        previewObjectUrl,
        status: "uploading",
        progress: 0,
        altText: "",
      };
    });

    setItems((current) => [...current, ...newDrafts]);
    onMutated?.();
    for (const draft of newDrafts) {
      void runUpload(draft);
    }
  };

  const handleRetry = (item: StagedAttachmentDraft) => {
    if (disabled) return;
    const retried: StagedAttachmentDraft = {
      localId: item.localId,
      file: item.file,
      filename: item.filename,
      previewObjectUrl: item.previewObjectUrl,
      status: "uploading",
      progress: 0,
      altText: item.altText,
    };
    patchItem(item.localId, () => retried);
    void runUpload(retried);
  };

  const handleRemove = (item: StagedAttachmentDraft) => {
    const activeController = controllersRef.current.get(item.localId);
    if (activeController) {
      activeController.abort();
      controllersRef.current.delete(item.localId);
    }
    if (item.stagedUploadId && uploader) {
      void uploader.discardUpload({ stagedUploadId: item.stagedUploadId }).catch(() => {});
    }
    revokeAttachmentPreviewUrls([item]);
    setItems((current) => current.filter((entry) => entry.localId !== item.localId));
    onMutated?.();
  };

  const handleAltTextChange = (localId: string, nextAltText: string) => {
    patchItem(localId, (entry) => ({
      ...entry,
      altText: nextAltText,
    }));
    onMutated?.();
  };

  const atLimit = items.length >= maxCount;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          aria-label={t("community.attachments.attach")}
          className="sr-only"
          disabled={disabled || atLimit}
          onChange={handleFilesSelected}
        />
        <IconButton
          size="icon-sm"
          label={t("community.attachments.attach")}
          disabled={disabled || atLimit}
          onClick={() => fileInputRef.current?.click()}
        >
          <ImagePlus />
        </IconButton>
        {items.length > 0 && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {t("community.attachments.attachCount", {
              count: items.length,
              max: maxCount,
            })}
          </span>
        )}
      </div>

      {items.length > 0 && (
        <ul className="m-0 flex list-none flex-col divide-y divide-border/60 border-t border-border/60 p-0">
          {items.map((item) => (
            <li key={item.localId} className="flex items-start gap-3 py-2.5">
              <div className="size-12 shrink-0 overflow-hidden rounded-md border border-border/70 bg-muted/40">
                {item.previewObjectUrl ? (
                  <img
                    src={item.previewObjectUrl}
                    alt={item.altText || item.filename}
                    className="size-full object-cover"
                  />
                ) : (
                  <div className="flex size-full items-center justify-center text-muted-foreground">
                    <ImagePlus className="size-4" aria-hidden="true" />
                  </div>
                )}
              </div>

              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-xs font-medium text-foreground">
                      {item.filename}
                    </span>
                    {item.status === "ready" && item.sizeBytes !== undefined && (
                      <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                        {formatAttachmentSize(item.sizeBytes)}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {item.status === "error" && (
                      <IconButton
                        size="icon-xs"
                        label={t("community.attachments.retry", { filename: item.filename })}
                        disabled={disabled}
                        onClick={() => handleRetry(item)}
                      >
                        <RotateCw />
                      </IconButton>
                    )}
                    <IconButton
                      size="icon-xs"
                      label={t("community.attachments.remove", { filename: item.filename })}
                      disabled={disabled}
                      onClick={() => handleRemove(item)}
                    >
                      <X />
                    </IconButton>
                  </div>
                </div>

                {item.status === "uploading" && (
                  <div className="flex flex-col gap-1">
                    <div
                      role="progressbar"
                      aria-label={t("community.attachments.uploading", {
                        percent: item.progress,
                      })}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={item.progress}
                      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                    >
                      <div
                        className="h-full bg-primary transition-all duration-150"
                        style={{ width: `${Math.max(4, item.progress)}%` }}
                      />
                    </div>
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      {t("community.attachments.uploading", { percent: item.progress })}
                    </span>
                  </div>
                )}

                {item.status === "processing" && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="flex items-center gap-1.5 text-[11px] text-muted-foreground"
                  >
                    <Spinner className="size-3" />
                    <span>{t("community.attachments.sanitizing")}</span>
                  </div>
                )}

                {item.status === "error" && item.error && (
                  <p role="alert" className="m-0 text-xs text-destructive">
                    {item.error}
                  </p>
                )}

                {item.status === "ready" && (
                  <Input
                    type="text"
                    value={item.altText}
                    disabled={disabled}
                    maxLength={COMMUNITY_ATTACHMENT_LIMITS.maxAltTextLength}
                    aria-label={t("community.attachments.altTextLabel", {
                      filename: item.filename,
                    })}
                    placeholder={t("community.attachments.altTextPlaceholder")}
                    onChange={(event) => handleAltTextChange(item.localId, event.target.value)}
                    className="h-7 text-xs"
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
