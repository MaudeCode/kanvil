import { formatNumber, t } from "@kanvil/contracts/i18n";
import type { FeedbackItem } from "../../convex/exampleContent.ts";
import { feedbackStatuses, itemPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { statusStyles, VotePill } from "./status-badge.tsx";

export function RoadmapView({
  boardSlug,
  items,
  votedSlugs,
  onToggleVote,
  onNavigate,
}: {
  boardSlug: string;
  items: readonly FeedbackItem[];
  votedSlugs: ReadonlySet<string>;
  onToggleVote: (itemKey: string) => void;
  onNavigate: (path: string) => void;
}) {
  return (
    <section className="flex flex-1 flex-col animate-in fade-in-0">
      <div className="pb-6">
        <h1 className="text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
          {t("community.roadmap.heading")}
        </h1>
      </div>
      <div className="grid grid-cols-1 gap-8 md:grid-cols-2 lg:grid-cols-4 lg:gap-6">
        {feedbackStatuses.map((status) => {
          const lane = items
            .filter((item) => item.status === status)
            .toSorted(
              (a, b) =>
                b.votes +
                (votedSlugs.has(`${b.projectSlug}/${b.slug}`) ? 1 : 0) -
                (a.votes + (votedSlugs.has(`${a.projectSlug}/${a.slug}`) ? 1 : 0)),
            );
          const tone = statusStyles[status];
          return (
            <div key={status} className="flex min-w-0 flex-col">
              <div className={`mb-3 h-[2px] w-full rounded-full ${tone.bar}`} aria-hidden="true" />
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="m-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {t(`community.feedback.status.${status}`)}
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {formatNumber(lane.length)}
                </span>
              </div>
              {lane.length > 0 ? (
                <ul className="m-0 list-none divide-y divide-border/60 p-0">
                  {lane.map((item) => {
                    const itemKey = `${item.projectSlug}/${item.slug}`;
                    const href = itemPath(boardSlug, item.slug);
                    const voted = votedSlugs.has(itemKey);
                    const count = item.votes + (voted ? 1 : 0);
                    return (
                      <li key={item.slug}>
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
                            className="rounded-sm text-[13.5px] font-medium leading-snug text-foreground transition-colors outline-none group-hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {item.title}
                          </a>
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-xs text-muted-foreground">
                              {item.category}
                            </span>
                            <VotePill
                              title={item.title}
                              count={count}
                              voted={voted}
                              compact
                              onToggle={() => onToggleVote(itemKey)}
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
    </section>
  );
}
