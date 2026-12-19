import { ArrowRight, Inbox, SlidersHorizontal, X } from "lucide-react";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import { Badge } from "@kanvil/ui/badge";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@kanvil/ui/popover";
import type { FeedbackItem, PortalBoard } from "../../convex/exampleContent.ts";
import { boardPath, filterBoards } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { BrandAvatar } from "./portal-shell.tsx";

export function BoardDirectoryView({
  boards,
  items,
  query,
  onChangeQuery,
  onNavigate,
}: {
  boards: readonly PortalBoard[];
  items: readonly FeedbackItem[];
  query: string;
  onChangeQuery: (q: string) => void;
  onNavigate: (path: string) => void;
}) {
  const visibleBoards = filterBoards(boards, query);
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.projectSlug, (counts.get(item.projectSlug) ?? 0) + 1);
  }
  const hasFilter = query.trim().length > 0;

  return (
    <section className="flex flex-1 flex-col">
      <div className="flex items-end justify-between gap-4 pb-5">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="min-w-0 text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
            {t("community.directory.heading")}
          </h1>
          <span className="text-sm text-muted-foreground tabular-nums">
            {formatNumber(visibleBoards.length)}
          </span>
        </div>
        <Popover>
          <PopoverTrigger
            render={
              <IconButton
                label={t("community.feedback.filters")}
                className={hasFilter ? "relative text-primary" : "relative"}
              />
            }
          >
            <SlidersHorizontal />
            {hasFilter && (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
              />
            )}
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72 p-3.5">
            <Input
              type="search"
              aria-label={t("community.directory.searchPlaceholder")}
              placeholder={t("community.directory.searchPlaceholder")}
              value={query}
              onChange={(event) => onChangeQuery(event.target.value)}
            />
          </PopoverContent>
        </Popover>
      </div>

      {hasFilter && (
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary" className="gap-1 pr-1">
            <span>{query}</span>
            <button
              type="button"
              aria-label={t("community.feedback.removeFilter", {
                label: t("common.action.search"),
              })}
              onClick={() => onChangeQuery("")}
              className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </Badge>
        </div>
      )}

      {visibleBoards.length > 0 ? (
        <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
          {visibleBoards.map((board) => {
            const href = boardPath(board.slug);
            const postCount = board.publishedItemCount ?? counts.get(board.slug) ?? 0;
            return (
              <li key={board.slug}>
                <a
                  href={href}
                  onClick={(event) => {
                    if (isPlainLeftClick(event)) {
                      event.preventDefault();
                      onNavigate(href);
                    }
                  }}
                  className="group -mx-3 flex items-center gap-4 rounded-xl px-3 py-5 transition-colors outline-none hover:bg-muted/45 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <BrandAvatar
                    name={board.name}
                    brandMarkUrl={board.brandMarkUrl}
                    accentColor={board.accentColor}
                    size="lg"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <h2
                        dir="auto"
                        className="m-0 text-[15.5px] font-semibold tracking-[-0.015em] text-foreground transition-colors group-hover:text-primary"
                      >
                        {board.name}
                      </h2>
                      <span className="font-mono text-[11px] text-muted-foreground/70">
                        /{board.slug}
                      </span>
                    </div>
                    <p
                      dir="auto"
                      className="mt-0.5 mb-0 line-clamp-2 text-[13.5px] leading-relaxed text-muted-foreground"
                    >
                      {board.summary}
                    </p>
                    {board.categories && board.categories.length > 0 && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {board.categories.slice(0, 5).map((category) => (
                          <span
                            key={category}
                            className="rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-muted-foreground"
                          >
                            {category}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground tabular-nums">
                    <span className="hidden sm:inline">
                      {t("community.directory.postsCount", { count: postCount })}
                    </span>
                    <ArrowRight
                      className="size-4 opacity-50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground group-hover:opacity-100"
                      aria-hidden="true"
                    />
                  </div>
                </a>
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
            <EmptyTitle>{t("community.directory.noMatches")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </section>
  );
}
