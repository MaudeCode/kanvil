import { Component, useState, type ErrorInfo, type FormEvent, type ReactNode } from "react";
import { useConvex, useMutation, useQuery } from "convex/react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Inbox,
  LogIn,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  ShieldMinus,
  ShieldPlus,
  SlidersHorizontal,
  UserCheck,
  UserMinus,
  UserPlus,
  UserX,
  X,
} from "lucide-react";
import { formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@kanvil/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@kanvil/ui/dropdown-menu";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@kanvil/ui/popover";
import { Separator } from "@kanvil/ui/separator";
import { Spinner } from "@kanvil/ui/spinner";
import { api } from "../../convex/_generated/api";
import { boardVotingModes, type BoardVotingMode } from "../../convex/exampleContent.ts";
import { communityAuditActions, type CommunityAuditAction } from "../../convex/policy.ts";
import { extractCommunityError, formatCommunityError } from "../lib/auth-client.ts";
import { COMMUNITY_ACCENT_PRESETS, parseAccentColor } from "../lib/config.ts";
import {
  boardPath,
  moderationDispositions,
  moderationQueueFilterTypes,
  notificationDeliveryStatuses,
  type ManageFilterState,
} from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import type { AuthenticatedViewer, PortalViewer } from "./auth-dialog.tsx";
import { ModerationReasonDialog, type ModerationActionRequest } from "./moderation-dialogs.tsx";
import { ModerationQueueSection } from "./moderation-queue-section.tsx";
import { NotificationDeliveriesSection } from "./notification-deliveries-section.tsx";
import { BrandAvatar } from "./portal-shell.tsx";

function labelAuditAction(action: string): string {
  switch (action) {
    case "bootstrap_token.issue":
      return t("community.manage.auditAction.bootstrapTokenIssue");
    case "owner.bootstrap":
      return t("community.manage.auditAction.ownerBootstrap");
    case "owner.grant":
      return t("community.manage.auditAction.ownerGrant");
    case "owner.revoke":
      return t("community.manage.auditAction.ownerRevoke");
    case "board_grant.grant":
      return t("community.manage.auditAction.boardGrant");
    case "board_grant.revoke":
      return t("community.manage.auditAction.boardRevoke");
    case "participant.suspend":
      return t("community.manage.auditAction.participantSuspend");
    case "participant.unsuspend":
      return t("community.manage.auditAction.participantUnsuspend");
    case "settings.update":
      return t("community.manage.auditAction.settingsUpdate");
    case "board.create":
      return t("community.manage.auditAction.boardCreate");
    case "board.update_policy":
      return t("community.manage.auditAction.boardUpdatePolicy");
    case "feedback.delete":
      return t("community.manage.auditAction.feedbackDelete");
    case "moderation.report_dismiss":
      return t("community.manage.auditAction.moderationReportDismiss");
    case "moderation.content_hide":
      return t("community.manage.auditAction.moderationContentHide");
    case "moderation.content_restore":
      return t("community.manage.auditAction.moderationContentRestore");
    case "moderation.discussion_lock":
      return t("community.manage.auditAction.moderationDiscussionLock");
    case "moderation.discussion_unlock":
      return t("community.manage.auditAction.moderationDiscussionUnlock");
    case "moderation.board_suspend":
      return t("community.manage.auditAction.moderationBoardSuspend");
    case "moderation.board_reinstate":
      return t("community.manage.auditAction.moderationBoardReinstate");
    case "notification.delivery_retry":
      return t("community.manage.auditAction.notificationDeliveryRetry");
    default:
      return action;
  }
}

function formatAuditSummary(entry: {
  action: string;
  targetDisplayName?: string;
  targetHandle?: string;
  boardName?: string;
  boardSlug?: string;
  summary: string;
}): string {
  const target = entry.targetDisplayName ?? entry.targetHandle ?? "";
  const board = entry.boardName ?? entry.boardSlug ?? "";
  switch (entry.action) {
    case "bootstrap_token.issue":
      return t("community.manage.auditSummary.bootstrapTokenIssue");
    case "owner.bootstrap":
      return t("community.manage.auditSummary.ownerBootstrap", { target });
    case "owner.grant":
      return t("community.manage.auditSummary.ownerGrant", { target });
    case "owner.revoke":
      return t("community.manage.auditSummary.ownerRevoke", { target });
    case "board_grant.grant":
      return t("community.manage.auditSummary.boardGrant", { board, target });
    case "board_grant.revoke":
      return t("community.manage.auditSummary.boardRevoke", { board, target });
    case "participant.suspend":
      return t("community.manage.auditSummary.participantSuspend", { target });
    case "participant.unsuspend":
      return t("community.manage.auditSummary.participantUnsuspend", { target });
    case "settings.update":
      return t("community.manage.auditSummary.settingsUpdate");
    case "board.create":
      return t("community.manage.auditSummary.boardCreate", { board });
    case "board.update_policy":
      return t("community.manage.auditSummary.boardUpdatePolicy", { board });
    case "feedback.delete":
      return t("community.manage.auditSummary.feedbackDelete", { board });
    case "moderation.report_dismiss":
      return t("community.manage.auditSummary.moderationReportDismiss", { board });
    case "moderation.content_hide":
      return t("community.manage.auditSummary.moderationContentHide", { board });
    case "moderation.content_restore":
      return t("community.manage.auditSummary.moderationContentRestore", { board });
    case "moderation.discussion_lock":
      return t("community.manage.auditSummary.moderationDiscussionLock", { board });
    case "moderation.discussion_unlock":
      return t("community.manage.auditSummary.moderationDiscussionUnlock", { board });
    case "moderation.board_suspend":
      return t("community.manage.auditSummary.moderationBoardSuspend", { board, target });
    case "moderation.board_reinstate":
      return t("community.manage.auditSummary.moderationBoardReinstate", { board, target });
    case "notification.delivery_retry":
      return t("community.manage.auditSummary.notificationDeliveryRetry", { board });
    default:
      return entry.summary;
  }
}

interface AuditLogEntryItem {
  id: string;
  action: string;
  actorHandle?: string;
  actorDisplayName?: string;
  targetHandle?: string;
  targetDisplayName?: string;
  boardId?: string;
  boardSlug?: string;
  boardName?: string;
  summary: string;
  createdAt: number;
}

interface AuditCursor {
  beforeCreatedAt: number;
  beforeId?: string;
}

function AuditTrailPage({
  boardId,
  action,
  cursor,
  needle,
  onHasEntries,
}: {
  boardId: string | undefined;
  action: CommunityAuditAction | undefined;
  cursor: AuditCursor;
  needle: string;
  onHasEntries?: ((next: AuditCursor) => void) | undefined;
}) {
  const result = useQuery(api.access.listAuditLogs, {
    ...(boardId ? { boardId } : {}),
    ...(action ? { action } : {}),
    beforeCreatedAt: cursor.beforeCreatedAt,
    ...(cursor.beforeId ? { beforeId: cursor.beforeId } : {}),
    limit: 50,
  });

  if (result === undefined) {
    return (
      <li className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
        <Spinner />
        <span>{t("community.state.loading")}</span>
      </li>
    );
  }

  const visible = result.entries.filter((entry) => {
    if (!needle) return true;
    const localizedSummary = formatAuditSummary(entry);
    return `${entry.action} ${localizedSummary} ${entry.actorDisplayName ?? ""} ${entry.boardSlug ?? ""} ${entry.boardName ?? ""}`
      .toLowerCase()
      .includes(needle);
  });

  return (
    <>
      {visible.map((entry) => (
        <li
          key={entry.id}
          className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3 text-xs"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge variant="outline">{labelAuditAction(entry.action)}</Badge>
            <span dir="auto" className="text-foreground">
              {formatAuditSummary(entry)}
            </span>
            {entry.boardSlug && (
              <span className="font-mono text-muted-foreground">/{entry.boardSlug}</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2 text-muted-foreground">
            {entry.actorDisplayName && <span dir="auto">{entry.actorDisplayName}</span>}
            <span>{formatRelativeTime(entry.createdAt)}</span>
          </div>
        </li>
      ))}
      {result.hasMore && result.nextBeforeCreatedAt !== undefined && onHasEntries && (
        <li className="py-3">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              if (result.nextBeforeCreatedAt !== undefined) {
                onHasEntries({
                  beforeCreatedAt: result.nextBeforeCreatedAt,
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

function AuditTrailSection({
  boardId,
  action,
  needle,
  fallbackEntries,
}: {
  boardId: string | undefined;
  action: CommunityAuditAction | undefined;
  needle: string;
  fallbackEntries: readonly AuditLogEntryItem[];
}) {
  const filterKey = `${boardId ?? ""}:${action ?? ""}`;
  const [cursorState, setCursorState] = useState<{ key: string; cursors: AuditCursor[] }>({
    key: filterKey,
    cursors: [],
  });
  const extraCursors = cursorState.key === filterKey ? cursorState.cursors : [];

  const firstPage = useQuery(api.access.listAuditLogs, {
    ...(boardId ? { boardId } : {}),
    ...(action ? { action } : {}),
    limit: 50,
  });

  const baseEntries = firstPage ? firstPage.entries : fallbackEntries;
  const visibleFirst = baseEntries.filter((entry) => {
    if (!needle) return true;
    const localizedSummary = formatAuditSummary(entry);
    return `${entry.action} ${localizedSummary} ${entry.actorDisplayName ?? ""} ${entry.boardSlug ?? ""} ${entry.boardName ?? ""}`
      .toLowerCase()
      .includes(needle);
  });

  const appendCursor = (nextCursor: AuditCursor) => {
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

  const hasFirstPageMore =
    extraCursors.length === 0 &&
    Boolean(firstPage?.hasMore && firstPage.nextBeforeCreatedAt !== undefined);
  const hasAnyRows = visibleFirst.length > 0 || extraCursors.length > 0;

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
          {t("community.manage.auditHeading")}
        </h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatNumber(visibleFirst.length)}
        </span>
      </div>
      {hasAnyRows ? (
        <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
          {visibleFirst.map((entry) => (
            <li
              key={entry.id}
              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3 text-xs"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Badge variant="outline">{labelAuditAction(entry.action)}</Badge>
                <span dir="auto" className="text-foreground">
                  {formatAuditSummary(entry)}
                </span>
                {entry.boardSlug && (
                  <span className="font-mono text-muted-foreground">/{entry.boardSlug}</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2 text-muted-foreground">
                {entry.actorDisplayName && <span dir="auto">{entry.actorDisplayName}</span>}
                <span>{formatRelativeTime(entry.createdAt)}</span>
              </div>
            </li>
          ))}
          {extraCursors.map((cursor, index) => (
            <AuditTrailPage
              key={`${filterKey}:${cursor.beforeCreatedAt}:${cursor.beforeId ?? ""}`}
              boardId={boardId}
              action={action}
              cursor={cursor}
              needle={needle}
              onHasEntries={index === extraCursors.length - 1 ? appendCursor : undefined}
            />
          ))}
        </ul>
      ) : (
        <Empty className="border-t border-border/60 py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Inbox />
            </EmptyMedia>
            <EmptyTitle>{t("community.manage.noAuditEntries")}</EmptyTitle>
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
            {t("community.manage.loadOlderAudit")}
          </Button>
        </div>
      )}
    </section>
  );
}

class ManagementErrorBoundary extends Component<
  { children: ReactNode; onNavigate: (path: string) => void },
  { error: unknown }
> {
  override state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Refusal errors from restricted Convex queries are displayed inline.
  }

  override render() {
    if (this.state.error !== null) {
      return (
        <section className="flex flex-1 flex-col gap-5 animate-in fade-in-0">
          <BackToDirectoryLink onNavigate={this.props.onNavigate} />
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{formatCommunityError(this.state.error)}</AlertDescription>
          </Alert>
        </section>
      );
    }
    return this.props.children;
  }
}

function BackToDirectoryLink({ onNavigate }: { onNavigate: (path: string) => void }) {
  return (
    <a
      href="/"
      onClick={(event) => {
        if (isPlainLeftClick(event)) {
          event.preventDefault();
          onNavigate("/");
        }
      }}
      className="inline-flex w-fit items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ArrowLeft className="size-3.5" aria-hidden="true" />
      <span>{t("community.directory.backToDirectory")}</span>
    </a>
  );
}

function OwnerBootstrapSection({ onClaimed }: { onClaimed: () => void }) {
  const claimOwnerBootstrap = useMutation(api.access.claimOwnerBootstrap);
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await claimOwnerBootstrap({ token: trimmed });
      setToken("");
      onClaimed();
    } catch (error) {
      setErrorMessage(formatCommunityError(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="flex max-w-lg flex-col gap-4 border-t border-border/60 pt-6">
      <h2 className="text-base font-semibold tracking-[-0.015em] text-foreground">
        {t("community.manage.bootstrapHeading")}
      </h2>
      {errorMessage && (
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      )}
      <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="community-bootstrap-token"
            className="text-xs font-medium text-foreground"
          >
            {t("community.manage.bootstrapTokenLabel")}
          </label>
          <Input
            id="community-bootstrap-token"
            name="bootstrapToken"
            type="password"
            autoComplete="off"
            required
            placeholder={t("community.manage.bootstrapTokenPlaceholder")}
            value={token}
            onChange={(event) => setToken(event.target.value)}
            disabled={submitting}
          />
        </div>
        <div className="flex justify-start">
          <Button type="submit" disabled={submitting}>
            {submitting && <Spinner />}
            <span>
              {submitting
                ? t("community.manage.bootstrapClaiming")
                : t("community.manage.bootstrapSubmit")}
            </span>
          </Button>
        </div>
      </form>
    </section>
  );
}

function ManagementFilterPopover({
  filter,
  boards,
  hasActive,
  onChange,
}: {
  filter: ManageFilterState;
  boards: readonly { slug: string; name: string }[];
  hasActive: boolean;
  onChange: (next: ManageFilterState) => void;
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
          aria-label={t("community.manage.searchPlaceholder")}
          placeholder={t("community.manage.searchPlaceholder")}
          value={filter.q}
          onChange={(event) => onChange({ ...filter, q: event.target.value })}
        />
        {boards.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
              {t("community.manage.boardFilterLabel")}
            </span>
            <div className="flex flex-wrap gap-1">
              <Button
                size="xs"
                variant={filter.board === null ? "secondary" : "ghost"}
                onClick={() => onChange({ ...filter, board: null })}
              >
                {t("community.manage.allBoards")}
              </Button>
              {boards.map((board) => (
                <Button
                  key={board.slug}
                  size="xs"
                  variant={filter.board === board.slug ? "secondary" : "ghost"}
                  onClick={() =>
                    onChange({
                      ...filter,
                      board: filter.board === board.slug ? null : board.slug,
                    })
                  }
                >
                  {board.name}
                </Button>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.moderation.typeFilterLabel")}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant={filter.type === null ? "secondary" : "ghost"}
              onClick={() => onChange({ ...filter, type: null })}
            >
              {t("community.moderation.allTypes")}
            </Button>
            {moderationQueueFilterTypes.map((typeOption) => (
              <Button
                key={typeOption}
                size="xs"
                variant={filter.type === typeOption ? "secondary" : "ghost"}
                onClick={() =>
                  onChange({
                    ...filter,
                    type: filter.type === typeOption ? null : typeOption,
                  })
                }
              >
                {t(`community.moderation.types.${typeOption}`)}
              </Button>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.moderation.dispositionFilterLabel")}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant={filter.disposition === null ? "secondary" : "ghost"}
              onClick={() => onChange({ ...filter, disposition: null })}
            >
              {t("community.moderation.allDispositions")}
            </Button>
            {moderationDispositions.map((dispositionOption) => (
              <Button
                key={dispositionOption}
                size="xs"
                variant={filter.disposition === dispositionOption ? "secondary" : "ghost"}
                onClick={() =>
                  onChange({
                    ...filter,
                    disposition:
                      filter.disposition === dispositionOption ? null : dispositionOption,
                  })
                }
              >
                {t(`community.moderation.dispositions.${dispositionOption}`)}
              </Button>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.notifications.deliveryStatusFilterLabel")}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant={filter.deliveryStatus === null ? "secondary" : "ghost"}
              onClick={() => onChange({ ...filter, deliveryStatus: null })}
            >
              {t("community.notifications.allDeliveryStatuses")}
            </Button>
            {notificationDeliveryStatuses.map((statusOption) => (
              <Button
                key={statusOption}
                size="xs"
                variant={filter.deliveryStatus === statusOption ? "secondary" : "ghost"}
                onClick={() =>
                  onChange({
                    ...filter,
                    deliveryStatus: filter.deliveryStatus === statusOption ? null : statusOption,
                  })
                }
              >
                {t(`community.notifications.deliveryStatus.${statusOption}`)}
              </Button>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.manage.actionFilterLabel")}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant={filter.action === null ? "secondary" : "ghost"}
              onClick={() => onChange({ ...filter, action: null })}
            >
              {t("community.manage.allActions")}
            </Button>
            {communityAuditActions.map((action) => (
              <Button
                key={action}
                size="xs"
                variant={filter.action === action ? "secondary" : "ghost"}
                onClick={() =>
                  onChange({
                    ...filter,
                    action: filter.action === action ? null : action,
                  })
                }
              >
                {labelAuditAction(action)}
              </Button>
            ))}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface ManagedBoardDraft {
  name: string;
  summary: string;
  brandMarkUrl: string;
  accentColor: string;
  categories: string[];
  published: boolean;
  submissionsEnabled: boolean;
  discussionsEnabled: boolean;
  votingMode: BoardVotingMode;
  archived: boolean;
}

interface ManagedBoardItem {
  id: string;
  slug: string;
  name: string;
  summary: string;
  brandMarkUrl?: string;
  accentColor?: string;
  categories: readonly string[];
  published: boolean;
  archived: boolean;
  submissionsEnabled: boolean;
  discussionsEnabled: boolean;
  votingEnabled: boolean;
  votingMode: BoardVotingMode;
  version: number;
}

const isBoardVotingMode = (value: string): value is BoardVotingMode =>
  boardVotingModes.some((candidate) => candidate === value);

function BoardSettingsFields({
  idPrefix,
  draft,
  onChange,
  busy,
  showArchivedToggle,
}: {
  idPrefix: string;
  draft: ManagedBoardDraft;
  onChange: (updater: (current: ManagedBoardDraft) => ManagedBoardDraft) => void;
  busy: boolean;
  showArchivedToggle: boolean;
}) {
  const [categoryInput, setCategoryInput] = useState("");
  const safeAccent = parseAccentColor(draft.accentColor);

  const addCategory = () => {
    const trimmed = categoryInput.trim().replace(/\s+/g, " ");
    if (!trimmed) return;
    onChange((current) => {
      if (current.categories.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
        return current;
      }
      return { ...current, categories: [...current.categories, trimmed] };
    });
    setCategoryInput("");
  };

  return (
    <>
      <div className="flex items-center gap-3 border-b border-border/60 pb-3">
        <BrandAvatar
          name={draft.name || "C"}
          brandMarkUrl={draft.brandMarkUrl || null}
          accentColor={safeAccent}
          size="lg"
        />
        <div className="min-w-0 flex-1">
          <div dir="auto" className="truncate text-sm font-semibold text-foreground">
            {draft.name.trim() || t("community.manage.boardNamePlaceholder")}
          </div>
          <div dir="auto" className="truncate text-xs text-muted-foreground">
            {draft.summary.trim() || t("community.manage.boardSummaryPlaceholder")}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-name`} className="text-xs font-medium text-foreground">
          {t("community.manage.boardNameLabel")}
        </label>
        <Input
          id={`${idPrefix}-name`}
          required
          placeholder={t("community.manage.boardNamePlaceholder")}
          value={draft.name}
          onChange={(event) => onChange((current) => ({ ...current, name: event.target.value }))}
          disabled={busy}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-summary`} className="text-xs font-medium text-foreground">
          {t("community.manage.boardSummaryLabel")}
        </label>
        <Input
          id={`${idPrefix}-summary`}
          required
          placeholder={t("community.manage.boardSummaryPlaceholder")}
          value={draft.summary}
          onChange={(event) => onChange((current) => ({ ...current, summary: event.target.value }))}
          disabled={busy}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-logo`} className="text-xs font-medium text-foreground">
          {t("community.manage.boardLogoLabel")}
        </label>
        <Input
          id={`${idPrefix}-logo`}
          type="text"
          placeholder={t("community.manage.boardLogoPlaceholder")}
          value={draft.brandMarkUrl}
          onChange={(event) =>
            onChange((current) => ({ ...current, brandMarkUrl: event.target.value }))
          }
          disabled={busy}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-accent`} className="text-xs font-medium text-foreground">
          {t("community.manage.boardAccentLabel")}
        </label>
        <div className="flex flex-wrap items-center gap-2.5 py-0.5">
          {COMMUNITY_ACCENT_PRESETS.map((preset) => {
            const active = safeAccent?.toLowerCase() === preset;
            return (
              <button
                key={preset}
                type="button"
                aria-label={preset}
                aria-pressed={active}
                disabled={busy}
                onClick={() =>
                  onChange((current) => ({
                    ...current,
                    accentColor: active ? "" : preset,
                  }))
                }
                style={{ backgroundColor: preset }}
                className={`size-6 rounded-full transition-transform outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
                  active
                    ? "scale-110 ring-2 ring-foreground ring-offset-2 ring-offset-background"
                    : "opacity-85 hover:opacity-100"
                }`}
              />
            );
          })}
        </div>
        <div className="flex items-center gap-2">
          <Input
            id={`${idPrefix}-accent`}
            type="text"
            placeholder={t("community.manage.boardAccentPlaceholder")}
            value={draft.accentColor}
            onChange={(event) =>
              onChange((current) => ({ ...current, accentColor: event.target.value }))
            }
            disabled={busy}
          />
          {draft.accentColor && (
            <IconButton
              size="icon-xs"
              label={t("community.manage.clearAccent")}
              disabled={busy}
              onClick={() => onChange((current) => ({ ...current, accentColor: "" }))}
            >
              <X />
            </IconButton>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-category`} className="text-xs font-medium text-foreground">
          {t("community.manage.boardCategoriesLabel")}
        </label>
        <div className="flex items-center gap-1.5">
          <Input
            id={`${idPrefix}-category`}
            type="text"
            placeholder={t("community.manage.boardCategoriesPlaceholder")}
            value={categoryInput}
            onChange={(event) => setCategoryInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                addCategory();
              }
            }}
            disabled={busy}
          />
          <IconButton
            label={t("community.manage.addCategory")}
            disabled={busy || categoryInput.trim().length === 0}
            onClick={addCategory}
          >
            <Plus />
          </IconButton>
        </div>
        {draft.categories.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {draft.categories.map((category) => (
              <Badge key={category} variant="secondary" className="gap-1 pr-1">
                <span dir="auto">{category}</span>
                <button
                  type="button"
                  aria-label={t("community.manage.removeCategory", { category })}
                  disabled={busy}
                  onClick={() =>
                    onChange((current) => ({
                      ...current,
                      categories: current.categories.filter((entry) => entry !== category),
                    }))
                  }
                  className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <Button
          type="button"
          size="xs"
          variant={draft.published ? "secondary" : "ghost"}
          aria-pressed={draft.published}
          onClick={() => onChange((current) => ({ ...current, published: !current.published }))}
          disabled={busy}
        >
          {t("community.manage.togglePublished")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={draft.submissionsEnabled ? "secondary" : "ghost"}
          aria-pressed={draft.submissionsEnabled}
          onClick={() =>
            onChange((current) => ({
              ...current,
              submissionsEnabled: !current.submissionsEnabled,
            }))
          }
          disabled={busy}
        >
          {t("community.manage.toggleSubmissions")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={draft.discussionsEnabled ? "secondary" : "ghost"}
          aria-pressed={draft.discussionsEnabled}
          onClick={() =>
            onChange((current) => ({
              ...current,
              discussionsEnabled: !current.discussionsEnabled,
            }))
          }
          disabled={busy}
        >
          {t("community.manage.toggleDiscussions")}
        </Button>
        {showArchivedToggle && (
          <Button
            type="button"
            size="xs"
            variant={draft.archived ? "destructive" : "ghost"}
            aria-pressed={draft.archived}
            onClick={() => onChange((current) => ({ ...current, archived: !current.archived }))}
            disabled={busy}
          >
            {t("community.manage.toggleArchived")}
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-1.5 pt-1">
        <span className="text-xs font-medium text-foreground">
          {t("community.manage.votingModeLabel")}
        </span>
        <div
          role="group"
          aria-label={t("community.manage.votingModeLabel")}
          className="flex flex-wrap gap-1"
        >
          {boardVotingModes.map((mode) => {
            const active = draft.votingMode === mode;
            return (
              <Button
                key={mode}
                type="button"
                size="xs"
                variant={active ? "secondary" : "ghost"}
                aria-pressed={active}
                disabled={busy}
                onClick={() => onChange((current) => ({ ...current, votingMode: mode }))}
              >
                {t(`community.manage.votingMode.${mode}`)}
              </Button>
            );
          })}
        </div>
      </div>
    </>
  );
}

const emptyBoardDraft = (): ManagedBoardDraft => ({
  name: "",
  summary: "",
  brandMarkUrl: "",
  accentColor: "",
  categories: [],
  published: true,
  submissionsEnabled: true,
  discussionsEnabled: true,
  votingMode: "positive",
  archived: false,
});

function draftFromBoard(board: ManagedBoardItem): ManagedBoardDraft {
  return {
    name: board.name,
    summary: board.summary,
    brandMarkUrl: board.brandMarkUrl ?? "",
    accentColor: board.accentColor ?? "",
    categories: [...board.categories],
    published: board.published,
    submissionsEnabled: board.submissionsEnabled,
    discussionsEnabled: board.discussionsEnabled,
    votingMode: board.votingMode,
    archived: board.archived,
  };
}

function CreateBoardDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const createBoard = useMutation(api.access.createBoard);
  const [slug, setSlug] = useState("");
  const [draft, setDraft] = useState<ManagedBoardDraft>(emptyBoardDraft);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    try {
      await createBoard({
        slug,
        name: draft.name,
        summary: draft.summary,
        ...(draft.brandMarkUrl.trim() ? { brandMarkUrl: draft.brandMarkUrl.trim() } : {}),
        ...(draft.accentColor.trim() ? { accentColor: draft.accentColor.trim() } : {}),
        ...(draft.categories.length > 0 ? { categories: draft.categories } : {}),
        published: draft.published,
        submissionsEnabled: draft.submissionsEnabled,
        discussionsEnabled: draft.discussionsEnabled,
        votingMode: draft.votingMode,
      });
      setSlug("");
      setDraft(emptyBoardDraft());
      onCreated();
      onOpenChange(false);
    } catch (error) {
      setErrorMessage(formatCommunityError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setErrorMessage(null);
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-3 overflow-hidden sm:max-w-md">
        <DialogHeader className="shrink-0 pr-7">
          <DialogTitle>{t("community.manage.newBoard")}</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex min-h-0 flex-1 flex-col gap-3"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-0.5 py-0.5">
            {errorMessage && (
              <Alert variant="destructive">
                <AlertCircle aria-hidden="true" />
                <AlertDescription>{errorMessage}</AlertDescription>
              </Alert>
            )}
            <div className="flex flex-col gap-1.5">
              <label htmlFor="community-board-slug" className="text-xs font-medium text-foreground">
                {t("community.manage.boardSlugLabel")}
              </label>
              <Input
                id="community-board-slug"
                required
                placeholder={t("community.manage.boardSlugPlaceholder")}
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                disabled={busy}
              />
            </div>
            <BoardSettingsFields
              idPrefix="community-board"
              draft={draft}
              onChange={setDraft}
              busy={busy}
              showArchivedToggle={false}
            />
          </div>
          <DialogFooter className="shrink-0 py-3">
            <Button type="submit" disabled={busy}>
              {busy && <Spinner />}
              <span>
                {busy
                  ? t("community.manage.creatingBoard")
                  : t("community.manage.createBoardSubmit")}
              </span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditBoardDialog({
  board,
  isOwner,
  onOpenChange,
  onSaved,
}: {
  board: ManagedBoardItem | null;
  isOwner: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const updateBoardPolicy = useMutation(api.access.updateBoardPolicy);
  const [editorState, setEditorState] = useState<{
    expectedVersion: number;
    draft: ManagedBoardDraft;
  } | null>(() =>
    board ? { expectedVersion: board.version, draft: draftFromBoard(board) } : null,
  );
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [versionConflict, setVersionConflict] = useState(false);

  const activeEditor =
    board !== null
      ? (editorState ?? { expectedVersion: board.version, draft: draftFromBoard(board) })
      : null;

  const updateDraft = (updater: (current: ManagedBoardDraft) => ManagedBoardDraft) => {
    if (!activeEditor) return;
    setEditorState({
      expectedVersion: activeEditor.expectedVersion,
      draft: updater(activeEditor.draft),
    });
  };

  const reloadLatest = () => {
    if (!board) return;
    setEditorState({
      expectedVersion: board.version,
      draft: draftFromBoard(board),
    });
    setErrorMessage(null);
    setVersionConflict(false);
  };

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!board || !activeEditor) return;
    setBusy(true);
    setErrorMessage(null);
    setVersionConflict(false);
    try {
      const { draft, expectedVersion } = activeEditor;
      await updateBoardPolicy({
        boardId: board.id,
        expectedVersion,
        name: draft.name,
        summary: draft.summary,
        brandMarkUrl: draft.brandMarkUrl.trim() ? draft.brandMarkUrl.trim() : null,
        accentColor: draft.accentColor.trim() ? draft.accentColor.trim() : null,
        categories: draft.categories,
        published: draft.published,
        submissionsEnabled: draft.submissionsEnabled,
        discussionsEnabled: draft.discussionsEnabled,
        votingMode: draft.votingMode,
        ...(isOwner ? { archived: draft.archived } : {}),
      });
      setEditorState(null);
      onSaved();
      onOpenChange(false);
    } catch (error) {
      const extracted = extractCommunityError(error);
      setVersionConflict(extracted.code === "version_conflict");
      setErrorMessage(formatCommunityError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={board !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setEditorState(null);
          setErrorMessage(null);
          setVersionConflict(false);
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-3 overflow-hidden sm:max-w-md">
        <DialogHeader className="shrink-0 pr-7">
          <DialogTitle>
            {board
              ? `${t("community.manage.editBoard")} · ${board.name}`
              : t("community.manage.editBoard")}
          </DialogTitle>
        </DialogHeader>
        {board && activeEditor && (
          <form
            onSubmit={(event) => void handleSubmit(event)}
            className="flex min-h-0 flex-1 flex-col gap-3"
          >
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-0.5 py-0.5">
              {errorMessage && (
                <Alert variant="destructive">
                  <AlertCircle aria-hidden="true" />
                  <AlertDescription>{errorMessage}</AlertDescription>
                  {versionConflict && (
                    <AlertAction className="top-1/2 -translate-y-1/2">
                      <IconButton label={t("community.manage.reloadBoard")} onClick={reloadLatest}>
                        <RefreshCw />
                      </IconButton>
                    </AlertAction>
                  )}
                </Alert>
              )}
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="font-mono">/{board.slug}</span>
                <span className="tabular-nums">v{activeEditor.expectedVersion}</span>
              </div>
              <BoardSettingsFields
                idPrefix="community-edit-board"
                draft={activeEditor.draft}
                onChange={updateDraft}
                busy={busy}
                showArchivedToggle={isOwner}
              />
            </div>
            <DialogFooter className="shrink-0 py-3">
              <Button type="submit" disabled={busy}>
                {busy && <Spinner />}
                <span>
                  {busy ? t("community.auth.saving") : t("community.manage.saveBoardSubmit")}
                </span>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function GrantMaintainerDialog({
  board,
  participants,
  onOpenChange,
  onGranted,
}: {
  board: { id: string; name: string; maintainers: readonly { handle: string }[] } | null;
  participants: readonly {
    handle: string;
    displayName: string;
    suspended: boolean;
  }[];
  onOpenChange: (open: boolean) => void;
  onGranted: () => void;
}) {
  const grantBoardMaintainer = useMutation(api.access.grantBoardMaintainer);
  const [selectedHandle, setSelectedHandle] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const existingHandles = new Set(board?.maintainers.map((entry) => entry.handle) ?? []);
  const eligible = participants.filter(
    (participant) => !participant.suspended && !existingHandles.has(participant.handle),
  );
  const effectiveHandle =
    selectedHandle && eligible.some((candidate) => candidate.handle === selectedHandle)
      ? selectedHandle
      : (eligible[0]?.handle ?? "");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!board || !effectiveHandle) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      await grantBoardMaintainer({ boardId: board.id, participantHandle: effectiveHandle });
      onGranted();
      onOpenChange(false);
    } catch (error) {
      setErrorMessage(formatCommunityError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={board !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setErrorMessage(null);
          setSelectedHandle("");
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {board
              ? `${t("community.manage.grantMaintainer")} · ${board.name}`
              : t("community.manage.grantMaintainer")}
          </DialogTitle>
        </DialogHeader>
        {errorMessage && (
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        )}
        {eligible.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("community.manage.noEligibleAccounts")}
          </p>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="community-grant-maintainer-account"
                className="text-xs font-medium text-foreground"
              >
                {t("community.manage.selectAccountLabel")}
              </label>
              <select
                id="community-grant-maintainer-account"
                value={effectiveHandle}
                onChange={(event) => setSelectedHandle(event.target.value)}
                disabled={busy}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {eligible.map((participant) => (
                  <option key={participant.handle} value={participant.handle}>
                    {participant.displayName} (@{participant.handle})
                  </option>
                ))}
              </select>
            </div>
            <DialogFooter className="py-3">
              <Button type="submit" disabled={busy || !effectiveHandle}>
                {busy && <Spinner />}
                <span>{t("community.manage.grantSubmit")}</span>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function AuthorizedManagementContent({
  filter,
  onChangeFilter,
  onNavigate,
}: {
  filter: ManageFilterState;
  onChangeFilter: (next: ManageFilterState) => void;
  onNavigate: (path: string) => void;
}) {
  const convex = useConvex();
  const overview = useQuery(api.access.managementOverview, {});
  const updateBoardPolicy = useMutation(api.access.updateBoardPolicy);
  const revokeBoardMaintainer = useMutation(api.access.revokeBoardMaintainer);
  const grantOwner = useMutation(api.access.grantOwner);
  const revokeOwner = useMutation(api.access.revokeOwner);
  const setParticipantSuspension = useMutation(api.access.setParticipantSuspension);
  const updateInstallationSettings = useMutation(api.access.updateInstallationSettings);

  const [actionError, setActionError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [createBoardOpen, setCreateBoardOpen] = useState(false);
  const [editBoardId, setEditBoardId] = useState<string | null>(null);
  const [grantBoardId, setGrantBoardId] = useState<string | null>(null);
  const [moderationAction, setModerationAction] = useState<ModerationActionRequest | null>(null);
  const [participantPages, setParticipantPages] = useState<{
    extra: {
      handle: string;
      displayName: string;
      suspended: boolean;
      suspendedReason?: string;
      isOwner: boolean;
      maintainerBoardIds: string[];
    }[];
    hasMore: boolean;
    nextBeforeCreatedAt?: number;
    nextBeforeId?: string;
  } | null>(null);
  const [loadingMoreParticipants, setLoadingMoreParticipants] = useState(false);

  const [limitDraft, setLimitDraft] = useState<{
    accountMax?: string;
    accountWindowSec?: string;
    boardMax?: string;
    boardWindowSec?: string;
  }>({});
  const [limitsSaved, setLimitsSaved] = useState(false);

  const settings = overview?.installationSettings;
  const accountMax = limitDraft.accountMax ?? String(settings?.accountWriteLimitMax ?? 20);
  const accountWindowSec =
    limitDraft.accountWindowSec ??
    String(Math.round((settings?.accountWriteLimitWindowMs ?? 60_000) / 1000));
  const boardMax = limitDraft.boardMax ?? String(settings?.boardWriteLimitMax ?? 100);
  const boardWindowSec =
    limitDraft.boardWindowSec ??
    String(Math.round((settings?.boardWriteLimitWindowMs ?? 60_000) / 1000));

  if (overview === undefined) {
    return (
      <section
        role="status"
        aria-live="polite"
        className="flex items-center gap-2.5 py-6 text-sm text-muted-foreground"
      >
        <Spinner />
        <span>{t("community.state.loading")}</span>
      </section>
    );
  }

  const isOwner = overview.viewerRole === "owner";
  const needle = filter.q.trim().toLowerCase();
  const hasActiveFilters = Boolean(
    filter.q ||
    filter.board ||
    filter.action ||
    filter.type ||
    filter.disposition ||
    filter.deliveryStatus,
  );

  const filteredBoards = overview.boards.filter((board) => {
    if (filter.board && board.slug !== filter.board) return false;
    if (!needle) return true;
    const haystack = [
      board.name,
      board.slug,
      board.summary,
      ...board.maintainers.map((m) => `${m.displayName} ${m.handle}`),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });

  const seenHandles = new Set(overview.participants.map((participant) => participant.handle));
  const allParticipants = [
    ...overview.participants,
    ...(participantPages?.extra ?? []).filter(
      (participant) => !seenHandles.has(participant.handle),
    ),
  ];
  const hasMoreParticipants = participantPages
    ? participantPages.hasMore
    : overview.hasMoreParticipants;
  const nextParticipantsBeforeCreatedAt = participantPages
    ? participantPages.nextBeforeCreatedAt
    : overview.nextParticipantsBeforeCreatedAt;
  const nextParticipantsBeforeId = participantPages
    ? participantPages.nextBeforeId
    : overview.nextParticipantsBeforeId;

  async function handleLoadMoreParticipants() {
    if (
      !hasMoreParticipants ||
      loadingMoreParticipants ||
      nextParticipantsBeforeCreatedAt === undefined
    ) {
      return;
    }
    setLoadingMoreParticipants(true);
    try {
      const nextPage = await convex.query(api.access.listParticipants, {
        beforeCreatedAt: nextParticipantsBeforeCreatedAt,
        ...(nextParticipantsBeforeId ? { beforeId: nextParticipantsBeforeId } : {}),
        limit: 50,
      });
      setParticipantPages((current) => {
        const existing = current?.extra ?? [];
        const existingSet = new Set(existing.map((entry) => entry.handle));
        return {
          extra: [
            ...existing,
            ...nextPage.participants.filter((entry) => !existingSet.has(entry.handle)),
          ],
          hasMore: nextPage.hasMore,
          ...(nextPage.nextBeforeCreatedAt !== undefined
            ? { nextBeforeCreatedAt: nextPage.nextBeforeCreatedAt }
            : {}),
          ...(nextPage.nextBeforeId ? { nextBeforeId: nextPage.nextBeforeId } : {}),
        };
      });
    } catch (error) {
      setActionError(formatCommunityError(error));
    } finally {
      setLoadingMoreParticipants(false);
    }
  }

  const filteredParticipants = allParticipants.filter((participant) => {
    if (!needle) return true;
    return `${participant.displayName} ${participant.handle}`.toLowerCase().includes(needle);
  });

  const activeFilterBoard = filter.board
    ? overview.boards.find((candidate) => candidate.slug === filter.board)
    : undefined;
  const editBoardTarget = overview.boards.find((candidate) => candidate.id === editBoardId) ?? null;
  const grantBoardTarget =
    overview.boards.find((candidate) => candidate.id === grantBoardId) ?? null;

  async function runAction(key: string, fn: () => Promise<unknown>) {
    setBusyKey(key);
    setActionError(null);
    setLimitsSaved(false);
    try {
      await fn();
    } catch (error) {
      setActionError(formatCommunityError(error));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveLimits(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextAccountMax = Number.parseInt(accountMax, 10);
    const nextAccountWindowMs = Number.parseInt(accountWindowSec, 10) * 1000;
    const nextBoardMax = Number.parseInt(boardMax, 10);
    const nextBoardWindowMs = Number.parseInt(boardWindowSec, 10) * 1000;
    await runAction("limits", async () => {
      await updateInstallationSettings({
        accountWriteLimitMax: nextAccountMax,
        accountWriteLimitWindowMs: nextAccountWindowMs,
        boardWriteLimitMax: nextBoardMax,
        boardWriteLimitWindowMs: nextBoardWindowMs,
      });
      setLimitDraft({});
      setLimitsSaved(true);
    });
  }

  return (
    <section className="flex flex-1 flex-col gap-8 animate-in fade-in-0">
      <div className="flex flex-col gap-4">
        <BackToDirectoryLink onNavigate={onNavigate} />
        <div className="flex items-end justify-between gap-4">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h1 className="min-w-0 text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
              {t("community.manage.heading")}
            </h1>
            <Badge variant="secondary" className="gap-1">
              <Shield className="size-3" aria-hidden="true" />
              <span>
                {isOwner ? t("community.manage.roleOwner") : t("community.manage.roleMaintainer")}
              </span>
            </Badge>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {isOwner && (
              <IconButton
                label={t("community.manage.newBoard")}
                onClick={() => setCreateBoardOpen(true)}
              >
                <Plus />
              </IconButton>
            )}
            <ManagementFilterPopover
              filter={filter}
              boards={overview.boards}
              hasActive={hasActiveFilters}
              onChange={onChangeFilter}
            />
          </div>
        </div>

        {hasActiveFilters && (
          <div className="flex flex-wrap items-center gap-1.5">
            {filter.board && (
              <Badge variant="secondary" className="gap-1 pr-1">
                <span>{filter.board}</span>
                <button
                  type="button"
                  aria-label={t("community.feedback.removeFilter", {
                    label: t("community.manage.boardFilterLabel"),
                  })}
                  onClick={() => onChangeFilter({ ...filter, board: null })}
                  className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </Badge>
            )}
            {filter.type && (
              <Badge variant="secondary" className="gap-1 pr-1">
                <span>{t(`community.moderation.types.${filter.type}`)}</span>
                <button
                  type="button"
                  aria-label={t("community.feedback.removeFilter", {
                    label: t("community.moderation.typeFilterLabel"),
                  })}
                  onClick={() => onChangeFilter({ ...filter, type: null })}
                  className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </Badge>
            )}
            {filter.disposition && (
              <Badge variant="secondary" className="gap-1 pr-1">
                <span>{t(`community.moderation.dispositions.${filter.disposition}`)}</span>
                <button
                  type="button"
                  aria-label={t("community.feedback.removeFilter", {
                    label: t("community.moderation.dispositionFilterLabel"),
                  })}
                  onClick={() => onChangeFilter({ ...filter, disposition: null })}
                  className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </Badge>
            )}
            {filter.deliveryStatus && (
              <Badge variant="secondary" className="gap-1 pr-1">
                <span>{t(`community.notifications.deliveryStatus.${filter.deliveryStatus}`)}</span>
                <button
                  type="button"
                  aria-label={t("community.feedback.removeFilter", {
                    label: t("community.notifications.deliveryStatusFilterLabel"),
                  })}
                  onClick={() => onChangeFilter({ ...filter, deliveryStatus: null })}
                  className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </Badge>
            )}
            {filter.action && (
              <Badge variant="secondary" className="gap-1 pr-1">
                <span>{labelAuditAction(filter.action)}</span>
                <button
                  type="button"
                  aria-label={t("community.feedback.removeFilter", {
                    label: t("community.manage.actionFilterLabel"),
                  })}
                  onClick={() => onChangeFilter({ ...filter, action: null })}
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
              onClick={() =>
                onChangeFilter({
                  q: "",
                  board: null,
                  action: null,
                  type: null,
                  disposition: null,
                  deliveryStatus: null,
                })
              }
            >
              <X />
            </IconButton>
          </div>
        )}

        {actionError && (
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{actionError}</AlertDescription>
            <AlertAction className="top-1/2 -translate-y-1/2">
              <IconButton label={t("shell.primitive.close")} onClick={() => setActionError(null)}>
                <X />
              </IconButton>
            </AlertAction>
          </Alert>
        )}
      </div>

      {/* Moderation Queue & Board Suspensions */}
      <ModerationQueueSection
        boardSlug={filter.board ?? undefined}
        filterType={filter.type}
        disposition={filter.disposition}
        needle={needle}
        isOwner={isOwner}
        onNavigate={onNavigate}
        onOpenModerationAction={setModerationAction}
      />

      <Separator />

      {/* Boards & Maintainer Grants */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("community.manage.boardsHeading")}
          </h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatNumber(filteredBoards.length)}
          </span>
        </div>
        {filteredBoards.length > 0 ? (
          <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
            {filteredBoards.map((board) => {
              const href = boardPath(board.slug);
              return (
                <li key={board.id} className="flex flex-col gap-3 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <BrandAvatar
                          name={board.name}
                          brandMarkUrl={board.brandMarkUrl}
                          accentColor={board.accentColor}
                          size="sm"
                        />
                        <a
                          href={href}
                          onClick={(event) => {
                            if (isPlainLeftClick(event)) {
                              event.preventDefault();
                              onNavigate(href);
                            }
                          }}
                          dir="auto"
                          className="rounded-sm text-[15px] font-semibold text-foreground transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {board.name}
                        </a>
                        <span className="font-mono text-xs text-muted-foreground">
                          /{board.slug}
                        </span>
                        <Badge
                          variant={board.published && !board.archived ? "secondary" : "outline"}
                        >
                          {board.archived
                            ? t("community.manage.statusArchived")
                            : board.published
                              ? t("community.manage.statusPublished")
                              : t("community.manage.statusHidden")}
                        </Badge>
                      </div>
                      <p dir="auto" className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {board.summary}
                      </p>
                      {board.categories.length > 0 && (
                        <div className="mt-2 flex flex-wrap items-center gap-1">
                          {board.categories.map((category) => (
                            <Badge key={category} variant="outline" className="text-[11px]">
                              {category}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <IconButton
                        label={`${t("community.manage.editBoard")} · ${board.name}`}
                        onClick={() => setEditBoardId(board.id)}
                      >
                        <Pencil />
                      </IconButton>
                      {isOwner && (
                        <IconButton
                          label={`${t("community.manage.grantMaintainer")} · ${board.name}`}
                          onClick={() => setGrantBoardId(board.id)}
                        >
                          <UserPlus />
                        </IconButton>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant={board.published ? "secondary" : "ghost"}
                      aria-pressed={board.published}
                      disabled={busyKey !== null}
                      onClick={() =>
                        void runAction(`pub-${board.id}`, () =>
                          updateBoardPolicy({
                            boardId: board.id,
                            expectedVersion: board.version,
                            published: !board.published,
                          }),
                        )
                      }
                    >
                      {t("community.manage.togglePublished")}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={board.submissionsEnabled ? "secondary" : "ghost"}
                      aria-pressed={board.submissionsEnabled}
                      disabled={busyKey !== null}
                      onClick={() =>
                        void runAction(`sub-${board.id}`, () =>
                          updateBoardPolicy({
                            boardId: board.id,
                            expectedVersion: board.version,
                            submissionsEnabled: !board.submissionsEnabled,
                          }),
                        )
                      }
                    >
                      {t("community.manage.toggleSubmissions")}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={board.discussionsEnabled ? "secondary" : "ghost"}
                      aria-pressed={board.discussionsEnabled}
                      disabled={busyKey !== null}
                      onClick={() =>
                        void runAction(`disc-${board.id}`, () =>
                          updateBoardPolicy({
                            boardId: board.id,
                            expectedVersion: board.version,
                            discussionsEnabled: !board.discussionsEnabled,
                          }),
                        )
                      }
                    >
                      {t("community.manage.toggleDiscussions")}
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            type="button"
                            size="xs"
                            variant={board.votingMode !== "disabled" ? "secondary" : "ghost"}
                            disabled={busyKey !== null}
                          />
                        }
                      >
                        {`${t("community.manage.toggleVoting")}: ${t(`community.manage.votingMode.${board.votingMode}`)}`}
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="min-w-40">
                        <DropdownMenuRadioGroup
                          value={board.votingMode}
                          onValueChange={(value) => {
                            if (isBoardVotingMode(value) && value !== board.votingMode) {
                              void runAction(`vote-${board.id}`, () =>
                                updateBoardPolicy({
                                  boardId: board.id,
                                  expectedVersion: board.version,
                                  votingMode: value,
                                }),
                              );
                            }
                          }}
                        >
                          {boardVotingModes.map((mode) => (
                            <DropdownMenuRadioItem key={mode} value={mode}>
                              {t(`community.manage.votingMode.${mode}`)}
                            </DropdownMenuRadioItem>
                          ))}
                        </DropdownMenuRadioGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                    {isOwner && (
                      <Button
                        type="button"
                        size="xs"
                        variant={board.archived ? "destructive" : "ghost"}
                        aria-pressed={board.archived}
                        disabled={busyKey !== null}
                        onClick={() =>
                          void runAction(`arch-${board.id}`, () =>
                            updateBoardPolicy({
                              boardId: board.id,
                              expectedVersion: board.version,
                              archived: !board.archived,
                            }),
                          )
                        }
                      >
                        {t("community.manage.toggleArchived")}
                      </Button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground">
                      {t("community.manage.maintainersLabel")}:
                    </span>
                    {board.maintainers.length === 0 ? (
                      <span className="text-muted-foreground/80">
                        {t("community.manage.noMaintainers")}
                      </span>
                    ) : (
                      board.maintainers.map((maintainer) => (
                        <Badge key={maintainer.handle} variant="outline" className="gap-1.5 pr-1">
                          <span dir="auto">{maintainer.displayName}</span>
                          {maintainer.suspended && (
                            <span className="text-destructive">
                              ({t("community.manage.suspendedBadge")})
                            </span>
                          )}
                          {isOwner && (
                            <IconButton
                              size="icon-xs"
                              label={t("community.manage.revokeMaintainer", {
                                name: maintainer.displayName,
                              })}
                              disabled={busyKey !== null}
                              onClick={() =>
                                void runAction(`rev-${board.id}-${maintainer.handle}`, () =>
                                  revokeBoardMaintainer({
                                    boardId: board.id,
                                    participantHandle: maintainer.handle,
                                  }),
                                )
                              }
                            >
                              <UserMinus />
                            </IconButton>
                          )}
                        </Badge>
                      ))
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <Empty className="border-t border-border/60 py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Inbox />
              </EmptyMedia>
              <EmptyTitle>{t("community.manage.noBoards")}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
      </section>

      {/* Owner-only Accounts & Owners */}
      {isOwner && (
        <>
          <Separator />
          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
                {t("community.manage.accountsHeading")}
              </h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatNumber(filteredParticipants.length)}
              </span>
            </div>
            <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
              {filteredParticipants.map((participant) => (
                <li
                  key={participant.handle}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span dir="auto" className="truncate text-sm font-medium text-foreground">
                      {participant.displayName}
                    </span>
                    <span className="font-mono text-xs text-muted-foreground">
                      @{participant.handle}
                    </span>
                    <Badge variant={participant.isOwner ? "secondary" : "outline"}>
                      {participant.isOwner
                        ? t("community.manage.roleOwner")
                        : t("community.manage.roleMember")}
                    </Badge>
                    {participant.suspended && (
                      <Badge variant="destructive">{t("community.manage.suspendedBadge")}</Badge>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {participant.isOwner ? (
                      <IconButton
                        label={t("community.manage.revokeOwner", {
                          name: participant.displayName,
                        })}
                        disabled={busyKey !== null}
                        onClick={() =>
                          void runAction(`revoke-owner-${participant.handle}`, () =>
                            revokeOwner({ participantHandle: participant.handle }),
                          )
                        }
                      >
                        <ShieldMinus />
                      </IconButton>
                    ) : (
                      <IconButton
                        label={t("community.manage.grantOwner", {
                          name: participant.displayName,
                        })}
                        disabled={busyKey !== null || participant.suspended}
                        onClick={() =>
                          void runAction(`grant-owner-${participant.handle}`, () =>
                            grantOwner({ participantHandle: participant.handle }),
                          )
                        }
                      >
                        <ShieldPlus />
                      </IconButton>
                    )}
                    <IconButton
                      label={
                        participant.suspended
                          ? t("community.manage.restoreAccount", { name: participant.displayName })
                          : t("community.manage.suspendAccount", { name: participant.displayName })
                      }
                      disabled={busyKey !== null}
                      onClick={() =>
                        setModerationAction({
                          title: participant.suspended
                            ? t("community.moderation.actions.reinstateInstallation")
                            : t("community.moderation.actions.suspendInstallation"),
                          targetSummary: `${participant.displayName} (@${participant.handle})`,
                          destructive: !participant.suspended,
                          onConfirm: async (reason) => {
                            await setParticipantSuspension({
                              participantHandle: participant.handle,
                              suspended: !participant.suspended,
                              reason,
                            });
                          },
                        })
                      }
                    >
                      {participant.suspended ? <UserCheck /> : <UserX />}
                    </IconButton>
                  </div>
                </li>
              ))}
            </ul>
            {hasMoreParticipants && (
              <div className="py-1">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={loadingMoreParticipants}
                  onClick={() => void handleLoadMoreParticipants()}
                >
                  {loadingMoreParticipants
                    ? t("community.state.loading")
                    : t("community.feedback.loadMore")}
                </Button>
              </div>
            )}
          </section>

          <Separator />

          {/* Owner-only Installation Write Limits */}
          <section className="flex flex-col gap-3">
            <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
              {t("community.manage.limitsHeading")}
            </h2>
            <form
              onSubmit={(event) => void handleSaveLimits(event)}
              className="flex flex-col gap-4 border-t border-border/60 pt-4"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="community-limit-account-max"
                    className="text-xs font-medium text-foreground"
                  >
                    {t("community.manage.accountMaxLabel")}
                  </label>
                  <Input
                    id="community-limit-account-max"
                    type="number"
                    min={1}
                    max={1000}
                    required
                    value={accountMax}
                    onChange={(event) => {
                      setLimitDraft((current) => ({ ...current, accountMax: event.target.value }));
                      setLimitsSaved(false);
                    }}
                    disabled={busyKey !== null}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="community-limit-account-window"
                    className="text-xs font-medium text-foreground"
                  >
                    {t("community.manage.accountWindowLabel")}
                  </label>
                  <Input
                    id="community-limit-account-window"
                    type="number"
                    min={1}
                    max={86400}
                    required
                    value={accountWindowSec}
                    onChange={(event) => {
                      setLimitDraft((current) => ({
                        ...current,
                        accountWindowSec: event.target.value,
                      }));
                      setLimitsSaved(false);
                    }}
                    disabled={busyKey !== null}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="community-limit-board-max"
                    className="text-xs font-medium text-foreground"
                  >
                    {t("community.manage.boardMaxLabel")}
                  </label>
                  <Input
                    id="community-limit-board-max"
                    type="number"
                    min={1}
                    max={5000}
                    required
                    value={boardMax}
                    onChange={(event) => {
                      setLimitDraft((current) => ({ ...current, boardMax: event.target.value }));
                      setLimitsSaved(false);
                    }}
                    disabled={busyKey !== null}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="community-limit-board-window"
                    className="text-xs font-medium text-foreground"
                  >
                    {t("community.manage.boardWindowLabel")}
                  </label>
                  <Input
                    id="community-limit-board-window"
                    type="number"
                    min={1}
                    max={86400}
                    required
                    value={boardWindowSec}
                    onChange={(event) => {
                      setLimitDraft((current) => ({
                        ...current,
                        boardWindowSec: event.target.value,
                      }));
                      setLimitsSaved(false);
                    }}
                    disabled={busyKey !== null}
                  />
                </div>
              </div>
              <div className="flex items-center gap-3">
                <Button type="submit" size="sm" disabled={busyKey !== null}>
                  {busyKey === "limits" && <Spinner />}
                  <span>{t("community.manage.saveLimits")}</span>
                </Button>
                {limitsSaved && (
                  <span
                    role="status"
                    className="inline-flex items-center gap-1 text-xs text-primary"
                  >
                    <Check className="size-3.5" aria-hidden="true" />
                    {t("community.auth.saved")}
                  </span>
                )}
              </div>
            </form>
          </section>
        </>
      )}

      <Separator />

      {/* Notification Delivery Status & Retries */}
      <NotificationDeliveriesSection
        boardSlug={filter.board ?? undefined}
        status={filter.deliveryStatus}
        needle={needle}
        onNavigate={onNavigate}
      />

      <Separator />

      {/* Restricted Audit Trail */}
      <AuditTrailSection
        boardId={activeFilterBoard?.id}
        action={filter.action ?? undefined}
        needle={needle}
        fallbackEntries={overview.auditLogs}
      />

      <ModerationReasonDialog
        request={moderationAction}
        onOpenChange={(open) => {
          if (!open) setModerationAction(null);
        }}
      />

      <EditBoardDialog
        key={editBoardId ?? "closed"}
        board={editBoardTarget}
        isOwner={isOwner}
        onOpenChange={(open) => {
          if (!open) setEditBoardId(null);
        }}
        onSaved={() => setActionError(null)}
      />

      {isOwner && (
        <>
          <CreateBoardDialog
            open={createBoardOpen}
            onOpenChange={setCreateBoardOpen}
            onCreated={() => setActionError(null)}
          />
          <GrantMaintainerDialog
            board={grantBoardTarget}
            participants={allParticipants}
            onOpenChange={(open) => {
              if (!open) setGrantBoardId(null);
            }}
            onGranted={() => setActionError(null)}
          />
        </>
      )}
    </section>
  );
}

function AuthenticatedManagementView({
  viewer,
  filter,
  onChangeFilter,
  onNavigate,
}: {
  viewer: AuthenticatedViewer;
  filter: ManageFilterState;
  onChangeFilter: (next: ManageFilterState) => void;
  onNavigate: (path: string) => void;
}) {
  const access = viewer.access;
  if (!access) {
    return (
      <section
        role="status"
        aria-live="polite"
        className="flex items-center gap-2.5 py-6 text-sm text-muted-foreground"
      >
        <Spinner />
        <span>{t("community.state.loading")}</span>
      </section>
    );
  }

  if (access.suspended) {
    return (
      <section className="flex flex-1 flex-col gap-5 animate-in fade-in-0">
        <BackToDirectoryLink onNavigate={onNavigate} />
        <h1 className="text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
          {t("community.manage.heading")}
        </h1>
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{t("community.manage.error.accountSuspended")}</AlertDescription>
        </Alert>
      </section>
    );
  }

  if (!access.hasOwner) {
    return (
      <section className="flex flex-1 flex-col gap-5 animate-in fade-in-0">
        <BackToDirectoryLink onNavigate={onNavigate} />
        <h1 className="text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
          {t("community.manage.heading")}
        </h1>
        <OwnerBootstrapSection onClaimed={() => undefined} />
      </section>
    );
  }

  const hasGrant = access.isOwner || access.maintainerBoardIds.length > 0;
  if (!hasGrant) {
    return (
      <section className="flex flex-1 flex-col gap-5 animate-in fade-in-0">
        <BackToDirectoryLink onNavigate={onNavigate} />
        <h1 className="text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
          {t("community.manage.heading")}
        </h1>
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{t("community.manage.error.forbidden")}</AlertDescription>
        </Alert>
      </section>
    );
  }

  const resetKey = `${viewer.participant.handle}:${access.isOwner}:${access.maintainerBoardIds.join(",")}`;
  return (
    <ManagementErrorBoundary key={resetKey} onNavigate={onNavigate}>
      <AuthorizedManagementContent
        filter={filter}
        onChangeFilter={onChangeFilter}
        onNavigate={onNavigate}
      />
    </ManagementErrorBoundary>
  );
}

export function ManagementView({
  viewer,
  canSignIn,
  filter,
  onOpenSignIn,
  onChangeFilter,
  onNavigate,
}: {
  viewer: PortalViewer | undefined;
  canSignIn: boolean;
  filter: ManageFilterState;
  onOpenSignIn: () => void;
  onChangeFilter: (next: ManageFilterState) => void;
  onNavigate: (path: string) => void;
}) {
  if (viewer === undefined) {
    return (
      <section
        role="status"
        aria-live="polite"
        className="flex items-center gap-2.5 py-6 text-sm text-muted-foreground"
      >
        <Spinner />
        <span>{t("community.state.loading")}</span>
      </section>
    );
  }

  if (!viewer.authenticated) {
    return (
      <section className="flex flex-1 flex-col gap-5 animate-in fade-in-0">
        <BackToDirectoryLink onNavigate={onNavigate} />
        <h1 className="text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
          {t("community.manage.heading")}
        </h1>
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{t("community.manage.error.unauthenticated")}</AlertDescription>
          {canSignIn && (
            <AlertAction className="top-1/2 -translate-y-1/2">
              <IconButton label={t("community.auth.signIn")} onClick={onOpenSignIn}>
                <LogIn />
              </IconButton>
            </AlertAction>
          )}
        </Alert>
      </section>
    );
  }

  return (
    <AuthenticatedManagementView
      viewer={viewer}
      filter={filter}
      onChangeFilter={onChangeFilter}
      onNavigate={onNavigate}
    />
  );
}
