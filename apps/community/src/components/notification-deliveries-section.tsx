import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { AlertCircle, Inbox, RotateCw, X } from "lucide-react";
import { formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Spinner } from "@kanvil/ui/spinner";
import { api } from "../../convex/_generated/api";
import type {
  NotificationDeliveryStatus,
  NotificationEventKind,
  NotificationSuppressionReason,
} from "../../convex/exampleContent.ts";
import { formatCommunityError } from "../lib/auth-client.ts";
import { commentPath, itemPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { portalCaches, useCachedQuery } from "../lib/portal-cache.ts";

interface DeliveryCursor {
  beforeCreatedAt: number;
  beforeCreationTime?: number;
  beforeId?: string;
}

interface OperatorDeliveryView {
  id: string;
  eventKind: NotificationEventKind;
  boardId: string;
  boardSlug: string;
  boardName: string;
  feedbackItemId: string;
  itemSlug: string;
  itemTitle: string;
  commentId?: string;
  status: NotificationDeliveryStatus;
  suppressionReason?: NotificationSuppressionReason;
  attemptCount: number;
  maxAttempts: number;
  retryable: boolean;
  nextAttemptAt?: number;
  lastAttemptAt?: number;
  sentAt?: number;
  lastError?: string;
  lastHttpStatus?: number;
  createdAt: number;
  updatedAt: number;
}

function statusBadgeVariant(
  status: NotificationDeliveryStatus,
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "failed":
      return "destructive";
    case "retry_scheduled":
      return "outline";
    case "sent":
      return "secondary";
    default:
      return "outline";
  }
}

function matchesDeliveryNeedle(entry: OperatorDeliveryView, needle: string): boolean {
  if (!needle) return true;
  return [
    entry.boardName,
    entry.boardSlug,
    entry.itemTitle,
    entry.itemSlug,
    entry.eventKind,
    entry.status,
    entry.lastError ?? "",
    entry.suppressionReason ?? "",
  ]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

function DeliveryRow({
  entry,
  retrying,
  onRetry,
  onNavigate,
}: {
  entry: OperatorDeliveryView;
  retrying: boolean;
  onRetry: (deliveryId: string) => void;
  onNavigate: (path: string) => void;
}) {
  const targetHref =
    entry.eventKind === "comment_created" && entry.commentId
      ? commentPath(entry.boardSlug, entry.itemSlug, entry.commentId)
      : itemPath(entry.boardSlug, entry.itemSlug);
  const canRetry =
    (entry.status === "failed" || entry.status === "retry_scheduled") && entry.retryable;

  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3 text-xs">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge variant={statusBadgeVariant(entry.status)}>
            {t(`community.notifications.deliveryStatus.${entry.status}`)}
          </Badge>
          <Badge variant="outline">
            {t(`community.notifications.eventKind.${entry.eventKind}`)}
          </Badge>
          <span className="font-mono text-muted-foreground">/{entry.boardSlug}</span>
          <span className="text-muted-foreground tabular-nums">
            {t("community.notifications.deliveryAttempts", {
              attempts: entry.attemptCount,
              max: entry.maxAttempts,
            })}
          </span>
        </div>
        <a
          href={targetHref}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onNavigate(targetHref);
            }
          }}
          dir="auto"
          className="w-fit rounded-sm text-sm font-medium text-foreground transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
        >
          {entry.itemTitle}
        </a>
        {entry.suppressionReason && (
          <p className="m-0 text-muted-foreground">
            {t(`community.notifications.suppressionReason.${entry.suppressionReason}`)}
          </p>
        )}
        {entry.lastError && <p className="m-0 text-destructive">{entry.lastError}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2 text-muted-foreground">
        <time dateTime={new Date(entry.updatedAt).toISOString()}>
          {formatRelativeTime(entry.updatedAt)}
        </time>
        {canRetry && (
          <IconButton
            size="icon-xs"
            label={t("community.notifications.retryDelivery")}
            disabled={retrying}
            onClick={() => onRetry(entry.id)}
          >
            {retrying ? <Spinner /> : <RotateCw />}
          </IconButton>
        )}
      </div>
    </li>
  );
}

