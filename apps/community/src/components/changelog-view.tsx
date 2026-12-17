import { Inbox } from "lucide-react";
import { formatDate, t } from "@kanvil/contracts/i18n";
import type { FeedbackItem } from "../../convex/exampleContent.ts";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { itemPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { AuthorMark, KindBadge, StatusPill } from "./status-badge.tsx";

export function ChangelogView({
  boardSlug,
  items,
  onNavigate,
}: {
  boardSlug: string;
  items: readonly FeedbackItem[];
  onNavigate: (path: string) => void;
}) {
  const shipped = items
    .filter((item) => item.status === "shipped")
    .toSorted((a, b) => b.createdAt - a.createdAt);

  return (
    <section className="flex flex-1 flex-col animate-in fade-in-0">
      <div className="pb-6">
        <h1 className="text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
          {t("community.changelog.heading")}
        </h1>
      </div>
      {shipped.length > 0 ? (
        <ol className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
          {shipped.map((item) => {
            const href = itemPath(boardSlug, item.slug);
            return (
              <li
                key={item.id}
                className="grid grid-cols-1 gap-3 py-7 md:grid-cols-[160px_minmax(0,1fr)] md:gap-8"
              >
                <div className="flex flex-wrap items-center gap-2 md:flex-col md:items-start">
                  {item.releaseTag && (
                    <span className="inline-flex items-center rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold tracking-tight text-primary">
                      {item.releaseTag}
                    </span>
                  )}
                  <time className="text-xs text-muted-foreground tabular-nums">
                    {formatDate(item.createdAt, { dateStyle: "medium" })}
                  </time>
                </div>
                <div className="min-w-0">
                  <a
                    href={href}
                    onClick={(event) => {
                      if (isPlainLeftClick(event)) {
                        event.preventDefault();
                        onNavigate(href);
                      }
                    }}
                    className="mb-2 block w-fit rounded-sm text-base font-semibold tracking-[-0.015em] text-foreground transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span dir="auto">{item.title}</span>
                  </a>
                  <p
                    dir="auto"
                    className="mb-3 max-w-2xl text-[13.5px] leading-relaxed text-muted-foreground"
                  >
                    {item.summary}
                  </p>
                  <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground">
                    <StatusPill status={item.status} />
                    <KindBadge kind={item.kind} />
                    <span aria-hidden="true" className="text-border">
                      /
                    </span>
                    <span className="font-medium text-foreground/75">{item.category}</span>
                    <span aria-hidden="true" className="text-border">
                      /
                    </span>
                    <AuthorMark name={item.authorName} />
                  </div>
                </div>
              </li>
            );
          })}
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
