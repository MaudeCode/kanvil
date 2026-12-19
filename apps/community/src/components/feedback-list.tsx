import { useEffect, useState } from "react";
import {
  AlertCircle,
  ArrowDownWideNarrow,
  Clock,
  Flame,
  GitMerge,
  Image as ImageIcon,
  Inbox,
  Lock,
  MessageSquare,
  PanelRightOpen,
  Plus,
  X,
} from "lucide-react";
import { formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@kanvil/ui/dropdown-menu";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import type {
  BoardVotingMode,
  FeedbackItem,
  FeedbackSort,
  ViewerVote,
} from "../../convex/exampleContent.ts";
import {
  collectBoardCategories,
  feedbackSorts,
  filterFeedbackItems,
  itemPath,
  type BoardFilterState,
} from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { useShortcut } from "../lib/shortcuts.ts";
import {
  BoardActiveFilterChips,
  BoardFilterPopover,
  hasActiveBoardFilters,
} from "./board-filter-controls.tsx";
import { AuthorMark, KindBadge, StatusPill, VotePill } from "./status-badge.tsx";

const isFeedbackSort = (value: string): value is FeedbackSort =>
  feedbackSorts.some((candidate) => candidate === value);

function SortIcon({ sort }: { sort: FeedbackSort }) {
  if (sort === "top") return <ArrowDownWideNarrow />;
  if (sort === "trending") return <Flame />;
  return <Clock />;
}

