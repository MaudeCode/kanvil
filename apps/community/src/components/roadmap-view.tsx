import { AlertCircle, Inbox, MessageSquare, X } from "lucide-react";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import type { BoardVotingMode, FeedbackItem, ViewerVote } from "../../convex/exampleContent.ts";
import {
  collectBoardCategories,
  feedbackStatuses,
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
import { kindStyles, statusStyles, VotePill } from "./status-badge.tsx";

export function RoadmapView({
  boardSlug,
  configuredCategories,
  items,
  votingMode = "positive",
  serverFiltered = false,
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
  filter: BoardFilterState;
  busyVoteItemId?: string | null;
  voteError?: string | null;
  onDismissVoteError?: (() => void) | undefined;
  onChangeFilter: (next: BoardFilterState) => void;
  onVote: (item: FeedbackItem, direction: ViewerVote) => void;
  onNavigate: (path: string) => void;
}) {
  const categories = collectBoardCategories(configuredCategories, items);
  const hasActiveFilters = hasActiveBoardFilters(filter);
  const filteredItems = serverFiltered ? items : filterFeedbackItems(items, filter);
  const visibleStatuses = filter.status ? [filter.status] : feedbackStatuses;

  return (
    <section className="flex flex-1 flex-col">
      <div className="flex items-end justify-between gap-4 pb-5">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="min-w-0 text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
            {t("community.roadmap.heading")}
          </h1>
          <span className="text-sm text-muted-foreground tabular-nums">
            {formatNumber(filteredItems.length)}
          </span>
        </div>
        <BoardFilterPopover
          filter={filter}
          categories={categories}
          hasActive={hasActiveFilters}
          onChange={onChangeFilter}
        />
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

      {hasActiveFilters && filteredItems.length === 0 ? (
        <Empty className="border-t border-border/60 py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Inbox />
            </EmptyMedia>
            <EmptyTitle>{t("community.feedback.noMatches")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <div
          className={
            visibleStatuses.length === 1
              ? "grid grid-cols-1 gap-8"
              : "grid grid-cols-1 gap-8 md:grid-cols-2 lg:grid-cols-4 lg:gap-6"
          }
        >
          {visibleStatuses.map((status) => {
            const lane = filteredItems.filter((item) => item.status === status);
            const tone = statusStyles[status];
            return (
              <div key={status} className="flex min-w-0 flex-col">
                <div
                  className={`mb-3 h-[2px] w-full rounded-full ${tone.bar}`}
                  aria-hidden="true"
                />
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`size-2 shrink-0 rounded-full ${tone.dot}`}
                      aria-hidden="true"
                    />
                    <h2 className="m-0 text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                      {t(`community.feedback.status.${status}`)}
                    </h2>
                  </div>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {formatNumber(lane.length)}
                  </span>
                </div>
                {lane.length > 0 ? (
                  <ul className="m-0 list-none divide-y divide-border/60 p-0">
                    {lane.map((item) => {
                      const href = itemPath(boardSlug, item.slug);
                      const { icon: KindIcon, tone: kindTone } = kindStyles[item.kind];
                      return (
                        <li key={item.id}>
                          <div className="group -mx-2 flex flex-col gap-2.5 rounded-lg px-2 py-3.5 transition-colors hover:bg-muted/45">
                            <a
                              href={href}
                              onClick={(event) => {
                                if (isPlainLeftClick(event)) {
                                  event.preventDefault();
                                  onNavigate(href);
                                }
                              }}
                              dir="auto"
                              className="rounded-sm text-[13.5px] leading-snug font-medium text-foreground transition-colors outline-none group-hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {item.title}
                            </a>
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                                <KindIcon
                                  className={`size-3 shrink-0 ${kindTone}`}
                                  aria-hidden="true"
                                />
                                <span className="truncate">{item.category}</span>
                                {item.commentCount > 0 && (
                                  <span
                                    className="inline-flex shrink-0 items-center gap-1 tabular-nums opacity-80"
                                    aria-label={t("community.feedback.commentsCount", {
                                      count: item.commentCount,
                                    })}
                                  >
                                    <MessageSquare className="size-3" aria-hidden="true" />
                                    <span>{formatNumber(item.commentCount)}</span>
                                  </span>
                                )}
                              </div>
                              <VotePill
                                title={item.title}
                                kind={item.kind}
                                votingMode={votingMode}
                                netScore={item.netScore}
                                affectedCount={item.affectedCount}
                                viewerVote={item.viewerVote}
                                compact
                                busy={busyVoteItemId === item.id}
                                onVote={(direction) => onVote(item, direction)}
                              />
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="py-6 text-xs text-muted-foreground">
                    {t("community.roadmap.emptyColumn")}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
