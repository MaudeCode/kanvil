import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@kanvil/ui/dialog";
import { IconButton } from "@kanvil/ui/icon-button";
import type { PublicAttachment } from "../../convex/exampleContent.ts";
import { formatAttachmentSize, resolveCommunityAttachmentUrl } from "../lib/attachments.ts";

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
              <button
                type="button"
                aria-label={t("community.attachments.openPreview", { label: accessibleLabel })}
                onClick={() => setActiveIndex(index)}
                className="group block max-w-full overflow-hidden rounded-md border border-border/75 bg-muted/30 transition-colors outline-none hover:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                <img
                  src={src}
                  alt={accessibleLabel}
                  width={attachment.width}
                  height={attachment.height}
                  loading="lazy"
                  className="block h-24 w-auto max-w-[180px] object-cover transition-transform duration-150 group-hover:scale-[1.02]"
                />
              </button>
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
              <img
                src={activeSrc}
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
