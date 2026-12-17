import {
  ArrowDownWideNarrow,
  Clock,
  Inbox,
  MessageSquare,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@kanvil/ui/popover";
import type { FeedbackItem } from "../../convex/exampleContent.ts";
import {
  feedbackStatuses,
  filterFeedbackItems,
  itemPath,
  type BoardFilterState,
} from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { AuthorMark, StatusPill, statusStyles, VotePill } from "./status-badge.tsx";

function FilterPopover({
  filter,
  categories,
  hasActive,
  onChange,
}: {
  filter: BoardFilterState;
  categories: readonly string[];
  hasActive: boolean;
  onChange: (next: BoardFilterState) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <IconButton
            label={t("community.feedback.filters")}
            className={hasActive ? "relative text-primary" : "relative"}
          />
        }
      >
        <SlidersHorizontal />
        {hasActive && (
          <span
            aria-hidden="true"
            className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
          />
        )}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 gap-3.5 p-3.5">
        <Input
          type="search"
          aria-label={t("community.feedback.searchPlaceholder")}
          placeholder={t("community.feedback.searchPlaceholder")}
          value={filter.q}
          onChange={(event) => onChange({ ...filter, q: event.target.value })}
        />
        <div className="flex flex-col gap-1.5">
          <span className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
            {t("community.feedback.statusLabel")}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant={filter.status === null ? "secondary" : "ghost"}
              onClick={() => onChange({ ...filter, status: null })}
            >
              {t("community.feedback.allStatuses")}
            </Button>
            {feedbackStatuses.map((status) => (
              <Button
                key={status}
                size="xs"
                variant={filter.status === status ? "secondary" : "ghost"}
                onClick={() =>
                  onChange({ ...filter, status: filter.status === status ? null : status })
                }
              >
                <span
                  className={`size-1.5 rounded-full ${statusStyles[status].dot}`}
                  aria-hidden="true"
                />
                {t(`community.feedback.status.${status}`)}
              </Button>
            ))}
          </div>
        </div>
        {categories.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
              {t("community.feedback.categoryLabel")}
            </span>
            <div className="flex flex-wrap gap-1">
              <Button
                size="xs"
                variant={filter.category === null ? "secondary" : "ghost"}
                onClick={() => onChange({ ...filter, category: null })}
              >
                {t("community.feedback.allCategories")}
              </Button>
              {categories.map((category) => (
                <Button
                  key={category}
                  size="xs"
                  variant={filter.category === category ? "secondary" : "ghost"}
                  onClick={() =>
                    onChange({
                      ...filter,
                      category: filter.category === category ? null : category,
                    })
                  }
                >
                  {category}
                </Button>
              ))}
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function FeedbackListView({
  boardSlug,
  items,
  filter,
  votedSlugs,
  onChangeFilter,
  onToggleVote,
  onNavigate,
}: {
  boardSlug: string;
  items: readonly FeedbackItem[];
  filter: BoardFilterState;
  votedSlugs: ReadonlySet<string>;
  onChangeFilter: (next: BoardFilterState) => void;
  onToggleVote: (itemKey: string) => void;
  onNavigate: (path: string) => void;
}) {
  const categories = [...new Set(items.map((item) => item.category))];
  const visibleItems = filterFeedbackItems(items, filter, votedSlugs);
  const hasActiveFilters = Boolean(filter.q || filter.status || filter.category);
  const nextSort = filter.sort === "top" ? "recent" : "top";

  return (
    <section className="flex flex-1 flex-col animate-in fade-in-0">
      <div className="flex items-end justify-between gap-4 pb-5">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="min-w-0 text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
            {t("community.feedback.heading")}
          </h1>
          <span className="text-sm text-muted-foreground tabular-nums">
            {formatNumber(visibleItems.length)}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton
            label={
              filter.sort === "top"
                ? t("community.feedback.sortRecent")
                : t("community.feedback.sortTop")
            }
            onClick={() => onChangeFilter({ ...filter, sort: nextSort })}
          >
            {filter.sort === "top" ? <ArrowDownWideNarrow /> : <Clock />}
          </IconButton>
          <FilterPopover
            filter={filter}
            categories={categories}
            hasActive={hasActiveFilters}
            onChange={onChangeFilter}
          />
        </div>
      </div>

      {hasActiveFilters && (
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          {filter.status && (
            <Badge variant="secondary" className="gap-1 pr-1">
              <span>{t(`community.feedback.status.${filter.status}`)}</span>
              <button
                type="button"
                aria-label={t("community.feedback.removeFilter", {
                  label: t("community.feedback.statusLabel"),
                })}
                onClick={() => onChangeFilter({ ...filter, status: null })}
                className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </Badge>
          )}
          {filter.category && (
            <Badge variant="secondary" className="gap-1 pr-1">
              <span>{filter.category}</span>
              <button
                type="button"
                aria-label={t("community.feedback.removeFilter", {
                  label: t("community.feedback.categoryLabel"),
                })}
                onClick={() => onChangeFilter({ ...filter, category: null })}
                className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </Badge>
          )}
          {filter.q && (
            <Badge variant="secondary" className="gap-1 pr-1">
              <span>{filter.q}</span>
              <button
                type="button"
                aria-label={t("community.feedback.removeFilter", {
                  label: t("common.action.search"),
                })}
                onClick={() => onChangeFilter({ ...filter, q: "" })}
                className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </Badge>
          )}
          <IconButton
            size="icon-xs"
            label={t("community.feedback.clearFilters")}
            onClick={() => onChangeFilter({ ...filter, q: "", status: null, category: null })}
          >
            <X />
          </IconButton>
        </div>
      )}

      {visibleItems.length > 0 ? (
        <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
          {visibleItems.map((item) => {
            const itemKey = `${item.projectSlug}/${item.slug}`;
            const href = itemPath(boardSlug, item.slug);
            const voted = votedSlugs.has(itemKey);
            const count = item.votes + (voted ? 1 : 0);
            return (
              <li key={item.slug}>
                <div className="group -mx-3 grid grid-cols-[3rem_minmax(0,1fr)] items-start gap-x-4 rounded-xl px-3 py-5 transition-colors hover:bg-muted/45">
                  <VotePill
                    title={item.title}
                    count={count}
                    voted={voted}
                    onToggle={() => onToggleVote(itemKey)}
                  />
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
                        className="mb-1 text-[15px] font-medium leading-snug tracking-[-0.01em] text-foreground transition-colors group-hover:text-primary"
                      >
                        {item.title}
                      </h2>
                      <p
                        dir="auto"
                        className="mb-3 line-clamp-2 text-[13.5px] leading-relaxed text-muted-foreground"
                      >
                        {item.summary}
                      </p>
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground">
                        <StatusPill status={item.status} />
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
