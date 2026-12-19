import { useEffect, useRef, useState } from "react";
import { useAuthToken } from "@convex-dev/auth/react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import { Button } from "@kanvil/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@kanvil/ui/dialog";
import { IconButton } from "@kanvil/ui/icon-button";
import type { PublicAttachment } from "../../convex/exampleContent.ts";
import { formatAttachmentSize, resolveCommunityAttachmentUrl } from "../lib/attachments.ts";

function isAuthorizedAttachmentOrigin(
  src: string,
  convexSiteUrl: string | null | undefined,
): boolean {
  if (typeof window === "undefined") return false;
  try {
    const targetOrigin = new URL(src, window.location.origin).origin;
    const expectedOrigin = convexSiteUrl
      ? new URL(convexSiteUrl, window.location.origin).origin
      : window.location.origin;
    return targetOrigin === expectedOrigin;
  } catch {
    return false;
  }
}

// Public screenshots load directly via <img>; private screenshots (hidden items or unpublished
// boards) fail the anonymous <img> request with 404 and fall back to an authenticated Bearer fetch
// against the configured Convex site origin so owners and maintainers can still view them.
function AttachmentImage({
  src,
  convexSiteUrl,
  alt,
  width,
  height,
  loading,
  className,
}: {
  src: string;
  convexSiteUrl: string | null | undefined;
  alt: string;
  width: number;
  height: number;
  loading?: "lazy" | "eager";
  className?: string;
}) {
  const authToken = useAuthToken();
  const [blobEntry, setBlobEntry] = useState<{
    src: string;
    token: string;
    objectUrl: string;
  } | null>(null);
  const attemptedKeyRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const urlToRevoke = blobEntry?.objectUrl;
    return () => {
      if (urlToRevoke) {
        URL.revokeObjectURL(urlToRevoke);
      }
    };
  }, [blobEntry]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const resolvedBlobUrl =
    blobEntry && blobEntry.src === src && blobEntry.token === authToken
      ? blobEntry.objectUrl
      : null;

  const handleError = () => {
    if (!authToken || resolvedBlobUrl) return;
    if (!isAuthorizedAttachmentOrigin(src, convexSiteUrl)) return;
    const attemptKey = `${src}::${authToken}`;
    if (attemptedKeyRef.current === attemptKey) return;
    attemptedKeyRef.current = attemptKey;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    void (async () => {
      try {
        const response = await fetch(src, {
          headers: { Authorization: `Bearer ${authToken}` },
          signal: controller.signal,
        });
        if (!response.ok || controller.signal.aborted) return;
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        const objectUrl = URL.createObjectURL(blob);
        setBlobEntry({ src, token: authToken, objectUrl });
      } catch {
        // Ignore aborted or failed authenticated fallback fetches.
      }
    })();
  };

  return (
    <img
      src={resolvedBlobUrl ?? src}
      alt={alt}
      width={width}
      height={height}
      loading={loading}
      onError={handleError}
      className={className}
    />
  );
}

export function ScreenshotGallery({
  attachments,
  convexSiteUrl,
  className,
}: {
  attachments: readonly PublicAttachment[] | undefined;
  convexSiteUrl: string | null | undefined;
  className?: string;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const items = attachments ?? [];
  const open = activeIndex !== null && activeIndex >= 0 && activeIndex < items.length;
  const active = open ? items[activeIndex]! : null;
  const activeSrc = active ? resolveCommunityAttachmentUrl(convexSiteUrl, active.url) : null;

  useEffect(() => {
    if (!open || items.length < 2) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setActiveIndex((current) =>
          current === null ? null : (current - 1 + items.length) % items.length,
        );
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setActiveIndex((current) => (current === null ? null : (current + 1) % items.length));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, items.length]);

  if (items.length === 0) return null;

  return (
    <div className={className}>
      <ul className="m-0 flex list-none flex-wrap gap-2.5 p-0">
        {items.map((attachment, index) => {
          const src = resolveCommunityAttachmentUrl(convexSiteUrl, attachment.url);
          if (!src) return null;
          const accessibleLabel = attachment.altText || attachment.filename;
          return (
            <li key={attachment.id} className="max-w-full">
              <Button
                type="button"
                variant="outline"
                aria-label={t("community.attachments.openPreview", { label: accessibleLabel })}
                onClick={() => setActiveIndex(index)}
                className="group block h-auto max-w-full overflow-hidden rounded-md border-border/75 bg-muted/30 p-0 hover:border-primary/50 hover:bg-muted/30 dark:bg-muted/30 dark:hover:bg-muted/30"
              >
                <AttachmentImage
                  src={src}
                  convexSiteUrl={convexSiteUrl}
                  alt={accessibleLabel}
                  width={attachment.width}
                  height={attachment.height}
                  loading="lazy"
                  className="block h-24 w-auto max-w-[180px] object-cover transition-transform duration-150 group-hover:scale-[1.02]"
                />
              </Button>
            </li>
          );
        })}
      </ul>

      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setActiveIndex(null);
        }}
      >
        {active && activeSrc && (
          <DialogContent
            showCloseButton={false}
            className="grid-cols-1 overflow-x-hidden sm:max-w-3xl"
          >
            <DialogHeader className="min-w-0 flex-row items-center justify-between gap-3">
              <DialogTitle className="min-w-0 flex-1 truncate text-sm font-medium">
                {active.altText || active.filename}
              </DialogTitle>
              <div className="flex shrink-0 items-center gap-1">
                {items.length > 1 && (
                  <>
                    <IconButton
                      size="icon-xs"
                      label={t("community.attachments.previous")}
                      onClick={() =>
                        setActiveIndex((current) =>
                          current === null ? 0 : (current - 1 + items.length) % items.length,
                        )
                      }
                    >
                      <ChevronLeft />
                    </IconButton>
                    <IconButton
                      size="icon-xs"
                      label={t("community.attachments.next")}
                      onClick={() =>
                        setActiveIndex((current) =>
                          current === null ? 0 : (current + 1) % items.length,
                        )
                      }
                    >
                      <ChevronRight />
                    </IconButton>
                  </>
                )}
                <IconButton
                  size="icon-xs"
                  label={t("community.attachments.closePreview")}
                  onClick={() => setActiveIndex(null)}
                >
                  <X />
                </IconButton>
              </div>
            </DialogHeader>

            <div className="flex min-w-0 flex-col items-center gap-3">
              <AttachmentImage
                src={activeSrc}
                convexSiteUrl={convexSiteUrl}
                alt={active.altText || active.filename}
                width={active.width}
                height={active.height}
                className="h-auto max-h-[70vh] w-auto max-w-full rounded-md border border-border/60 bg-muted/20 object-contain"
              />
              <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">{active.filename}</span>
                <span className="shrink-0 tabular-nums">
                  {formatNumber(active.width)}×{formatNumber(active.height)} ·{" "}
                  {formatAttachmentSize(active.sizeBytes)}
                </span>
              </div>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
