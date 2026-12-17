import { useState } from "react";
import { useConvex, useMutation, useQuery } from "convex/react";
import {
  AlertCircle,
  ArrowLeft,
  BellOff,
  Check,
  Inbox,
  LogIn,
  MessageSquare,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@kanvil/ui/popover";
import { Separator } from "@kanvil/ui/separator";
import { Spinner } from "@kanvil/ui/spinner";
import { api } from "../../convex/_generated/api";
import { COMMUNITY_INPUT_LIMITS } from "../../convex/policy.ts";
import { formatCommunityError } from "../lib/auth-client.ts";
import {
  boardPath,
  itemPath,
  sanitizeBoardSearchInput,
  type FollowingFilterState,
} from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import type { AuthenticatedViewer, PortalViewer } from "./auth-dialog.tsx";
import { BrandAvatar } from "./portal-shell.tsx";
import { KindBadge, StatusPill } from "./status-badge.tsx";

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

function PreferenceToggleRow({
  id,
  label,
  hint,
  checked,
  disabled,
  onToggle,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-col gap-0.5">
        <label htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
        </label>
        {hint && <p className="m-0 text-xs text-muted-foreground">{hint}</p>}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onToggle(!checked)}
        className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 ${
          checked ? "border-primary bg-primary" : "border-border bg-muted/80"
        }`}
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform ${
            checked ? "translate-x-4" : "translate-x-0"
          }`}
        />
      </button>
    </div>
  );
}

interface ExtraSubscriptionsState {
  filterKey: string;
  items: {
    id: string;
    boardId: string;
    boardSlug: string;
    boardName: string;
    boardBrandMarkUrl?: string;
    boardAccentColor?: string;
    feedbackItemId: string;
    itemSlug: string;
    itemTitle: string;
    itemKind: "bug" | "feature" | "suggestion";
    itemStatus: "under_review" | "planned" | "in_progress" | "shipped";
    itemCategory: string;
    commentCount: number;
    followedAt: number;
  }[];
  hasMore: boolean;
  nextBeforeCreatedAt?: number;
  nextBeforeId?: string;
}

