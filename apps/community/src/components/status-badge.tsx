import { ArrowDown, ArrowUp, Bug, Hand, Lightbulb, Sparkles } from "lucide-react";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import { Tooltip, TooltipContent, TooltipTrigger } from "@kanvil/ui/tooltip";
import type {
  BoardVotingMode,
  FeedbackKind,
  FeedbackStatus,
  ViewerVote,
} from "../../convex/exampleContent.ts";

export const statusStyles: Record<FeedbackStatus, { dot: string; pill: string; bar: string }> = {
  under_review: {
    dot: "bg-primary",
    pill: "bg-primary/10 text-primary dark:bg-primary/18",
    bar: "bg-primary",
  },
  planned: {
    dot: "bg-muted-foreground",
    pill: "bg-muted text-muted-foreground",
    bar: "bg-muted-foreground/60",
  },
  in_progress: {
    dot: "bg-[var(--warning)]",
    pill: "bg-[color-mix(in_oklab,var(--warning)_13%,transparent)] text-[var(--warning)]",
    bar: "bg-[var(--warning)]",
  },
  shipped: {
    dot: "bg-[var(--success)]",
    pill: "bg-[color-mix(in_oklab,var(--success)_13%,transparent)] text-[var(--success)]",
    bar: "bg-[var(--success)]",
  },
};

export const kindStyles: Record<FeedbackKind, { icon: typeof Bug; tone: string }> = {
  bug: {
    icon: Bug,
    tone: "text-destructive",
  },
  feature: {
    icon: Sparkles,
    tone: "text-primary",
  },
  suggestion: {
    icon: Lightbulb,
    tone: "text-[var(--warning)]",
  },
};

export function KindBadge({ kind }: { kind: FeedbackKind }) {
  const { icon: Icon, tone } = kindStyles[kind];
  return (
    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-foreground/80">
      <Icon className={`size-3 shrink-0 ${tone}`} aria-hidden="true" />
      <span>{t(`community.feedback.kind.${kind}`)}</span>
    </span>
  );
}

export function StatusPill({ status }: { status: FeedbackStatus }) {
  const tone = statusStyles[status];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium tracking-[-0.005em] ${tone.pill}`}
    >
      <span className={`size-1.5 rounded-full ${tone.dot}`} aria-hidden="true" />
      {t(`community.feedback.status.${status}`)}
    </span>
  );
}

export function AuthorMark({ name }: { name: string }) {
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0]?.toUpperCase() ?? "")
    .join("");
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        aria-hidden="true"
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-[9px] font-semibold tracking-tight text-muted-foreground ring-1 ring-border/70"
      >
        {initials || "?"}
      </span>
      <span className="truncate">{name}</span>
    </span>
  );
}

export function VotePill({
  title,
  kind,
  votingMode = "positive",
  netScore,
  affectedCount,
  viewerVote,
  compact = false,
  busy = false,
  onVote,
}: {
  title: string;
  kind: FeedbackKind;
  votingMode?: BoardVotingMode;
  netScore: number;
  affectedCount: number;
  viewerVote: ViewerVote;
  compact?: boolean;
  busy?: boolean;
  onVote: (direction: ViewerVote) => void;
}) {
  if (votingMode === "disabled") {
    return null;
  }

  const isBug = kind === "bug";
  const allowDown = votingMode === "up_down" && !isBug;

  if (!allowDown) {
    const active = viewerVote === "up";
    const displayCount = isBug ? affectedCount : netScore;
    const accessibleLabel = isBug
      ? t("community.feedback.affected", { title })
      : t("community.feedback.upvote", { title });
    const tooltipText = isBug ? t("community.feedback.affectedTooltip") : accessibleLabel;
    const Icon = isBug ? Hand : ArrowUp;

    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              disabled={busy}
              aria-pressed={active}
              aria-label={accessibleLabel}
              onClick={(event) => {
                event.stopPropagation();
                onVote(active ? null : "up");
              }}
              className={`group/vote inline-flex shrink-0 items-center justify-center rounded-lg border font-medium tabular-nums transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60 ${
                compact
                  ? "min-h-7 gap-1 px-2 text-xs"
                  : "min-h-12 w-12 flex-col gap-0.5 px-1.5 py-1.5 text-xs"
              } ${
                active
                  ? "border-primary/45 bg-primary/12 text-primary shadow-[0_1px_8px_-3px_color-mix(in_oklab,var(--primary)_45%,transparent)]"
                  : "border-border/80 bg-background/70 text-muted-foreground hover:border-primary/35 hover:bg-primary/5 hover:text-foreground"
              }`}
            />
          }
        >
          <Icon
            className={`size-3.5 transition-transform duration-150 ${
              active ? "-translate-y-px" : "group-hover/vote:-translate-y-0.5"
            }`}
            aria-hidden="true"
          />
          <span aria-live="polite">{formatNumber(displayCount)}</span>
        </TooltipTrigger>
        <TooltipContent>{tooltipText}</TooltipContent>
      </Tooltip>
    );
  }

  const upActive = viewerVote === "up";
  const downActive = viewerVote === "down";
  const upLabel = t("community.feedback.upvote", { title });
  const downLabel = t("community.feedback.downvote", { title });

  return (
    <div
      role="group"
      aria-label={t("community.feedback.voteControls", { title })}
      onClick={(event) => event.stopPropagation()}
      className={`inline-flex shrink-0 items-center justify-center rounded-lg border font-medium tabular-nums transition-colors ${
        compact
          ? "min-h-7 flex-row gap-0.5 px-1 py-0.5 text-xs"
          : "w-12 flex-col gap-0.5 px-1 py-1 text-xs"
      } ${
        upActive
          ? "border-primary/45 bg-primary/10 shadow-[0_1px_8px_-3px_color-mix(in_oklab,var(--primary)_40%,transparent)]"
          : downActive
            ? "border-destructive/40 bg-destructive/8"
            : "border-border/80 bg-background/70"
      }`}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              disabled={busy}
              aria-pressed={upActive}
              aria-label={upLabel}
              onClick={() => onVote(upActive ? null : "up")}
              className={`inline-flex items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 ${
                compact ? "size-5" : "h-5 w-full"
              } ${
                upActive
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-primary/10 hover:text-foreground"
              }`}
            />
          }
        >
          <ArrowUp className="size-3.5" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent>{upLabel}</TooltipContent>
      </Tooltip>
      <span
        aria-live="polite"
        className={`px-0.5 leading-none font-semibold ${
          upActive ? "text-primary" : downActive ? "text-destructive" : "text-foreground/90"
        }`}
      >
        {formatNumber(netScore)}
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              disabled={busy}
              aria-pressed={downActive}
              aria-label={downLabel}
              onClick={() => onVote(downActive ? null : "down")}
              className={`inline-flex items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 ${
                compact ? "size-5" : "h-5 w-full"
              } ${
                downActive
                  ? "bg-destructive/15 text-destructive"
                  : "text-muted-foreground hover:bg-destructive/10 hover:text-foreground"
              }`}
            />
          }
        >
          <ArrowDown className="size-3.5" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent>{downLabel}</TooltipContent>
      </Tooltip>
    </div>
  );
}