function OlderDeliveriesPage({
  boardSlug,
  status,
  cursor,
  needle,
  retryingId,
  onRetry,
  onNavigate,
  onLoadMore,
}: {
  boardSlug: string | undefined;
  status: NotificationDeliveryStatus | null;
  cursor: DeliveryCursor;
  needle: string;
  retryingId: string | null;
  onRetry: (deliveryId: string) => void;
  onNavigate: (path: string) => void;
  onLoadMore?: ((next: DeliveryCursor) => void) | undefined;
}) {
  const result = useQuery(api.notifications.listOperatorDeliveries, {
    ...(boardSlug ? { boardSlug } : {}),
    ...(status ? { status } : {}),
    beforeCreatedAt: cursor.beforeCreatedAt,
    ...(cursor.beforeCreationTime !== undefined
      ? { beforeCreationTime: cursor.beforeCreationTime }
      : {}),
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

  const visible = result.entries.filter((entry) => matchesDeliveryNeedle(entry, needle));
  return (
    <>
      {visible.map((entry) => (
        <DeliveryRow
          key={entry.id}
          entry={entry}
          retrying={retryingId === entry.id}
          onRetry={onRetry}
          onNavigate={onNavigate}
        />
      ))}
      {result.hasMore && result.nextBeforeCreatedAt !== undefined && onLoadMore && (
        <li className="py-3">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              if (result.nextBeforeCreatedAt !== undefined) {
                onLoadMore({
                  beforeCreatedAt: result.nextBeforeCreatedAt,
                  ...(result.nextBeforeCreationTime !== undefined
                    ? { beforeCreationTime: result.nextBeforeCreationTime }
                    : {}),
                  ...(result.nextBeforeId ? { beforeId: result.nextBeforeId } : {}),
                });
              }
            }}
          >
            {t("community.manage.loadOlderAudit")}
          </Button>
        </li>
      )}
    </>
  );
}

