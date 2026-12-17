import { AlertCircle, ArrowLeft, Inbox, MessageSquare, X } from "lucide-react";
import { formatDate, formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Separator } from "@kanvil/ui/separator";
import type {
  BoardVotingMode,
  FeedbackItem,
  PortalBoard,
  ViewerVote,
} from "../../convex/exampleContent.ts";
import { boardPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { AuthorMark, KindBadge, StatusPill, VotePill } from "./status-badge.tsx";

export function FeedbackDetailPage({
  board,
  item,
  votingMode = "positive",
  busyVote = false,
  voteError,
  onDismissVoteError,
  onVote,
  onNavigate,
}: {
  board: PortalBoard;
  item: FeedbackItem | null;
  votingMode?: BoardVotingMode;
  busyVote?: boolean;
  voteError?: string | null;
  onDismissVoteError?: (() => void) | undefined;
  onVote: (item: FeedbackItem, direction: ViewerVote) => void;
  onNavigate: (path: string) => void;
}) {
  const feedbackUrl = boardPath(board.slug);

  if (!item) {
    return (
      <section className="flex flex-1 flex-col animate-in fade-in-0">
        <a
          href={feedbackUrl}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onNavigate(feedbackUrl);
            }
          }}
          className="mb-6 inline-flex w-fit items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          <span>{t("community.detail.back")}</span>
        </a>
        <Empty className="border-t border-border/60 py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Inbox />
            </EmptyMedia>
            <EmptyTitle>{t("community.detail.notFound")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </section>
    );
  }

  const showVoteControls = votingMode !== "disabled";
  const categoryUrl = `${feedbackUrl}?category=${encodeURIComponent(item.category)}`;
  const kindUrl = `${feedbackUrl}?kind=${encodeURIComponent(item.kind)}`;

  return (
    <article className="flex flex-1 flex-col animate-in fade-in-0">
      <nav
        aria-label={t("community.detail.back")}
        className="mb-6 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
      >
        <a
          href={feedbackUrl}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onNavigate(feedbackUrl);
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-sm font-medium transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          <span>{t("community.tabs.feedback")}</span>
        </a>
        <span aria-hidden="true" className="text-border">
          /
        </span>
        <a
          href={categoryUrl}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onNavigate(categoryUrl);
            }
          }}
          className="rounded-sm transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {item.category}
        </a>
      </nav>

      {voteError && (
        <div className="mb-6 animate-in fade-in-0">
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

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_220px] lg:gap-12">
        <div className="min-w-0">
          <div className="flex items-start gap-4">
            {showVoteControls && (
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
              <h1
                dir="auto"
                className="text-xl font-semibold leading-snug tracking-[-0.02em] sm:text-2xl"
              >
                {item.title}
              </h1>
              <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                <AuthorMark name={item.authorName} />
                <span aria-hidden="true" className="text-border">
                  ·
                </span>
                <time dateTime={new Date(item.createdAt).toISOString()}>
                  {formatRelativeTime(item.createdAt)}
                </time>
              </div>
            </div>
          </div>

          <p
            dir="auto"
            className={`mt-6 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-foreground/90 ${
              showVoteControls ? "sm:pl-16" : ""
            }`}
          >
            {item.summary}
          </p>

          <Separator className="my-8" />

          <section
            aria-labelledby="discussion-heading"
            className={showVoteControls ? "sm:pl-16" : ""}
          >
            <div className="mb-6 flex items-center justify-between gap-2">
              <h2
                id="discussion-heading"
                className="m-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground"
              >
                {t("community.detail.discussion")}
              </h2>
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                <MessageSquare className="size-3.5 opacity-75" aria-hidden="true" />
                {formatNumber(item.comments.length)}
              </span>
            </div>

            {item.comments.length > 0 ? (
              <ol className="m-0 list-none divide-y divide-border/60 p-0">
                {item.comments.map((comment) => (
                  <li key={comment.id} className="py-5 first:pt-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <AuthorMark name={comment.authorName} />
                      {comment.authorRole === "team" && (
                        <span className="inline-flex items-center rounded-full bg-primary/12 px-2 py-0.5 text-[10.5px] font-semibold tracking-tight text-primary">
                          {t("community.detail.team")}
                        </span>
                      )}
                      <span aria-hidden="true" className="text-border">
                        ·
                      </span>
                      <time dateTime={new Date(comment.createdAt).toISOString()}>
                        {formatRelativeTime(comment.createdAt)}
                      </time>
                    </div>
                    <p
                      dir="auto"
                      className="mt-2.5 pl-6 text-[14px] leading-relaxed text-foreground/90"
                    >
                      {comment.body}
                    </p>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("community.detail.emptyDiscussion")}
              </p>
            )}
          </section>
        </div>

        <aside className="border-t border-border/60 pt-6 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-5 text-xs sm:grid-cols-3 lg:grid-cols-1">
            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.status")}
              </dt>
              <dd className="m-0">
                <StatusPill status={item.status} />
              </dd>
            </div>

            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.kind")}
              </dt>
              <dd className="m-0">
                <a
                  href={kindUrl}
                  onClick={(event) => {
                    if (isPlainLeftClick(event)) {
                      event.preventDefault();
                      onNavigate(kindUrl);
                    }
                  }}
                  className="inline-flex rounded-sm transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <KindBadge kind={item.kind} />
                </a>
              </dd>
            </div>

            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.category")}
              </dt>
              <dd className="m-0">
                <a
                  href={categoryUrl}
                  onClick={(event) => {
                    if (isPlainLeftClick(event)) {
                      event.preventDefault();
                      onNavigate(categoryUrl);
                    }
                  }}
                  className="font-medium text-foreground transition-colors hover:text-primary"
                >
                  {item.category}
                </a>
              </dd>
            </div>

            {item.releaseTag && (
              <div className="flex flex-col gap-1.5">
                <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {t("community.detail.release")}
                </dt>
                <dd className="m-0">
                  <span className="inline-flex items-center rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold text-primary">
                    {item.releaseTag}
                  </span>
                </dd>
              </div>
            )}

            {votingMode !== "disabled" ? (
              <div className="flex flex-col gap-1.5">
                <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {item.kind === "bug"
                    ? t("community.detail.affected")
                    : t("community.detail.votes")}
                </dt>
                <dd className="m-0 flex flex-col gap-0.5 font-medium text-foreground tabular-nums">
                  <span>
                    {formatNumber(item.kind === "bug" ? item.affectedCount : item.netScore)}
                  </span>
                  {votingMode === "up_down" && item.kind !== "bug" && (
                    <span className="text-[11px] font-normal text-muted-foreground">
                      {t("community.detail.voteBreakdown", {
                        up: item.upvotes,
                        down: item.downvotes,
                      })}
                    </span>
                  )}
                </dd>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {t("community.detail.votes")}
                </dt>
                <dd className="m-0 text-muted-foreground">
                  {t("community.manage.votingMode.disabled")}
                </dd>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.author")}
              </dt>
              <dd className="m-0 text-foreground">
                <AuthorMark name={item.authorName} />
              </dd>
            </div>

            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.posted")}
              </dt>
              <dd className="m-0 text-foreground tabular-nums">
                {formatDate(item.createdAt, { dateStyle: "medium" })}
              </dd>
            </div>
          </dl>
        </aside>
      </div>
    </article>
  );
}
