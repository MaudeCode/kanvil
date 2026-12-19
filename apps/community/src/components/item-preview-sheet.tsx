import { useRef } from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useQuery } from "convex/react";
import { ArrowUpRight, ChevronDown, ChevronUp, MessageSquare, X } from "lucide-react";
import { formatDate, formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { IconButton } from "@kanvil/ui/icon-button";
import { Kbd } from "@kanvil/ui/kbd";
import { PublicMarkdown } from "@kanvil/ui/public-markdown";
import { Separator } from "@kanvil/ui/separator";
import { Spinner } from "@kanvil/ui/spinner";
import { api } from "../../convex/_generated/api";
import type { BoardVotingMode, FeedbackItem, ViewerVote } from "../../convex/exampleContent.ts";
import { itemPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { useShortcut } from "../lib/shortcuts.ts";
import { ScreenshotGallery } from "./screenshot-gallery.tsx";
import { AuthorMark, KindBadge, StatusPill, VotePill } from "./status-badge.tsx";

export function ItemPreviewSheet({
  item,
  boardSlug,
  configured,
  votingMode,
  convexSiteUrl,
  busyVote,
  canStepPrev,
  canStepNext,
  onStepPrev,
  onStepNext,
  onVote,
  onOpenFull,
  onClose,
}: {
  item: FeedbackItem | null;
  boardSlug: string;
  configured: boolean;
  votingMode: BoardVotingMode;
  convexSiteUrl?: string | null | undefined;
  busyVote: boolean;
  canStepPrev: boolean;
  canStepNext: boolean;
  onStepPrev: () => void;
  onStepNext: () => void;
  onVote: (item: FeedbackItem, direction: ViewerVote) => void;
  onOpenFull: (path: string) => void;
  onClose: () => void;
}) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const href = item ? itemPath(boardSlug, item.slug) : "#";
  const shouldHandlePreviewShortcut = (event: KeyboardEvent): boolean => {
    if (!(event.target instanceof HTMLElement)) return true;
    const dialog = event.target.closest('[role="dialog"], [role="alertdialog"]');
    return !dialog || !popupRef.current || dialog === popupRef.current;
  };

  useShortcut({
    key: "j",
    enabled: item !== null && canStepNext,
    allowInOverlay: true,
    shouldHandle: shouldHandlePreviewShortcut,
    onTrigger: () => {
      onStepNext();
    },
  });

  useShortcut({
    key: "k",
    enabled: item !== null && canStepPrev,
    allowInOverlay: true,
    shouldHandle: shouldHandlePreviewShortcut,
    onTrigger: () => {
      onStepPrev();
    },
  });

  useShortcut({
    key: "Enter",
    enabled: item !== null,
    allowInOverlay: true,
    shouldHandle: shouldHandlePreviewShortcut,
    onTrigger: () => {
      onOpenFull(href);
    },
  });
  const liveCommentsPage = useQuery(
    api.comments.list,
    configured && item ? { boardSlug, itemSlug: item.slug, limit: 10 } : "skip",
  );
  const loadingComments = configured && item !== null && liveCommentsPage === undefined;
  const visibleComments = configured
    ? (liveCommentsPage?.comments ?? [])
        .filter(
          (c): c is typeof c & { authorName: string; body: string } =>
            !c.withdrawn && typeof c.authorName === "string" && typeof c.body === "string",
        )
        .map((c) => ({
          id: c.id,
          authorName: c.authorName,
          authorRole: c.authorRole,
          body: c.body,
          createdAt: c.createdAt,
        }))
    : (item?.comments ?? []);
  const totalCommentCount = liveCommentsPage?.commentCount ?? item?.commentCount ?? 0;

  return (
    <DialogPrimitive.Root
      open={item !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/20 backdrop-blur-[2px] duration-150 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <DialogPrimitive.Popup
          ref={popupRef}
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-xl flex-col border-l border-border/80 bg-background text-foreground shadow-overlay outline-none duration-150 data-open:animate-in data-open:slide-in-from-right data-closed:animate-out data-closed:slide-out-to-right"
        >
          {item && (
            <>
              <div className="flex items-center justify-between gap-2 border-b border-border/70 px-5 py-3">
                <div className="flex items-center gap-1">
                  <IconButton
                    size="icon-xs"
                    label={t("shell.search.previous")}
                    disabled={!canStepPrev}
                    onClick={onStepPrev}
                  >
                    <ChevronUp />
                  </IconButton>
                  <IconButton
                    size="icon-xs"
                    label={t("shell.search.next")}
                    disabled={!canStepNext}
                    onClick={onStepNext}
                  >
                    <ChevronDown />
                  </IconButton>
                  <span className="ml-1.5 hidden items-center gap-1 text-[11px] text-muted-foreground sm:inline-flex">
                    <Kbd>J</Kbd>
                    <Kbd>K</Kbd>
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <a
                    href={href}
                    onClick={(event) => {
                      if (isPlainLeftClick(event)) {
                        event.preventDefault();
                        onOpenFull(href);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <span>{t("community.detail.discussion")}</span>
                    <ArrowUpRight className="size-3.5" aria-hidden="true" />
                  </a>
                  <IconButton size="icon-xs" label={t("shell.primitive.close")} onClick={onClose}>
                    <X />
                  </IconButton>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto px-6 py-6">
                <div className="flex items-start gap-4">
                  {votingMode !== "disabled" && (
                    <VotePill
                      title={item.title}
                      kind={item.kind}
                      votingMode={votingMode}
                      netScore={item.netScore}
                      affectedCount={item.affectedCount}
                      viewerVote={item.viewerVote}
                      busy={busyVote}
                      onVote={(direction) => onVote(item, direction)}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <DialogPrimitive.Title
                      dir="auto"
                      className="m-0 text-lg leading-snug font-semibold tracking-[-0.02em] text-foreground"
                    >
                      {item.title}
                    </DialogPrimitive.Title>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <StatusPill status={item.status} />
                      <KindBadge kind={item.kind} />
                      <span aria-hidden="true" className="text-border">
                        ·
                      </span>
                      <span className="font-medium text-foreground/80">{item.category}</span>
                      {item.releaseTag && (
                        <>
                          <span aria-hidden="true" className="text-border">
                            ·
                          </span>
                          <span className="rounded-full bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-primary">
                            {item.releaseTag}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <AuthorMark name={item.authorName} />
                      <span aria-hidden="true" className="text-border">
                        ·
                      </span>
                      <time dateTime={new Date(item.createdAt).toISOString()}>
                        {formatDate(item.createdAt, { dateStyle: "medium" })}
                      </time>
                    </div>
                  </div>
                </div>

                <PublicMarkdown className="mt-5 text-[14.5px] leading-relaxed text-foreground/90">
                  {item.summary}
                </PublicMarkdown>

                <ScreenshotGallery
                  attachments={item.attachments}
                  convexSiteUrl={convexSiteUrl}
                  className="mt-4"
                />

                <Separator className="my-6" />

                <div className="flex flex-col gap-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                      {t("community.detail.discussion")}
                    </span>
                    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                      <MessageSquare className="size-3.5 opacity-75" aria-hidden="true" />
                      <span>{formatNumber(totalCommentCount)}</span>
                    </span>
                  </div>

                  {loadingComments ? (
                    <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                      <Spinner className="size-3.5" />
                      <span>{t("community.state.loading")}</span>
                    </div>
                  ) : visibleComments.length > 0 ? (
                    <ol className="m-0 list-none divide-y divide-border/60 p-0">
                      {visibleComments.map((comment) => {
                        const isTeam = comment.authorRole === "team";
                        return (
                          <li key={comment.id} className="py-4 first:pt-0">
                            <div
                              className={
                                isTeam
                                  ? "rounded-r-md border-l-2 border-primary/55 bg-primary/[0.03] py-1 pr-2 pl-3"
                                  : undefined
                              }
                            >
                              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                                <AuthorMark name={comment.authorName} />
                                {isTeam && (
                                  <span className="inline-flex items-center rounded-full bg-primary/12 px-2 py-0.5 text-[10.5px] font-semibold text-primary">
                                    {t("community.detail.team")}
                                  </span>
                                )}
                                <span aria-hidden="true" className="text-border">
                                  ·
                                </span>
                                <span>{formatRelativeTime(comment.createdAt)}</span>
                              </div>
                              <PublicMarkdown className="mt-2 text-[13.5px] leading-relaxed text-foreground/90">
                                {comment.body}
                              </PublicMarkdown>
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  ) : (
                    <p className="m-0 text-xs text-muted-foreground">
                      {t("community.detail.emptyDiscussion")}
                    </p>
                  )}
                </div>
              </div>
            </>
          )}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
