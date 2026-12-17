import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  Inbox,
  Lock,
  ShieldBan,
  ShieldCheck,
  Unlock,
  UserCheck,
  UserX,
} from "lucide-react";
import { formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Separator } from "@kanvil/ui/separator";
import { Spinner } from "@kanvil/ui/spinner";
import { api } from "../../convex/_generated/api";
import type {
  ModerationDisposition,
  ModerationOutcome,
  ModerationQueueFilterType,
  ModerationQueueSource,
  ModerationTargetKind,
  ReportReasonCategory,
} from "../../convex/exampleContent.ts";
import type { ModerationDecisionAction } from "../../convex/moderation.ts";
import { commentPath, itemPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import type { ModerationActionRequest } from "./moderation-dialogs.tsx";

interface QueueCursor {
  beforeCreatedAt: number;
  beforeId?: string;
}

interface QueueEntryView {
  id: string;
  boardId: string;
  boardSlug: string;
  boardName: string;
  boardArchived: boolean;
  targetKind: ModerationTargetKind;
  sourceKind: ModerationQueueSource;
  disposition: ModerationDisposition;
  outcome?: ModerationOutcome;
  feedbackItemId: string;
  commentId?: string;
  targetSlug: string;
  targetTitle: string;
  targetExcerpt: string;
  targetVisibility: "public" | "hidden" | "removed";
  targetWithdrawn: boolean;
  parentVisibility: "public" | "hidden" | "removed";
  discussionLocked: boolean;
  targetAuthorHandle?: string;
  targetAuthorDisplayName: string;
  authorSuspendedOnBoard: boolean;
  authorSuspendedInstallation: boolean;
  authorIsOwner: boolean;
  reportCount: number;
  spamSignals: string[];
  latestReasonCategory?: ReportReasonCategory;
  latestReason: string;
  reports: {
    id: string;
    reporterHandle: string;
    reporterDisplayName: string;
    reasonCategory: ReportReasonCategory;
    reason: string;
    createdAt: number;
  }[];
  resolutionReason?: string;
  resolvedByHandle?: string;
  resolvedByDisplayName?: string;
  resolvedAt?: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

function labelSpamSignal(signal: string): string {
  switch (signal) {
    case "submission_burst":
      return t("community.moderation.signals.submission_burst");
    case "comment_burst":
      return t("community.moderation.signals.comment_burst");
    case "duplicate_content":
      return t("community.moderation.signals.duplicate_content");
    case "excessive_links":
      return t("community.moderation.signals.excessive_links");
    case "multiple_reports":
      return t("community.moderation.signals.multiple_reports");
    default:
      return signal;
  }
}

function labelOutcome(outcome: ModerationOutcome): string {
  return t(`community.moderation.outcomes.${outcome}`);
}

function queueQueryFilters(filterType: ModerationQueueFilterType | null): {
  targetKind?: ModerationTargetKind;
  sourceKind?: ModerationQueueSource;
} {
  if (filterType === "submission" || filterType === "comment") {
    return { targetKind: filterType };
  }
  if (filterType === "report" || filterType === "suspected_spam") {
    return { sourceKind: filterType };
  }
  return {};
}

function matchesNeedle(entry: QueueEntryView, needle: string): boolean {
  if (!needle) return true;
  const haystack = [
    entry.targetTitle,
    entry.targetExcerpt,
    entry.boardSlug,
    entry.boardName,
    entry.targetAuthorDisplayName,
    entry.targetAuthorHandle ?? "",
    entry.latestReason,
    entry.resolutionReason ?? "",
    ...entry.reports.map((report) => `${report.reporterDisplayName} ${report.reason}`),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

function QueueEntryRow({
  entry,
  isOwner,
  onNavigate,
  onOpenModerationAction,
  onDecide,
}: {
  entry: QueueEntryView;
  isOwner: boolean;
  onNavigate: (path: string) => void;
  onOpenModerationAction: (request: ModerationActionRequest) => void;
  onDecide: (input: {
    queueItemId: string;
    expectedVersion: number;
    action: ModerationDecisionAction;
    reason: string;
  }) => Promise<unknown>;
}) {
  const targetHref =
    entry.targetKind === "comment" && entry.commentId
      ? commentPath(entry.boardSlug, entry.targetSlug, entry.commentId)
      : itemPath(entry.boardSlug, entry.targetSlug);
  const canToggleVisibility = entry.targetVisibility !== "removed" && !entry.targetWithdrawn;
  const isHidden = entry.targetVisibility === "hidden";
  const canBoardSuspendTarget = Boolean(entry.targetAuthorHandle) && !entry.authorIsOwner;
  const canInstallationSuspendTarget = Boolean(entry.targetAuthorHandle) && isOwner;

  const triggerDecision = (
    action: ModerationDecisionAction,
    title: string,
    destructive = false,
  ) => {
    const targetVersion = entry.version;
    onOpenModerationAction({
      title,
      targetSummary: `${entry.targetTitle} · /${entry.boardSlug}`,
      destructive,
      onConfirm: async (reason) => {
        await onDecide({
          queueItemId: entry.id,
          expectedVersion: targetVersion,
          action,
          reason,
        });
      },
    });
  };

  return (
    <li className="flex flex-col gap-2.5 py-4 text-xs">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant={
                entry.disposition === "open"
                  ? "default"
                  : entry.disposition === "actioned"
                    ? "secondary"
                    : "outline"
              }
            >
              {t(`community.moderation.dispositions.${entry.disposition}`)}
            </Badge>
            <Badge variant="outline">{t(`community.moderation.types.${entry.targetKind}`)}</Badge>
            <Badge variant={entry.sourceKind === "suspected_spam" ? "destructive" : "secondary"}>
              {t(`community.moderation.types.${entry.sourceKind}`)}
            </Badge>
            {entry.outcome && <Badge variant="outline">{labelOutcome(entry.outcome)}</Badge>}
            {isHidden && (
              <Badge variant="destructive">{t("community.moderation.hiddenBadge")}</Badge>
            )}
            {entry.discussionLocked && (
              <Badge variant="outline" className="gap-1">
                <Lock className="size-3" aria-hidden="true" />
                <span>{t("community.discussion.lockedBadge")}</span>
              </Badge>
            )}
            {entry.reportCount > 0 && (
              <span className="text-muted-foreground tabular-nums">
                {t("community.moderation.reportsCount", { count: entry.reportCount })}
              </span>
            )}
            <span className="font-mono text-muted-foreground">/{entry.boardSlug}</span>
          </div>

          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
            <a
              href={targetHref}
              onClick={(event) => {
                if (isPlainLeftClick(event)) {
                  event.preventDefault();
                  onNavigate(targetHref);
                }
              }}
              dir="auto"
              className="rounded-sm text-sm font-medium text-foreground transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
            >
              {entry.targetTitle}
            </a>
            <span dir="auto" className="text-muted-foreground">
              {entry.targetAuthorDisplayName}
              {entry.targetAuthorHandle ? ` (@${entry.targetAuthorHandle})` : ""}
            </span>
            <span className="text-muted-foreground">{formatRelativeTime(entry.updatedAt)}</span>
          </div>

          {entry.targetExcerpt && (
            <p dir="auto" className="m-0 line-clamp-2 text-muted-foreground">
              {entry.targetExcerpt}
            </p>
          )}

          {entry.spamSignals.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              {entry.spamSignals.map((signal) => (
                <Badge key={signal} variant="outline" className="text-[11px]">
                  {labelSpamSignal(signal)}
                </Badge>
              ))}
            </div>
          )}

          {entry.reports.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1 border-l-2 border-border/70 pl-2.5 p-0 text-muted-foreground">
              {entry.reports.slice(0, 3).map((report) => (
                <li key={report.id} className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                  <span dir="auto" className="font-medium text-foreground">
                    {report.reporterDisplayName}
                  </span>
                  <span className="text-[11px]">
                    ({t(`community.moderation.reportCategories.${report.reasonCategory}`)})
                  </span>
                  <span dir="auto">{report.reason}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p dir="auto" className="m-0 text-muted-foreground">
              {entry.latestReason}
            </p>
          )}

          {entry.targetKind === "comment" && entry.parentVisibility === "hidden" && (
            <span className="text-[11px] text-muted-foreground">
              {t("community.moderation.parentHiddenNote")}
            </span>
          )}
          {entry.boardArchived && (
            <span className="text-[11px] text-muted-foreground">
              {t("community.moderation.boardArchivedNote")}
            </span>
          )}

          {entry.resolutionReason && (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-muted-foreground">
              {entry.resolvedByDisplayName && (
                <span>
                  {t("community.moderation.resolvedBy", { actor: entry.resolvedByDisplayName })}
                </span>
              )}
              <span dir="auto" className="text-foreground">
                {entry.resolutionReason}
              </span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {entry.disposition === "open" && (
            <IconButton
              size="icon-xs"
              label={t("community.moderation.actions.dismiss")}
              onClick={() =>
                triggerDecision("dismiss", t("community.moderation.actions.dismiss"), false)
              }
            >
              <CheckCircle2 />
            </IconButton>
          )}
          {canToggleVisibility && (
            <IconButton
              size="icon-xs"
              label={
                isHidden
                  ? t("community.moderation.actions.restore")
                  : t("community.moderation.actions.hide")
              }
              onClick={() =>
                triggerDecision(
                  isHidden ? "restore_content" : "hide_content",
                  isHidden
                    ? t("community.moderation.actions.restore")
                    : t("community.moderation.actions.hide"),
                  !isHidden,
                )
              }
            >
              {isHidden ? <Eye /> : <EyeOff />}
            </IconButton>
          )}
          {entry.parentVisibility !== "removed" && (
            <IconButton
              size="icon-xs"
              label={
                entry.discussionLocked
                  ? t("community.moderation.actions.unlockDiscussion")
                  : t("community.moderation.actions.lockDiscussion")
              }
              onClick={() =>
                triggerDecision(
                  entry.discussionLocked ? "unlock_discussion" : "lock_discussion",
                  entry.discussionLocked
                    ? t("community.moderation.actions.unlockDiscussion")
                    : t("community.moderation.actions.lockDiscussion"),
                  !entry.discussionLocked,
                )
              }
            >
              {entry.discussionLocked ? <Unlock /> : <Lock />}
            </IconButton>
          )}
          {canBoardSuspendTarget && (
            <IconButton
              size="icon-xs"
              label={
                entry.authorSuspendedOnBoard
                  ? t("community.moderation.actions.reinstateBoard")
                  : t("community.moderation.actions.suspendBoard")
              }
              onClick={() =>
                triggerDecision(
                  entry.authorSuspendedOnBoard ? "reinstate_board" : "suspend_board",
                  entry.authorSuspendedOnBoard
                    ? t("community.moderation.actions.reinstateBoard")
                    : t("community.moderation.actions.suspendBoard"),
                  !entry.authorSuspendedOnBoard,
                )
              }
            >
              {entry.authorSuspendedOnBoard ? <UserCheck /> : <UserX />}
            </IconButton>
          )}
          {canInstallationSuspendTarget && (
            <IconButton
              size="icon-xs"
              label={
                entry.authorSuspendedInstallation
                  ? t("community.moderation.actions.reinstateInstallation")
                  : t("community.moderation.actions.suspendInstallation")
              }
              onClick={() =>
                triggerDecision(
                  entry.authorSuspendedInstallation
                    ? "reinstate_installation"
                    : "suspend_installation",
                  entry.authorSuspendedInstallation
                    ? t("community.moderation.actions.reinstateInstallation")
                    : t("community.moderation.actions.suspendInstallation"),
                  !entry.authorSuspendedInstallation,
                )
              }
            >
              {entry.authorSuspendedInstallation ? <ShieldCheck /> : <ShieldBan />}
            </IconButton>
          )}
        </div>
      </div>
    </li>
  );
}

function ModerationQueueExtraPage({
  boardSlug,
  filterType,
  disposition,
  cursor,
  needle,
  isOwner,
  onNavigate,
  onOpenModerationAction,
  onDecide,
  onHasMore,
}: {
  boardSlug: string | undefined;
  filterType: ModerationQueueFilterType | null;
  disposition: ModerationDisposition | null;
  cursor: QueueCursor;
  needle: string;
  isOwner: boolean;
  onNavigate: (path: string) => void;
  onOpenModerationAction: (request: ModerationActionRequest) => void;
  onDecide: (input: {
    queueItemId: string;
    expectedVersion: number;
    action: ModerationDecisionAction;
    reason: string;
  }) => Promise<unknown>;
  onHasMore?: ((next: QueueCursor) => void) | undefined;
}) {
  const typeFilters = queueQueryFilters(filterType);
  const result = useQuery(api.moderation.listQueue, {
    ...(boardSlug ? { boardSlug } : {}),
    ...typeFilters,
    ...(disposition ? { disposition } : {}),
    beforeCreatedAt: cursor.beforeCreatedAt,
    ...(cursor.beforeId ? { beforeId: cursor.beforeId } : {}),
    limit: 25,
  });

  if (result === undefined) {
    return (
      <li className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
        <Spinner />
        <span>{t("community.state.loading")}</span>
      </li>
    );
  }

  const visible = result.entries.filter((entry) => matchesNeedle(entry, needle));
  return (
    <>
      {visible.map((entry) => (
        <QueueEntryRow
          key={entry.id}
          entry={entry}
          isOwner={isOwner}
          onNavigate={onNavigate}
          onOpenModerationAction={onOpenModerationAction}
          onDecide={onDecide}
        />
      ))}
      {result.hasMore && result.nextBeforeCreatedAt !== undefined && onHasMore && (
        <li className="py-3">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              if (result.nextBeforeCreatedAt !== undefined) {
                onHasMore({
                  beforeCreatedAt: result.nextBeforeCreatedAt,
                  ...(result.nextBeforeId ? { beforeId: result.nextBeforeId } : {}),
                });
              }
            }}
          >
            {t("community.moderation.loadOlderQueue")}
          </Button>
        </li>
      )}
    </>
  );
}

export function ModerationQueueSection({
  boardSlug,
  filterType,
  disposition,
  needle,
  isOwner,
  onNavigate,
  onOpenModerationAction,
}: {
  boardSlug: string | undefined;
  filterType: ModerationQueueFilterType | null;
  disposition: ModerationDisposition | null;
  needle: string;
  isOwner: boolean;
  onNavigate: (path: string) => void;
  onOpenModerationAction: (request: ModerationActionRequest) => void;
}) {
  const decideQueueItem = useMutation(api.moderation.decideQueueItem);
  const setBoardSuspension = useMutation(api.moderation.setBoardSuspension);
  const typeFilters = queueQueryFilters(filterType);
  const filterKey = `${boardSlug ?? ""}:${filterType ?? ""}:${disposition ?? ""}`;
  const [cursorState, setCursorState] = useState<{ key: string; cursors: QueueCursor[] }>({
    key: filterKey,
    cursors: [],
  });
  const extraCursors = cursorState.key === filterKey ? cursorState.cursors : [];

  const firstPage = useQuery(api.moderation.listQueue, {
    ...(boardSlug ? { boardSlug } : {}),
    ...typeFilters,
    ...(disposition ? { disposition } : {}),
    limit: 25,
  });
  const boardSuspensions = useQuery(api.moderation.listBoardSuspensions, {
    ...(boardSlug ? { boardSlug } : {}),
    limit: 50,
  });

  const appendCursor = (nextCursor: QueueCursor) => {
    setCursorState((current) => {
      const existing = current.key === filterKey ? current.cursors : [];
      if (
        existing.some(
          (entry) =>
            entry.beforeCreatedAt === nextCursor.beforeCreatedAt &&
            entry.beforeId === nextCursor.beforeId,
        )
      ) {
        return current;
      }
      return { key: filterKey, cursors: [...existing, nextCursor] };
    });
  };

  const visibleFirst = (firstPage?.entries ?? []).filter((entry) => matchesNeedle(entry, needle));
  const hasAnyRows = visibleFirst.length > 0 || extraCursors.length > 0;
  const hasFirstPageMore =
    extraCursors.length === 0 &&
    Boolean(firstPage?.hasMore && firstPage.nextBeforeCreatedAt !== undefined);

  const visibleSuspensions = (boardSuspensions ?? []).filter((entry) => {
    if (!needle) return true;
    return `${entry.participantDisplayName} ${entry.participantHandle} ${entry.boardSlug} ${entry.boardName} ${entry.reason}`
      .toLowerCase()
      .includes(needle);
  });

  return (
    <>
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.moderation.heading")}
          </h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatNumber(visibleFirst.length)}
          </span>
        </div>

        {firstPage === undefined ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 border-t border-border/60 py-4 text-xs text-muted-foreground"
          >
            <Spinner />
            <span>{t("community.state.loading")}</span>
          </div>
        ) : hasAnyRows ? (
          <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
            {visibleFirst.map((entry) => (
              <QueueEntryRow
                key={entry.id}
                entry={entry}
                isOwner={isOwner}
                onNavigate={onNavigate}
                onOpenModerationAction={onOpenModerationAction}
                onDecide={(input) => decideQueueItem(input)}
              />
            ))}
            {extraCursors.map((cursor, index) => (
              <ModerationQueueExtraPage
                key={`${filterKey}:${cursor.beforeCreatedAt}:${cursor.beforeId ?? ""}`}
                boardSlug={boardSlug}
                filterType={filterType}
                disposition={disposition}
                cursor={cursor}
                needle={needle}
                isOwner={isOwner}
                onNavigate={onNavigate}
                onOpenModerationAction={onOpenModerationAction}
                onDecide={(input) => decideQueueItem(input)}
                onHasMore={index === extraCursors.length - 1 ? appendCursor : undefined}
              />
            ))}
          </ul>
        ) : (
          <Empty className="border-t border-border/60 py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Inbox />
              </EmptyMedia>
              <EmptyTitle>{t("community.moderation.emptyQueue")}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}

        {hasFirstPageMore && firstPage?.nextBeforeCreatedAt !== undefined && (
          <div className="py-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                if (firstPage.nextBeforeCreatedAt !== undefined) {
                  appendCursor({
                    beforeCreatedAt: firstPage.nextBeforeCreatedAt,
                    ...(firstPage.nextBeforeId ? { beforeId: firstPage.nextBeforeId } : {}),
                  });
                }
              }}
            >
              {t("community.moderation.loadOlderQueue")}
            </Button>
          </div>
        )}
      </section>

      <Separator />

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.moderation.boardSuspensionsHeading")}
          </h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatNumber(visibleSuspensions.length)}
          </span>
        </div>

        {boardSuspensions === undefined ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 border-t border-border/60 py-4 text-xs text-muted-foreground"
          >
            <Spinner />
            <span>{t("community.state.loading")}</span>
          </div>
        ) : visibleSuspensions.length > 0 ? (
          <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
            {visibleSuspensions.map((suspension) => (
              <li
                key={suspension.id}
                className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span dir="auto" className="text-sm font-medium text-foreground">
                      {suspension.participantDisplayName}
                    </span>
                    <span className="font-mono text-muted-foreground">
                      @{suspension.participantHandle}
                    </span>
                    <span className="font-mono text-muted-foreground">/{suspension.boardSlug}</span>
                    <Badge variant="destructive">{t("community.manage.suspendedBadge")}</Badge>
                  </div>
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-muted-foreground">
                    <span dir="auto">{suspension.reason}</span>
                    <span>{formatRelativeTime(suspension.suspendedAt)}</span>
                  </div>
                </div>
                <IconButton
                  size="icon-xs"
                  label={t("community.moderation.actions.reinstateBoard")}
                  onClick={() =>
                    onOpenModerationAction({
                      title: t("community.moderation.actions.reinstateBoard"),
                      targetSummary: `${suspension.participantDisplayName} (@${suspension.participantHandle}) · /${suspension.boardSlug}`,
                      onConfirm: async (reason) => {
                        await setBoardSuspension({
                          boardId: suspension.boardId,
                          participantHandle: suspension.participantHandle,
                          suspended: false,
                          reason,
                        });
                      },
                    })
                  }
                >
                  <UserCheck />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : (
          <p className="border-t border-border/60 pt-4 text-xs text-muted-foreground">
            {t("community.moderation.noBoardSuspensions")}
          </p>
        )}
      </section>
    </>
  );
}