function AuthenticatedFollowingView({
  viewer,
  filter,
  onChangeFilter,
  onNavigate,
}: {
  viewer: AuthenticatedViewer;
  filter: FollowingFilterState;
  onChangeFilter: (next: FollowingFilterState) => void;
  onNavigate: (path: string) => void;
}) {
  const convex = useConvex();
  const safeQuery = sanitizeBoardSearchInput(filter.q).trim();
  const filterKey = `${filter.board ?? ""}:${safeQuery}`;
  const listResult = useQuery(api.notifications.listMySubscriptions, {
    ...(filter.board ? { boardSlug: filter.board } : {}),
    ...(safeQuery ? { q: safeQuery } : {}),
    limit: 25,
  });
  const prefs = useQuery(api.notifications.getPreferences, {});
  const updatePreferences = useMutation(api.notifications.updatePreferences);
  const setFollowing = useMutation(api.notifications.setFollowing);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [savedPrefs, setSavedPrefs] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [extraState, setExtraState] = useState<ExtraSubscriptionsState | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  if (viewer.access?.suspended) {
    return (
      <section className="flex flex-1 flex-col gap-5 animate-in fade-in-0">
        <BackToDirectoryLink onNavigate={onNavigate} />
        <h1 className="text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
          {t("community.notifications.heading")}
        </h1>
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{t("community.manage.error.accountSuspended")}</AlertDescription>
        </Alert>
      </section>
    );
  }

  if (listResult === undefined || prefs === undefined) {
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

  const activeExtra = extraState?.filterKey === filterKey ? extraState : null;
  const seenIds = new Set<string>(listResult.subscriptions.map((sub) => sub.id));
  const subscriptions = [
    ...listResult.subscriptions,
    ...(activeExtra?.items ?? []).filter((sub) => !seenIds.has(sub.id)),
  ];
  const hasMore = activeExtra ? activeExtra.hasMore : listResult.hasMore;
  const nextBeforeCreatedAt = activeExtra
    ? activeExtra.nextBeforeCreatedAt
    : listResult.nextBeforeCreatedAt;
  const nextBeforeId = activeExtra ? activeExtra.nextBeforeId : listResult.nextBeforeId;
  const hasActiveFilters = Boolean(filter.q.trim() || filter.board);

  async function handleTogglePreference(
    patch: Partial<{
      emailEnabled: boolean;
      newReplyEnabled: boolean;
      statusChangeEnabled: boolean;
      releasePublishedEnabled: boolean;
    }>,
  ) {
    setBusyKey("prefs");
    setErrorMessage(null);
    setSavedPrefs(false);
    try {
      await updatePreferences(patch);
      setSavedPrefs(true);
    } catch (error) {
      setErrorMessage(formatCommunityError(error));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUnfollow(boardId: string, feedbackItemId: string) {
    setBusyKey(`unfollow:${feedbackItemId}`);
    setErrorMessage(null);
    try {
      await setFollowing({ boardId, feedbackItemId, following: false });
      setExtraState((current) =>
        current && current.filterKey === filterKey
          ? {
              ...current,
              items: current.items.filter((entry) => entry.feedbackItemId !== feedbackItemId),
            }
          : current,
      );
    } catch (error) {
      setErrorMessage(formatCommunityError(error));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleLoadMore() {
    if (!hasMore || loadingMore || nextBeforeCreatedAt === undefined) return;
    setLoadingMore(true);
    setErrorMessage(null);
    try {
      const next = await convex.query(api.notifications.listMySubscriptions, {
        ...(filter.board ? { boardSlug: filter.board } : {}),
        ...(safeQuery ? { q: safeQuery } : {}),
        beforeCreatedAt: nextBeforeCreatedAt,
        ...(nextBeforeId ? { beforeId: nextBeforeId } : {}),
        limit: 25,
      });
      setExtraState((current) => {
        const existing = current?.filterKey === filterKey ? current.items : [];
        const existingSet = new Set(existing.map((entry) => entry.id));
        return {
          filterKey,
          items: [...existing, ...next.subscriptions.filter((entry) => !existingSet.has(entry.id))],
          hasMore: next.hasMore,
          ...(next.nextBeforeCreatedAt !== undefined
            ? { nextBeforeCreatedAt: next.nextBeforeCreatedAt }
            : {}),
          ...(next.nextBeforeId ? { nextBeforeId: next.nextBeforeId } : {}),
        };
      });
    } catch (error) {
      setErrorMessage(formatCommunityError(error));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className="flex flex-1 flex-col gap-8 animate-in fade-in-0">
      <div className="flex flex-col gap-4">
        <BackToDirectoryLink onNavigate={onNavigate} />
        <div className="flex items-end justify-between gap-4">
          <h1 className="min-w-0 text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
            {t("community.notifications.heading")}
          </h1>
          <Popover>
            <PopoverTrigger
              render={
                <IconButton
                  label={t("community.feedback.filters")}
                  className={hasActiveFilters ? "relative text-primary" : "relative"}
                />
              }
            >
              <SlidersHorizontal />
              {hasActiveFilters && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
                />
              )}
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 gap-3.5 p-3.5">
              <Input
                type="search"
                aria-label={t("community.notifications.searchPlaceholder")}
                placeholder={t("community.notifications.searchPlaceholder")}
                maxLength={COMMUNITY_INPUT_LIMITS.searchQueryMax}
                value={filter.q}
                onChange={(event) =>
                  onChangeFilter({ ...filter, q: sanitizeBoardSearchInput(event.target.value) })
                }
              />
              {listResult.boards.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
                    {t("community.manage.boardFilterLabel")}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    <Button
                      size="xs"
                      variant={filter.board === null ? "secondary" : "ghost"}
                      onClick={() => onChangeFilter({ ...filter, board: null })}
                    >
                      {t("community.manage.allBoards")}
                    </Button>
                    {listResult.boards.map((board) => (
                      <Button
                        key={board.slug}
                        size="xs"
                        variant={filter.board === board.slug ? "secondary" : "ghost"}
                        onClick={() =>
                          onChangeFilter({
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
            </PopoverContent>
          </Popover>
        </div>

        {hasActiveFilters && (
          <div className="flex flex-wrap items-center gap-1.5">
            {filter.board && (
              <Badge variant="secondary" className="gap-1 pr-1">
                <span>
                  {listResult.boards.find((board) => board.slug === filter.board)?.name ??
                    filter.board}
                </span>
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
            {filter.q.trim() && (
              <Badge variant="secondary" className="gap-1 pr-1">
                <span>{filter.q.trim()}</span>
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
              onClick={() => onChangeFilter({ q: "", board: null })}
            >
              <X />
            </IconButton>
          </div>
        )}

        {errorMessage && (
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{errorMessage}</AlertDescription>
            <AlertAction className="top-1/2 -translate-y-1/2">
              <IconButton label={t("shell.primitive.close")} onClick={() => setErrorMessage(null)}>
                <X />
              </IconButton>
            </AlertAction>
          </Alert>
        )}
      </div>

      <section aria-labelledby="notification-preferences-heading" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2
            id="notification-preferences-heading"
            className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase"
          >
            {t("community.notifications.preferencesHeading")}
          </h2>
          {savedPrefs && (
            <span role="status" className="inline-flex items-center gap-1 text-xs text-primary">
              <Check className="size-3.5" aria-hidden="true" />
              {t("community.auth.saved")}
            </span>
          )}
        </div>
        {!prefs.mailConfigured && (
          <Alert>
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{t("community.notifications.mailUnavailable")}</AlertDescription>
          </Alert>
        )}
        <div className="divide-y divide-border/60 border-t border-border/60 pt-3">
          <PreferenceToggleRow
            id="community-pref-email-enabled"
            label={t("community.notifications.prefEmailEnabled")}
            hint={t("community.notifications.prefAuthIndependentHint")}
            checked={prefs.emailEnabled}
            disabled={busyKey === "prefs"}
            onToggle={(next) => void handleTogglePreference({ emailEnabled: next })}
          />
          <PreferenceToggleRow
            id="community-pref-new-reply"
            label={t("community.notifications.prefNewReply")}
            checked={prefs.newReplyEnabled}
            disabled={busyKey === "prefs" || !prefs.emailEnabled}
            onToggle={(next) => void handleTogglePreference({ newReplyEnabled: next })}
          />
          <PreferenceToggleRow
            id="community-pref-status-change"
            label={t("community.notifications.prefStatusChange")}
            checked={prefs.statusChangeEnabled}
            disabled={busyKey === "prefs" || !prefs.emailEnabled}
            onToggle={(next) => void handleTogglePreference({ statusChangeEnabled: next })}
          />
          <PreferenceToggleRow
            id="community-pref-release-published"
            label={t("community.notifications.prefReleasePublished")}
            checked={prefs.releasePublishedEnabled}
            disabled={busyKey === "prefs" || !prefs.emailEnabled}
            onToggle={(next) => void handleTogglePreference({ releasePublishedEnabled: next })}
          />
        </div>
      </section>

      <Separator />

      <section aria-labelledby="followed-requests-heading" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2
            id="followed-requests-heading"
            className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase"
          >
            {t("community.notifications.subscriptionsHeading")}
          </h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatNumber(subscriptions.length)}
          </span>
        </div>

        {subscriptions.length > 0 ? (
          <ul className="m-0 list-none divide-y divide-border/60 border-t border-border/60 p-0">
            {subscriptions.map((sub) => {
              const targetHref = itemPath(sub.boardSlug, sub.itemSlug);
              const projectHref = boardPath(sub.boardSlug);
              const unfollowing = busyKey === `unfollow:${sub.feedbackItemId}`;
              return (
                <li key={sub.id} className="flex items-start justify-between gap-3 py-3.5">
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <a
                        href={projectHref}
                        onClick={(event) => {
                          if (isPlainLeftClick(event)) {
                            event.preventDefault();
                            onNavigate(projectHref);
                          }
                        }}
                        className="inline-flex min-w-0 items-center gap-1.5 rounded-sm font-medium text-foreground/80 transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <BrandAvatar
                          name={sub.boardName}
                          brandMarkUrl={sub.boardBrandMarkUrl}
                          accentColor={sub.boardAccentColor}
                          size="sm"
                        />
                        <span dir="auto" className="truncate">
                          {sub.boardName}
                        </span>
                      </a>
                      <span aria-hidden="true" className="text-border">
                        ·
                      </span>
                      <KindBadge kind={sub.itemKind} />
                      <StatusPill status={sub.itemStatus} />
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
                      {sub.itemTitle}
                    </a>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                      <span>{sub.itemCategory}</span>
                      <span aria-hidden="true" className="text-border">
                        ·
                      </span>
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <MessageSquare className="size-3 opacity-75" aria-hidden="true" />
                        {formatNumber(sub.commentCount)}
                      </span>
                      <span aria-hidden="true" className="text-border">
                        ·
                      </span>
                      <time dateTime={new Date(sub.followedAt).toISOString()}>
                        {formatRelativeTime(sub.followedAt)}
                      </time>
                    </div>
                  </div>
                  <IconButton
                    size="icon-xs"
                    label={t("community.notifications.unfollowItem", { title: sub.itemTitle })}
                    disabled={unfollowing}
                    onClick={() => void handleUnfollow(sub.boardId, sub.feedbackItemId)}
                  >
                    {unfollowing ? <Spinner /> : <BellOff />}
                  </IconButton>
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
              <EmptyTitle>
                {hasActiveFilters
                  ? t("community.notifications.noMatchingSubscriptions")
                  : t("community.notifications.emptySubscriptions")}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}

        {hasMore && (
          <div className="pt-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore ? t("community.state.loading") : t("community.feedback.loadMore")}
            </Button>
          </div>
        )}
      </section>
    </section>
  );
}

export function FollowingView({
  viewer,
  canSignIn,
  filter,
  onOpenSignIn,
  onChangeFilter,
  onNavigate,
}: {
  viewer: PortalViewer | undefined;
  canSignIn: boolean;
  filter: FollowingFilterState;
  onOpenSignIn: () => void;
  onChangeFilter: (next: FollowingFilterState) => void;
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
          {t("community.notifications.heading")}
        </h1>
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{t("community.notifications.signInRequired")}</AlertDescription>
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
    <AuthenticatedFollowingView
      viewer={viewer}
      filter={filter}
      onChangeFilter={onChangeFilter}
      onNavigate={onNavigate}
    />
  );
}
