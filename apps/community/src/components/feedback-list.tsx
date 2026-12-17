import {
  AlertCircle,
  ArrowDownWideNarrow,
  Clock,
  Flame,
  Inbox,
  Lock,
  MessageSquare,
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
  onNavigate,
}: {
  boardSlug: string;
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
  onNavigate: (path: string) => void;
}) {
  const categories = collectBoardCategories(configuredCategories, items);
  const visibleItems = serverFiltered ? items : filterFeedbackItems(items, filter);
  const hasActiveFilters = hasActiveBoardFilters(filter);
  const showVoteControls = votingMode !== "disabled";

  return (
    <section className="flex flex-1 flex-col animate-in fade-in-0">
      <div className="flex items-end justify-between gap-4 pb-5">
        <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
          <h1 className="min-w-0 text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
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
        <div className="flex shrink-0 items-center gap-1">
          {onRequestSubmit && (
            <IconButton label={t("community.submit.newRequest")} onClick={onRequestSubmit}>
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
            return (
              <li key={item.id}>
                <div
                  className={`group -mx-3 grid items-start gap-x-4 rounded-xl px-3 py-5 transition-colors hover:bg-muted/45 ${
                    showVoteControls ? "grid-cols-[3rem_minmax(0,1fr)]" : "grid-cols-1"
                  }`}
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
                  <a
                    href={href}
                    onClick={(event) => {
                      if (isPlainLeftClick(event)) {
                        event.preventDefault();
                        onNavigate(href);
                      }
                    }}
                    className="grid min-w-0 grid-cols-1 items-start gap-x-4 gap-y-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring sm:grid-cols-[minmax(0,1fr)_auto]"
                  >
                    <div className="min-w-0">
                      <h2
                        dir="auto"
                        className="mb-1 break-words text-[15px] font-medium leading-snug tracking-[-0.01em] text-foreground transition-colors group-hover:text-primary"
                      >
                        {item.title}
                      </h2>
                      <p
                        dir="auto"
                        className="mb-3 line-clamp-2 break-words text-[13.5px] leading-relaxed text-muted-foreground"
                      >
                        {item.summary}
                      </p>
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground">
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
                        <span aria-hidden="true" className="text-border">
                          /
                        </span>
                        <span className="font-medium text-foreground/75">{item.category}</span>
                        <span aria-hidden="true" className="text-border">
                          /
                        </span>
                        <AuthorMark name={item.authorName} />
                        <span aria-hidden="true" className="text-border">
                          ·
                        </span>
                        <span>{formatRelativeTime(item.createdAt)}</span>
                      </div>
                    </div>
                    <div
                      className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums sm:pt-1"
                      aria-label={t("community.feedback.commentsCount", {
                        count: item.commentCount,
                      })}
                    >
                      <MessageSquare className="size-3.5 opacity-75" aria-hidden="true" />
                      <span>{formatNumber(item.commentCount)}</span>
                    </div>
                  </a>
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