export function FeedbackListView({
  boardSlug,
  boardSummary,
  configuredCategories,
  items,
  votingMode = "positive",
  serverFiltered = false,
  submissionsClosed = false,
  onRequestSubmit,
  filter,
  busyVoteItemId,
  voteError,
  onDismissVoteError,
  onChangeFilter,
  onVote,
  onPreviewItem,
  onNavigate,
}: {
  boardSlug: string;
  boardSummary?: string | undefined;
  configuredCategories?: readonly string[] | undefined;
  items: readonly FeedbackItem[];
  votingMode?: BoardVotingMode;
  serverFiltered?: boolean;
  submissionsClosed?: boolean;
  onRequestSubmit?: (() => void) | undefined;
  filter: BoardFilterState;
  busyVoteItemId?: string | null;
  voteError?: string | null;
  onDismissVoteError?: (() => void) | undefined;
  onChangeFilter: (next: BoardFilterState) => void;
  onVote: (item: FeedbackItem, direction: ViewerVote) => void;
  onPreviewItem?: ((item: FeedbackItem) => void) | undefined;
  onNavigate: (path: string) => void;
}) {
  const categories = collectBoardCategories(configuredCategories, items);
  const visibleItems = serverFiltered ? items : filterFeedbackItems(items, filter);
  const hasActiveFilters = hasActiveBoardFilters(filter);
  const showVoteControls = votingMode !== "disabled";

  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);

  const highlightedIndex = highlightedId
    ? visibleItems.findIndex((item) => item.id === highlightedId)
    : -1;
  const activeHighlighted = highlightedIndex >= 0 ? visibleItems[highlightedIndex] : undefined;

  useEffect(() => {
    if (!highlightedId) return;
    const el = document.querySelector<HTMLElement>(
      `[data-feedback-row="${CSS.escape(highlightedId)}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [highlightedId]);

  useShortcut({
    key: "j",
    enabled: visibleItems.length > 0,
    onTrigger: () => {
      const nextIdx = highlightedIndex < 0 ? 0 : (highlightedIndex + 1) % visibleItems.length;
      const target = visibleItems[nextIdx];
      if (target) setHighlightedId(target.id);
    },
  });

  useShortcut({
    key: "k",
    enabled: visibleItems.length > 0,
    onTrigger: () => {
      const prevIdx = highlightedIndex <= 0 ? visibleItems.length - 1 : highlightedIndex - 1;
      const target = visibleItems[prevIdx];
      if (target) setHighlightedId(target.id);
    },
  });

  useShortcut({
    key: "Enter",
    enabled: Boolean(activeHighlighted),
    onTrigger: () => {
      if (activeHighlighted) {
        onNavigate(itemPath(boardSlug, activeHighlighted.slug));
      }
    },
  });

  useShortcut({
    key: " ",
    enabled: Boolean(activeHighlighted && onPreviewItem),
    onTrigger: () => {
      if (activeHighlighted && onPreviewItem) {
        onPreviewItem(activeHighlighted);
      }
    },
  });

  useShortcut({
    key: "c",
    enabled: Boolean(onRequestSubmit),
    onTrigger: () => {
      onRequestSubmit?.();
    },
  });

  useShortcut({
    key: "/",
    onTrigger: () => {
      setFilterOpen(true);
    },
  });

  return (
    <section className="flex flex-1 flex-col">
      <div className="flex items-start justify-between gap-4 pb-5">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
            <h1 className="m-0 min-w-0 text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
              {t("community.feedback.heading")}
            </h1>
            <span className="text-sm text-muted-foreground tabular-nums">
              {formatNumber(visibleItems.length)}
            </span>
            {submissionsClosed && <Badge variant="outline">{t("community.submit.closed")}</Badge>}
            {votingMode === "disabled" && (
              <Badge variant="outline">{t("community.feedback.votingClosed")}</Badge>
            )}
          </div>
          {boardSummary && (
            <p
              dir="auto"
              className="mt-1 mb-0 max-w-2xl text-[13.5px] leading-relaxed text-muted-foreground"
            >
              {boardSummary}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1 pt-0.5">
          {onRequestSubmit && (
            <IconButton
              variant="default"
              label={t("community.submit.newRequest")}
              onClick={onRequestSubmit}
            >
              <Plus />
            </IconButton>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <IconButton
                  label={t("community.feedback.sortLabel")}
                  className={filter.sort !== "recent" ? "text-primary" : undefined}
                />
              }
            >
              <SortIcon sort={filter.sort} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-36">
              <DropdownMenuRadioGroup
                value={filter.sort}
                onValueChange={(value) => {
                  if (isFeedbackSort(value)) {
                    onChangeFilter({ ...filter, sort: value });
                  }
                }}
              >
                {feedbackSorts.map((candidate) => (
                  <DropdownMenuRadioItem key={candidate} value={candidate}>
                    <SortIcon sort={candidate} />
                    <span>{t(`community.feedback.sort.${candidate}`)}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <BoardFilterPopover
            filter={filter}
            categories={categories}
            hasActive={hasActiveFilters}
            open={filterOpen}
            onOpenChange={setFilterOpen}
            onChange={onChangeFilter}
          />
        </div>
      </div>

      {voteError && (
        <div className="mb-4 animate-in fade-in-0">
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{voteError}</AlertDescription>
            {onDismissVoteError && (
              <AlertAction>
                <IconButton label={t("shell.primitive.close")} onClick={onDismissVoteError}>
                  <X />
                </IconButton>
              </AlertAction>
            )}
          </Alert>
        </div>
      )}

      <BoardActiveFilterChips filter={filter} onChange={onChangeFilter} />

      {visibleItems.length > 0 ? (
        <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
          {visibleItems.map((item) => {
            const href = itemPath(boardSlug, item.slug);
            const highlighted = activeHighlighted?.id === item.id;
            return (
              <li key={item.id} data-feedback-row={item.id}>
                <div
                  onMouseEnter={() => {
                    if (highlightedId !== null) setHighlightedId(item.id);
                  }}
                  className={`group -mx-3 grid items-start gap-x-4 rounded-xl px-3 py-4.5 transition-colors ${
                    highlighted ? "community-row-highlight" : "hover:bg-muted/45"
                  } ${showVoteControls ? "grid-cols-[3rem_minmax(0,1fr)]" : "grid-cols-1"}`}
                >
                  {showVoteControls && (
                    <VotePill
                      title={item.title}
                      kind={item.kind}
                      votingMode={votingMode}
                      netScore={item.netScore}
                      affectedCount={item.affectedCount}
                      viewerVote={item.viewerVote}
                      busy={busyVoteItemId === item.id}
                      onVote={(direction) => onVote(item, direction)}
                    />
                  )}
                  <div className="flex min-w-0 items-start gap-3">
                    <a
                      href={href}
                      onClick={(event) => {
                        if (isPlainLeftClick(event)) {
                          event.preventDefault();
                          onNavigate(href);
                        }
                      }}
                      className="min-w-0 flex-1 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <h2
                        dir="auto"
                        className="m-0 mb-1 break-words text-[15px] leading-snug font-medium tracking-[-0.01em] text-foreground transition-colors group-hover:text-primary"
                      >
                        {item.title}
                      </h2>
                      <p
                        dir="auto"
                        className="mb-2.5 line-clamp-2 max-w-3xl break-words text-[13.5px] leading-relaxed text-muted-foreground"
                      >
                        {item.summary}
                      </p>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground">
                        <StatusPill status={item.status} />
                        <KindBadge kind={item.kind} />
                        {item.visibility === "hidden" && (
                          <Badge variant="destructive">
                            {t("community.moderation.hiddenBadge")}
                          </Badge>
                        )}
                        {item.discussionLocked && (
                          <Badge variant="outline" className="gap-1">
                            <Lock className="size-3" aria-hidden="true" />
                            <span>{t("community.discussion.lockedBadge")}</span>
                          </Badge>
                        )}
                        {item.mergedSourceCount !== undefined && item.mergedSourceCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground tabular-nums">
                            <GitMerge className="size-3 opacity-75" aria-hidden="true" />
                            <span>
                              {t("community.merge.mergedCountBadge", {
                                count: item.mergedSourceCount,
                              })}
                            </span>
                          </span>
                        )}
                        <span aria-hidden="true" className="text-border">
                          ·
                        </span>
                        <span className="font-medium text-foreground/80">{item.category}</span>
                        <span aria-hidden="true" className="text-border">
                          ·
                        </span>
                        <AuthorMark name={item.authorName} />
                        <span aria-hidden="true" className="text-border">
                          ·
                        </span>
                        <span>{formatRelativeTime(item.createdAt)}</span>
                        {item.attachments && item.attachments.length > 0 && (
                          <>
                            <span aria-hidden="true" className="text-border">
                              ·
                            </span>
                            <span className="inline-flex items-center gap-1 tabular-nums">
                              <ImageIcon className="size-3 opacity-75" aria-hidden="true" />
                              <span>{formatNumber(item.attachments.length)}</span>
                            </span>
                          </>
                        )}
                      </div>
                    </a>

                    <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                      {onPreviewItem && (
                        <IconButton
                          size="icon-xs"
                          label={t("shell.action.preview")}
                          onClick={() => onPreviewItem(item)}
                          className="hidden opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 sm:inline-flex"
                        >
                          <PanelRightOpen />
                        </IconButton>
                      )}
                      <a
                        href={href}
                        onClick={(event) => {
                          if (isPlainLeftClick(event)) {
                            event.preventDefault();
                            onNavigate(href);
                          }
                        }}
                        className="flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground tabular-nums transition-colors hover:text-foreground"
                        aria-label={t("community.feedback.commentsCount", {
                          count: item.commentCount,
                        })}
                      >
                        <MessageSquare className="size-3.5 opacity-75" aria-hidden="true" />
                        <span>{formatNumber(item.commentCount)}</span>
                      </a>
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty className="border-t border-border/60 py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Inbox />
            </EmptyMedia>
            <EmptyTitle>{t("community.feedback.noMatches")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </section>
  );
}
