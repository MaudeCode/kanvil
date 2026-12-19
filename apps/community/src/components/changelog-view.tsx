import { Inbox, MessageSquare } from "lucide-react";
import { formatDate, formatNumber, t } from "@kanvil/contracts/i18n";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import type { FeedbackItem } from "../../convex/exampleContent.ts";
import { itemPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { AuthorMark, KindBadge } from "./status-badge.tsx";

interface ReleaseGroup {
  readonly key: string;
  readonly releaseTag: string | null;
  readonly dateMs: number;
  readonly items: FeedbackItem[];
}

function groupByRelease(items: readonly FeedbackItem[]): ReleaseGroup[] {
  const shipped = items
    .filter((item) => item.status === "shipped")
    .toSorted((a, b) => b.createdAt - a.createdAt);

  const groups: ReleaseGroup[] = [];
  const byKey = new Map<string, ReleaseGroup>();

  for (const item of shipped) {
    const tag = item.releaseTag?.trim() || null;
    const key = tag ? `tag:${tag}` : `date:${formatDate(item.createdAt, { dateStyle: "medium" })}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      const next: ReleaseGroup = {
        key,
        releaseTag: tag,
        dateMs: item.createdAt,
        items: [item],
      };
      byKey.set(key, next);
      groups.push(next);
    }
  }

  return groups;
}

export function ChangelogView({
  boardSlug,
  items,
  onNavigate,
}: {
  boardSlug: string;
  items: readonly FeedbackItem[];
  onNavigate: (path: string) => void;
}) {
  const groups = groupByRelease(items);
  const shippedCount = groups.reduce((acc, g) => acc + g.items.length, 0);

  return (
    <section className="flex flex-1 flex-col">
      <div className="flex items-baseline gap-2.5 pb-6">
        <h1 className="m-0 text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
          {t("community.changelog.heading")}
        </h1>
        {shippedCount > 0 && (
          <span className="text-sm text-muted-foreground tabular-nums">
            {formatNumber(shippedCount)}
          </span>
        )}
      </div>
      {groups.length > 0 ? (
        <ol className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
          {groups.map((group) => (
            <li
              key={group.key}
              className="grid grid-cols-1 gap-4 py-8 md:grid-cols-[180px_minmax(0,1fr)] md:gap-10"
            >
              <div className="flex flex-wrap items-center gap-2.5 md:sticky md:top-20 md:flex-col md:items-start md:self-start md:pt-0.5">
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full bg-[var(--success)]"
                  />
                  {group.releaseTag ? (
                    <span className="inline-flex items-center rounded-full bg-primary/12 px-2.5 py-0.5 font-mono text-xs font-semibold tracking-tight text-primary">
                      {group.releaseTag}
                    </span>
                  ) : (
                    <time className="text-xs font-medium text-foreground tabular-nums">
                      {formatDate(group.dateMs, { dateStyle: "medium" })}
                    </time>
                  )}
                </div>
                {group.releaseTag && (
                  <time className="text-xs text-muted-foreground tabular-nums md:pl-4">
                    {formatDate(group.dateMs, { dateStyle: "medium" })}
                  </time>
                )}
              </div>

              <ul className="m-0 flex min-w-0 list-none flex-col divide-y divide-border/50 p-0 md:border-l md:border-border/60 md:pl-8">
                {group.items.map((item) => {
                  const href = itemPath(boardSlug, item.slug);
                  return (
                    <li key={item.id} className="py-5 first:pt-0 last:pb-0">
                      <a
                        href={href}
                        onClick={(event) => {
                          if (isPlainLeftClick(event)) {
                            event.preventDefault();
                            onNavigate(href);
                          }
                        }}
                        className="mb-1.5 block w-fit rounded-sm text-base font-semibold tracking-[-0.015em] text-foreground transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span dir="auto">{item.title}</span>
                      </a>
                      <p
                        dir="auto"
                        className="mb-3 max-w-2xl text-[13.5px] leading-relaxed text-muted-foreground"
                      >
                        {item.summary}
                      </p>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground">
                        <KindBadge kind={item.kind} />
                        <span aria-hidden="true" className="text-border">
                          ·
                        </span>
                        <span className="font-medium text-foreground/80">{item.category}</span>
                        <span aria-hidden="true" className="text-border">
                          ·
                        </span>
                        <AuthorMark name={item.authorName} />
                        {item.commentCount > 0 && (
                          <>
                            <span aria-hidden="true" className="text-border">
                              ·
                            </span>
                            <span
                              className="inline-flex items-center gap-1 tabular-nums"
                              aria-label={t("community.feedback.commentsCount", {
                                count: item.commentCount,
                              })}
                            >
                              <MessageSquare className="size-3 opacity-75" aria-hidden="true" />
                              <span>{formatNumber(item.commentCount)}</span>
                            </span>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ol>
      ) : (
        <Empty className="border-t border-border/60 py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Inbox />
            </EmptyMedia>
            <EmptyTitle>{t("community.changelog.empty")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </section>
  );
}