export function NotificationDeliveriesSection({
  boardSlug,
  status,
  needle,
  showHeading = true,
  onNavigate,
}: {
  boardSlug: string | undefined;
  status: NotificationDeliveryStatus | null;
  needle: string;
  showHeading?: boolean;
  onNavigate: (path: string) => void;
}) {
  const filterKey = `${boardSlug ?? ""}:${status ?? ""}`;
  const [cursorState, setCursorState] = useState<{ key: string; cursors: DeliveryCursor[] }>({
    key: filterKey,
    cursors: [],
  });
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const retryMutation = useMutation(api.notifications.retryDelivery);

  const firstPage = useCachedQuery(
    api.notifications.listOperatorDeliveries,
    {
      ...(boardSlug ? { boardSlug } : {}),
      ...(status ? { status } : {}),
      limit: 25,
    },
    portalCaches.operatorDeliveries,
  );

  const extraCursors = cursorState.key === filterKey ? cursorState.cursors : [];

  const appendCursor = (nextCursor: DeliveryCursor) => {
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

  const handleRetry = async (deliveryId: string) => {
    setRetryingId(deliveryId);
    setRetryError(null);
    try {
      await retryMutation({ deliveryId });
    } catch (error) {
      setRetryError(formatCommunityError(error));
    } finally {
      setRetryingId(null);
    }
  };

  if (firstPage === undefined) {
    return (
      <section className="flex flex-col gap-3">
        {showHeading && (
          <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.notifications.operatorHeading")}
          </h2>
        )}
        <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
          <Spinner />
          <span>{t("community.state.loading")}</span>
        </div>
      </section>
    );
  }

  const visibleFirst = firstPage.entries.filter((entry) => matchesDeliveryNeedle(entry, needle));
  const summaryStatuses: readonly NotificationDeliveryStatus[] = [
    "queued",
    "retry_scheduled",
    "sent",
    "failed",
    "suppressed",
  ];

  return (
    <section
      aria-labelledby={showHeading ? "notification-deliveries-heading" : undefined}
      aria-label={showHeading ? undefined : t("community.notifications.operatorHeading")}
      className="flex flex-col gap-4"
    >
      {showHeading && (
        <h2
          id="notification-deliveries-heading"
          className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase"
        >
          {t("community.notifications.operatorHeading")}
        </h2>
      )}
      <dl className="m-0 grid grid-cols-2 divide-y divide-border/50 border-y border-border/60 sm:grid-cols-5 sm:divide-x sm:divide-y-0">
        {summaryStatuses.map((key) => {
          const active = status === key;
          const count = firstPage.counts[key];
          const tone =
            key === "failed" && count > 0
              ? "text-destructive"
              : key === "sent" && count > 0
                ? "text-[var(--success)]"
                : key === "retry_scheduled" && count > 0
                  ? "text-[var(--warning)]"
                  : "text-foreground";
          return (
            <div
              key={key}
              className={`flex flex-col items-start gap-0.5 px-3 py-2.5 ${active ? "bg-primary/8" : ""}`}
            >
              <dt className="text-[10.5px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
                {t(`community.notifications.deliveryStatus.${key}`)}
              </dt>
              <dd className={`m-0 text-lg font-semibold tabular-nums ${tone}`}>
                {formatNumber(count)}
              </dd>
            </div>
          );
        })}
      </dl>

      {!firstPage.mailConfigured && (
        <Alert>
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{t("community.notifications.mailUnavailable")}</AlertDescription>
        </Alert>
      )}

      {retryError && (
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{retryError}</AlertDescription>
          <AlertAction className="top-1/2 -translate-y-1/2">
            <IconButton label={t("shell.primitive.close")} onClick={() => setRetryError(null)}>
              <X />
            </IconButton>
          </AlertAction>
        </Alert>
      )}

      {visibleFirst.length > 0 || extraCursors.length > 0 ? (
        <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
          {visibleFirst.map((entry) => (
            <DeliveryRow
              key={entry.id}
              entry={entry}
              retrying={retryingId === entry.id}
              onRetry={(id) => void handleRetry(id)}
              onNavigate={onNavigate}
            />
          ))}
          {extraCursors.map((cursor, index) => (
            <OlderDeliveriesPage
              key={`${cursor.beforeCreatedAt}:${cursor.beforeId ?? ""}`}
              boardSlug={boardSlug}
              status={status}
              cursor={cursor}
              needle={needle}
              retryingId={retryingId}
              onRetry={(id) => void handleRetry(id)}
              onNavigate={onNavigate}
              onLoadMore={index === extraCursors.length - 1 ? appendCursor : undefined}
            />
          ))}
          {extraCursors.length === 0 &&
            firstPage.hasMore &&
            firstPage.nextBeforeCreatedAt !== undefined && (
              <li className="py-3">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    if (firstPage.nextBeforeCreatedAt !== undefined) {
                      appendCursor({
                        beforeCreatedAt: firstPage.nextBeforeCreatedAt,
                        ...(firstPage.nextBeforeCreationTime !== undefined
                          ? { beforeCreationTime: firstPage.nextBeforeCreationTime }
                          : {}),
                        ...(firstPage.nextBeforeId ? { beforeId: firstPage.nextBeforeId } : {}),
                      });
                    }
                  }}
                >
                  {t("community.manage.loadOlderAudit")}
                </Button>
              </li>
            )}
        </ul>
      ) : (
        <Empty className="border-t border-border/60 py-8">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Inbox />
            </EmptyMedia>
            <EmptyTitle>{t("community.notifications.noDeliveries")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </section>
  );
}
