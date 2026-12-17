import { ArrowUp, Bug, Lightbulb, Sparkles } from "lucide-react";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import type { FeedbackKind, FeedbackStatus } from "../../convex/exampleContent.ts";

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
  count,
  voted,
  compact = false,
  onToggle,
}: {
  title: string;
  count: number;
  voted: boolean;
  compact?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={voted}
      aria-label={t("community.feedback.upvote", { title })}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      className={`group/vote inline-flex shrink-0 items-center justify-center rounded-lg border font-medium tabular-nums transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
        compact ? "h-7 gap-1 px-2 text-xs" : "min-h-12 w-12 flex-col gap-0.5 px-1.5 py-1.5 text-xs"
      } ${
        voted
          ? "border-primary/45 bg-primary/12 text-primary shadow-[0_1px_8px_-3px_color-mix(in_oklab,var(--primary)_45%,transparent)]"
          : "border-border/80 bg-background/70 text-muted-foreground hover:border-primary/35 hover:bg-primary/5 hover:text-foreground"
      }`}
    >
      <ArrowUp
        className={`size-3.5 transition-transform duration-150 ${
          voted ? "-translate-y-px" : "group-hover/vote:-translate-y-0.5"
        }`}
        aria-hidden="true"
      />
      <span>{formatNumber(count)}</span>
    </button>
  );
}
