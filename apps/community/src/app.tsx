import {
  Component,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { ConvexBetterAuthProvider } from "@convex-dev/better-auth/react";
import { ConvexReactClient, useConvexConnectionState, useMutation, useQuery } from "convex/react";
import { AlertCircle, ArrowLeft, Inbox, RefreshCw, X } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Skeleton } from "@kanvil/ui/skeleton";
import { Spinner } from "@kanvil/ui/spinner";
import { ThemeProvider } from "@kanvil/ui/theme-provider";
import { TooltipProvider } from "@kanvil/ui/tooltip";
import { api } from "../convex/_generated/api";
import type { FeedbackItem, PortalBoard } from "../convex/exampleContent.ts";
import { COMMUNITY_QUERY_LIMITS } from "../convex/policy.ts";
import {
  AccountDialog,
  AuthDialog,
  AuthHeaderControls,
  type PortalViewer,
} from "./components/auth-dialog.tsx";
import { BoardDirectoryView } from "./components/board-directory.tsx";
import { ChangelogView } from "./components/changelog-view.tsx";
import { FeedbackDetailPage } from "./components/feedback-detail-page.tsx";
import { FeedbackListView } from "./components/feedback-list.tsx";
import { ManagementView } from "./components/management-view.tsx";
import { PortalShell, type PortalBranding } from "./components/portal-shell.tsx";
import { RoadmapView } from "./components/roadmap-view.tsx";
import { SubmitRequestDialog } from "./components/submit-request-dialog.tsx";
import {
  clearPendingSubmitBoard,
  clearPrivateCommunityAuthCache,
  clearStoredCallbackAuthError,
  createCommunityAuthClient,
  mapCommunityAuthError,
  readAndConsumeCallbackAuthError,
  readPendingSubmitBoard,
  savePendingSubmitBoard,
  type CommunityAuthClient,
} from "./lib/auth-client.ts";
import { readPublicRuntimeConfig, type PublicRuntimeConfig } from "./lib/config.ts";
import { createManagedClient } from "./lib/convex-client.ts";
import {
  itemPath,
  managePath,
  parsePortalLocation,
  sanitizeBoardCategoryParam,
  sanitizeBoardSearchInput,
  serializePortalLocation,
  type PortalRouteState,
} from "./lib/filters.ts";
import { isPlainLeftClick } from "./lib/navigation.ts";

function LoadingState() {
  return (
    <section
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="flex flex-col gap-5 py-6 animate-in fade-in-0"
    >
      <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
        <Spinner />
        <span>{t("community.state.loading")}</span>
      </div>
      <div className="flex flex-col gap-3" aria-hidden="true">
        <Skeleton className="h-7 w-44 max-w-full" />
        <Skeleton className="h-4 w-80 max-w-full" />
        <Skeleton className="h-4 w-64 max-w-full" />
      </div>
    </section>
  );
}

function UnavailableState({
  reason,
  onRetry,
}: {
  reason: "unconfigured" | "connection";
  onRetry?: () => void;
}) {
  return (
    <section className="py-6 animate-in fade-in-0">
      <Alert variant="destructive">
        <AlertCircle aria-hidden="true" />
        <AlertTitle>{t("community.state.unavailable")}</AlertTitle>
        <AlertDescription>
          {reason === "unconfigured"
            ? t("community.unavailable.unconfigured")
            : t("community.unavailable.connection")}
        </AlertDescription>
        {onRetry && (
          <AlertAction>
            <IconButton label={t("common.action.retry")} onClick={onRetry}>
              <RefreshCw />
            </IconButton>
          </AlertAction>
        )}
      </Alert>
    </section>
  );
}

function BoardNotFound({ onNavigate }: { onNavigate: (path: string) => void }) {
  return (
    <section className="flex flex-1 flex-col animate-in fade-in-0">
      <a
        href="/"
        onClick={(event) => {
          if (isPlainLeftClick(event)) {
            event.preventDefault();
            onNavigate("/");
          }
        }}
        className="mb-6 inline-flex w-fit items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        <span>{t("community.directory.backToDirectory")}</span>
      </a>
      <Empty className="border-t border-border/60 py-16">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Inbox />
          </EmptyMedia>
          <EmptyTitle>{t("community.directory.notFound")}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    </section>
  );
}

class PortalErrorBoundary extends Component<
  { children: ReactNode; branding: PortalBranding; onRetry: () => void },
  { hasError: boolean }
> {
  override state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Query and backend failures are surfaced via the localized unavailable state.
  }

  override render() {
    if (this.state.hasError) {
      return (
        <PortalShell branding={this.props.branding}>
          <UnavailableState reason="connection" onRetry={this.props.onRetry} />
        </PortalShell>
      );
    }
    return this.props.children;
  }
}

function usePortalNavigation() {
  const [route, setRoute] = useState<PortalRouteState>(() =>
    parsePortalLocation(window.location.pathname, window.location.search),
  );

  useEffect(() => {
    const onPopState = () => {
      setRoute(parsePortalLocation(window.location.pathname, window.location.search));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = (href: string) => {
    const url = new URL(href, window.location.origin);
    const next = parsePortalLocation(url.pathname, url.search);
    setRoute(next);
    window.history.pushState(null, "", `${url.pathname}${url.search}${url.hash}`);
    window.scrollTo({ top: 0 });
  };

  const replaceRoute = (next: PortalRouteState) => {
    setRoute(next);
    window.history.replaceState(null, "", serializePortalLocation(next));
  };

  return { route, navigate, replaceRoute };
}

function AuthErrorBanner({ errorCode, onDismiss }: { errorCode: string; onDismiss: () => void }) {
  return (
    <div className="mb-6 animate-in fade-in-0">
      <Alert variant="destructive">
        <AlertCircle aria-hidden="true" />
        <AlertDescription>{mapCommunityAuthError(errorCode)}</AlertDescription>
        <AlertAction>
          <IconButton label={t("shell.primitive.close")} onClick={onDismiss}>
            <X />
          </IconButton>
        </AlertAction>
      </Alert>
    </div>
  );
}

interface BoardPaginationState {
  filterKey: string;
  extraItems: readonly FeedbackItem[];
  hasMore: boolean;
  nextBeforeCreatedAt?: number;
  nextBeforeId?: string;
}

function mergeUniqueFeedbackItems(
  primary: readonly FeedbackItem[],
  extra: readonly FeedbackItem[],
): readonly FeedbackItem[] {
  if (extra.length === 0) return primary;
  const seen = new Set(primary.map((item) => item.id));
  const merged = [...primary];
  for (const item of extra) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

function ItemRouteView({
  boardSlug,
  itemSlug,
  configured,
  boards,
  fallbackBoard,
  fallbackItem,
  hubBranding,
  votedKeys,
  onToggleVote,
  onNavigate,
  authControls,
  inlineAuthBanner,
  authDialogs,
}: {
  boardSlug: string;
  itemSlug: string;
  configured: boolean;
  boards: readonly PortalBoard[];
  fallbackBoard: PortalBoard | null;
  fallbackItem: FeedbackItem | null;
  hubBranding: PortalBranding;
  votedKeys: ReadonlySet<string>;
  onToggleVote: (itemKey: string) => void;
  onNavigate: (href: string) => void;
  authControls: ReactNode;
  inlineAuthBanner: ReactNode;
  authDialogs: ReactNode;
}) {
  const boardPage = useQuery(
    api.portal.getBoard,
    configured && !fallbackBoard ? { slug: boardSlug, limit: 1 } : "skip",
  );
  const queriedItem = useQuery(api.portal.getItem, configured ? { boardSlug, itemSlug } : "skip");

  if (configured && !fallbackBoard && boardPage === undefined) {
    return (
      <PortalShell branding={hubBranding} onNavigate={onNavigate} authControls={authControls}>
        <LoadingState />
        {authDialogs}
      </PortalShell>
    );
  }

  const activeBoard = fallbackBoard ?? boardPage?.board ?? null;
  if (!activeBoard) {
    return (
      <PortalShell branding={hubBranding} onNavigate={onNavigate} authControls={authControls}>
        {inlineAuthBanner}
        <BoardNotFound onNavigate={onNavigate} />
        {authDialogs}
      </PortalShell>
    );
  }

  const boardBranding: PortalBranding = {
    name: activeBoard.name,
    brandMarkUrl: activeBoard.brandMarkUrl ?? null,
    accentColor: activeBoard.accentColor ?? null,
  };

  if (configured && queriedItem === undefined && !fallbackItem) {
    return (
      <PortalShell
        branding={boardBranding}
        activeBoard={activeBoard}
        boards={boards}
        activeView={null}
        onNavigate={onNavigate}
        authControls={authControls}
      >
        <LoadingState />
        {authDialogs}
      </PortalShell>
    );
  }

  const activeItem = configured
    ? queriedItem !== undefined
      ? queriedItem
      : fallbackItem
    : fallbackItem;
  const itemKey = activeItem ? `${activeItem.projectSlug}/${activeItem.slug}` : "";

  return (
    <PortalShell
      branding={boardBranding}
      pageTitle={activeItem?.title}
      activeBoard={activeBoard}
      boards={boards}
      activeView={null}
      onNavigate={onNavigate}
      authControls={authControls}
    >
      {inlineAuthBanner}
      <FeedbackDetailPage
        board={activeBoard}
        item={activeItem}
        voted={activeItem ? votedKeys.has(itemKey) : false}
        onToggleVote={onToggleVote}
        onNavigate={onNavigate}
      />
      {authDialogs}
    </PortalShell>
  );
}

function BoardRouteView({
  route,
  configured,
  boards,
  fallbackBoard,
  fallbackItems,
  hubBranding,
  convexClient,
  viewer,
  canSignIn,
  pendingSubmitBoard,
  onClearPendingSubmit,
  onRequireSignInForSubmit,
  votedKeys,
  onToggleVote,
  onNavigate,
  onReplaceRoute,
  authControls,
  inlineAuthBanner,
  authDialogs,
}: {
  route: Extract<PortalRouteState, { kind: "board" }>;
  configured: boolean;
  boards: readonly PortalBoard[];
  fallbackBoard: PortalBoard | null;
  fallbackItems: readonly FeedbackItem[];
  hubBranding: PortalBranding;
  convexClient: ConvexReactClient;
  viewer: PortalViewer | undefined;
  canSignIn: boolean;
  pendingSubmitBoard: string | null;
  onClearPendingSubmit: () => void;
  onRequireSignInForSubmit: (boardSlug: string) => void;
  votedKeys: ReadonlySet<string>;
  onToggleVote: (itemKey: string) => void;
  onNavigate: (href: string) => void;
  onReplaceRoute: (next: PortalRouteState) => void;
  authControls: ReactNode;
  inlineAuthBanner: ReactNode;
  authDialogs: ReactNode;
}) {
  const pageLimit =
    route.view === "feedback" && route.sort === "recent"
      ? COMMUNITY_QUERY_LIMITS.defaultBoardItemsLimit
      : COMMUNITY_QUERY_LIMITS.maxBoardItemsLimit;
  const safeQuery = sanitizeBoardSearchInput(route.q).trim();
  const safeCategory = route.category ? sanitizeBoardCategoryParam(route.category) : null;
  const queryArgs =
    route.view === "changelog"
      ? {
          slug: route.boardSlug,
          status: "shipped" as const,
          limit: pageLimit,
        }
      : {
          slug: route.boardSlug,
          ...(safeQuery ? { q: safeQuery } : {}),
          ...(route.status ? { status: route.status } : {}),
          ...(route.itemKind ? { kind: route.itemKind } : {}),
          ...(safeCategory ? { category: safeCategory } : {}),
          limit: pageLimit,
        };
  const filterKey = JSON.stringify(queryArgs);
  const boardPage = useQuery(api.portal.getBoard, configured ? queryArgs : "skip");
  const [lastKnownBoard, setLastKnownBoard] = useState<typeof boardPage>(undefined);
  if (boardPage !== undefined && boardPage !== lastKnownBoard) {
    setLastKnownBoard(boardPage);
  }
  const [pagination, setPagination] = useState<BoardPaginationState | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);

  const effectivePage = boardPage !== undefined ? boardPage : lastKnownBoard;
  const activeBoardId = effectivePage?.id ?? null;
  const submissionsEnabled = effectivePage?.submissionsEnabled ?? false;
  const pendingResumeSubmit =
    configured &&
    Boolean(viewer?.authenticated) &&
    pendingSubmitBoard === route.boardSlug &&
    activeBoardId !== null &&
    submissionsEnabled;
  const effectiveSubmitOpen = submitOpen || pendingResumeSubmit;

  useEffect(() => {
    if (
      configured &&
      viewer?.authenticated &&
      pendingSubmitBoard === route.boardSlug &&
      activeBoardId !== null &&
      !submissionsEnabled
    ) {
      clearPendingSubmitBoard();
    }
  }, [
    configured,
    viewer?.authenticated,
    pendingSubmitBoard,
    route.boardSlug,
    activeBoardId,
    submissionsEnabled,
  ]);

  if (configured && !fallbackBoard && effectivePage === undefined) {
    return (
      <PortalShell branding={hubBranding} onNavigate={onNavigate} authControls={authControls}>
        <LoadingState />
        {authDialogs}
      </PortalShell>
    );
  }

  const activeBoard = configured
    ? effectivePage === null
      ? null
      : (effectivePage?.board ?? fallbackBoard)
    : fallbackBoard;

  if (!activeBoard) {
    return (
      <PortalShell branding={hubBranding} onNavigate={onNavigate} authControls={authControls}>
        {inlineAuthBanner}
        <BoardNotFound onNavigate={onNavigate} />
        {authDialogs}
      </PortalShell>
    );
  }

  const boardBranding: PortalBranding = {
    name: activeBoard.name,
    brandMarkUrl: activeBoard.brandMarkUrl ?? null,
    accentColor: activeBoard.accentColor ?? null,
  };

  const activePagination = pagination?.filterKey === filterKey ? pagination : null;
  const primaryItems = configured && effectivePage ? effectivePage.items : fallbackItems;
  const boardItems = mergeUniqueFeedbackItems(primaryItems, activePagination?.extraItems ?? []);
  const hasMore = configured
    ? activePagination
      ? activePagination.hasMore
      : (effectivePage?.hasMore ?? false)
    : false;
  const nextBeforeCreatedAt = activePagination
    ? activePagination.nextBeforeCreatedAt
    : effectivePage?.nextBeforeCreatedAt;
  const nextBeforeId = activePagination
    ? activePagination.nextBeforeId
    : effectivePage?.nextBeforeId;
  const canOpenSubmit =
    configured &&
    effectivePage !== undefined &&
    effectivePage !== null &&
    effectivePage.published &&
    !effectivePage.archived &&
    effectivePage.submissionsEnabled &&
    (Boolean(viewer?.authenticated) || canSignIn);
  const submissionsClosed =
    configured &&
    effectivePage !== undefined &&
    effectivePage !== null &&
    (!effectivePage.submissionsEnabled || effectivePage.archived || !effectivePage.published);

  const handleRequestSubmit = () => {
    if (!effectivePage || !effectivePage.submissionsEnabled) return;
    if (viewer?.authenticated) {
      setSubmitOpen(true);
    } else if (canSignIn) {
      onRequireSignInForSubmit(activeBoard.slug);
    }
  };

  const handleLoadMore = async () => {
    if (!hasMore || loadingMore || nextBeforeCreatedAt === undefined) return;
    setLoadingMore(true);
    const requestFilterKey = filterKey;
    try {
      const nextPage = await convexClient.query(api.portal.getBoard, {
        ...queryArgs,
        beforeCreatedAt: nextBeforeCreatedAt,
        ...(nextBeforeId !== undefined ? { beforeId: nextBeforeId } : {}),
      });
      if (!nextPage) {
        setPagination((current) => ({
          filterKey: requestFilterKey,
          extraItems: current?.filterKey === requestFilterKey ? current.extraItems : [],
          hasMore: false,
        }));
        return;
      }
      setPagination((current) => ({
        filterKey: requestFilterKey,
        extraItems: mergeUniqueFeedbackItems(
          current?.filterKey === requestFilterKey ? current.extraItems : [],
          nextPage.items,
        ),
        hasMore: nextPage.hasMore,
        ...(nextPage.nextBeforeCreatedAt !== undefined
          ? { nextBeforeCreatedAt: nextPage.nextBeforeCreatedAt }
          : {}),
        ...(nextPage.nextBeforeId !== undefined ? { nextBeforeId: nextPage.nextBeforeId } : {}),
      }));
    } catch {
      // Keep the current cursor so the user can retry after a transient failure.
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <PortalShell
      branding={boardBranding}
      activeBoard={activeBoard}
      boards={boards}
      activeView={route.view}
      onNavigate={onNavigate}
      authControls={authControls}
    >
      {inlineAuthBanner}
      {effectivePage && (!effectivePage.published || effectivePage.archived) && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Badge variant="outline">
            {effectivePage.archived
              ? t("community.manage.statusArchived")
              : t("community.manage.statusHidden")}
          </Badge>
        </div>
      )}
      {route.view === "feedback" && (
        <FeedbackListView
          boardSlug={activeBoard.slug}
          configuredCategories={activeBoard.categories}
          items={boardItems}
          serverFiltered={configured}
          submissionsClosed={submissionsClosed}
          onRequestSubmit={canOpenSubmit ? handleRequestSubmit : undefined}
          filter={route}
          votedSlugs={votedKeys}
          onChangeFilter={(filter) =>
            onReplaceRoute({
              kind: "board",
              boardSlug: activeBoard.slug,
              view: "feedback",
              ...filter,
            })
          }
          onToggleVote={onToggleVote}
          onNavigate={onNavigate}
        />
      )}
      {route.view === "roadmap" && (
        <RoadmapView
          boardSlug={activeBoard.slug}
          configuredCategories={activeBoard.categories}
          items={boardItems}
          serverFiltered={configured}
          filter={route}
          votedSlugs={votedKeys}
          onChangeFilter={(filter) =>
            onReplaceRoute({
              kind: "board",
              boardSlug: activeBoard.slug,
              view: "roadmap",
              ...filter,
            })
          }
          onToggleVote={onToggleVote}
          onNavigate={onNavigate}
        />
      )}
      {route.view === "changelog" && (
        <ChangelogView boardSlug={activeBoard.slug} items={boardItems} onNavigate={onNavigate} />
      )}
      {hasMore && (
        <div className="mt-6 flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={() => void handleLoadMore()}
          >
            {loadingMore ? t("community.state.loading") : t("community.feedback.loadMore")}
          </Button>
        </div>
      )}
      {configured && viewer?.authenticated && activeBoardId && (
        <SubmitRequestDialog
          open={effectiveSubmitOpen}
          onOpenChange={(nextOpen) => {
            if (pendingResumeSubmit) {
              onClearPendingSubmit();
            }
            setSubmitOpen(nextOpen);
          }}
          boardId={activeBoardId}
          boardSlug={activeBoard.slug}
          boardCategories={activeBoard.categories}
          defaultKind={route.itemKind}
          defaultCategory={route.category}
          onSubmitted={(created) => {
            if (pendingResumeSubmit) {
              onClearPendingSubmit();
            }
            onNavigate(itemPath(created.projectSlug, created.slug));
          }}
          onNavigate={onNavigate}
        />
      )}
      {authDialogs}
    </PortalShell>
  );
}

function PortalStatusView({
  hubBranding,
  onRetry,
  authClient,
  convexClient,
}: {
  hubBranding: PortalBranding;
  onRetry: () => void;
  authClient: CommunityAuthClient;
  convexClient: ConvexReactClient;
}) {
  const status = useQuery(api.portal.status, {});
  const methods = useQuery(api.auth.methods, {});
  const viewer = useQuery(api.auth.viewer, {}) as PortalViewer | undefined;
  const updateDisplayName = useMutation(api.participants.updateDisplayName);
  const connection = useConvexConnectionState();
  const { route, navigate, replaceRoute } = usePortalNavigation();
  const [votedKeys, setVotedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [signInOpen, setSignInOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [pendingSubmitBoard, setPendingSubmitBoard] = useState<string | null>(() =>
    readPendingSubmitBoard(),
  );
  const justSignedInRef = useRef(false);
  const [authError, setAuthError] = useState<string | null>(() =>
    readAndConsumeCallbackAuthError(),
  );

  const clearPendingSubmit = () => {
    setPendingSubmitBoard(null);
    clearPendingSubmitBoard();
  };

  const dismissAuthError = () => {
    setAuthError(null);
    clearStoredCallbackAuthError();
  };

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await authClient.signOut();
    } catch {
      setAuthError("sign_out_failed");
    } finally {
      convexClient.clearAuth();
      clearPrivateCommunityAuthCache();
      setPendingSubmitBoard(null);
      setVotedKeys(new Set());
      setAccountOpen(false);
      setSigningOut(false);
    }
  };

  const authControls = (
    <AuthHeaderControls
      methods={methods}
      viewer={viewer}
      onOpenSignIn={() => setSignInOpen(true)}
      onOpenAccount={() => setAccountOpen(true)}
      onOpenManage={() => navigate(managePath)}
      onSignOut={() => void handleSignOut()}
      signingOut={signingOut}
    />
  );

  const authDialogs = (
    <>
      {methods && (methods.providers.length > 0 || methods.emailCode) && (
        <AuthDialog
          open={signInOpen}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              if (justSignedInRef.current) {
                justSignedInRef.current = false;
              } else if (!viewer?.authenticated) {
                clearPendingSubmit();
              }
            }
            setSignInOpen(nextOpen);
          }}
          methods={methods}
          authClient={authClient}
          initialError={authError}
          onClearInitialError={dismissAuthError}
          onSignedIn={() => {
            justSignedInRef.current = true;
            dismissAuthError();
            void authClient.updateSession();
          }}
        />
      )}
      {viewer?.authenticated && methods && (
        <AccountDialog
          open={accountOpen}
          onOpenChange={setAccountOpen}
          viewer={viewer}
          methods={methods}
          authClient={authClient}
          initialError={authError}
          onClearInitialError={dismissAuthError}
          onUpdateDisplayName={async (displayName) => {
            await updateDisplayName({ displayName });
          }}
        />
      )}
    </>
  );

  const inlineAuthBanner =
    authError && !signInOpen && !accountOpen ? (
      <AuthErrorBanner errorCode={authError} onDismiss={dismissAuthError} />
    ) : null;

  if (
    !connection.isWebSocketConnected &&
    (connection.connectionRetries > 0 || connection.hasEverConnected)
  ) {
    return (
      <PortalShell branding={hubBranding} onNavigate={navigate}>
        <UnavailableState reason="connection" onRetry={onRetry} />
      </PortalShell>
    );
  }

  if (status === undefined) {
    return (
      <PortalShell branding={hubBranding} onNavigate={navigate} authControls={authControls}>
        <LoadingState />
        {authDialogs}
      </PortalShell>
    );
  }

  const toggleVote = (itemKey: string) => {
    setVotedKeys((current) => {
      const next = new Set(current);
      if (next.has(itemKey)) next.delete(itemKey);
      else next.add(itemKey);
      return next;
    });
  };

  if (route.kind === "manage") {
    const canSignIn = Boolean(methods && (methods.providers.length > 0 || methods.emailCode));
    return (
      <PortalShell
        branding={hubBranding}
        pageTitle={t("community.manage.heading")}
        onNavigate={navigate}
        authControls={authControls}
      >
        {inlineAuthBanner}
        <ManagementView
          viewer={viewer}
          canSignIn={canSignIn}
          filter={route}
          onOpenSignIn={() => setSignInOpen(true)}
          onChangeFilter={(filter) => replaceRoute({ kind: "manage", ...filter })}
          onNavigate={navigate}
        />
        {authDialogs}
      </PortalShell>
    );
  }

  if (route.kind === "directory") {
    return (
      <PortalShell branding={hubBranding} onNavigate={navigate} authControls={authControls}>
        {inlineAuthBanner}
        <BoardDirectoryView
          boards={status.boards}
          items={status.items}
          query={route.q}
          onChangeQuery={(q) => replaceRoute({ kind: "directory", q })}
          onNavigate={navigate}
        />
        {authDialogs}
      </PortalShell>
    );
  }

  const fallbackBoard =
    status.boards.find((candidate) => candidate.slug === route.boardSlug) ?? null;
  const fallbackItems = status.items.filter((item) => item.projectSlug === route.boardSlug);

  if (route.kind === "item") {
    const fallbackItem =
      fallbackItems.find((candidate) => candidate.slug === route.itemSlug) ?? null;
    return (
      <ItemRouteView
        key={`${route.boardSlug}/${route.itemSlug}`}
        boardSlug={route.boardSlug}
        itemSlug={route.itemSlug}
        configured={status.configured}
        boards={status.boards}
        fallbackBoard={fallbackBoard}
        fallbackItem={fallbackItem}
        hubBranding={hubBranding}
        votedKeys={votedKeys}
        onToggleVote={toggleVote}
        onNavigate={navigate}
        authControls={authControls}
        inlineAuthBanner={inlineAuthBanner}
        authDialogs={authDialogs}
      />
    );
  }

  const canSignIn = Boolean(methods && (methods.providers.length > 0 || methods.emailCode));

  return (
    <BoardRouteView
      key={route.boardSlug}
      route={route}
      configured={status.configured}
      boards={status.boards}
      fallbackBoard={fallbackBoard}
      fallbackItems={fallbackItems}
      hubBranding={hubBranding}
      convexClient={convexClient}
      viewer={viewer}
      canSignIn={canSignIn}
      pendingSubmitBoard={pendingSubmitBoard}
      onClearPendingSubmit={clearPendingSubmit}
      onRequireSignInForSubmit={(boardSlug) => {
        savePendingSubmitBoard(boardSlug);
        setPendingSubmitBoard(boardSlug);
        setSignInOpen(true);
      }}
      votedKeys={votedKeys}
      onToggleVote={toggleVote}
      onNavigate={navigate}
      onReplaceRoute={replaceRoute}
      authControls={authControls}
      inlineAuthBanner={inlineAuthBanner}
      authDialogs={authDialogs}
    />
  );
}

function ConnectedPortalSession({
  convexUrl,
  convexSiteUrl,
  hubBranding,
  onRetry,
}: {
  convexUrl: string;
  convexSiteUrl: string;
  hubBranding: PortalBranding;
  onRetry: () => void;
}) {
  const managed = useMemo(
    () => createManagedClient(() => new ConvexReactClient(convexUrl, { logger: false })),
    [convexUrl],
  );
  const authClient = useMemo(() => createCommunityAuthClient(convexSiteUrl), [convexSiteUrl]);

  useEffect(() => managed.attach(), [managed]);

  return (
    <PortalErrorBoundary branding={hubBranding} onRetry={onRetry}>
      <ConvexBetterAuthProvider client={managed.client} authClient={authClient}>
        <PortalStatusView
          hubBranding={hubBranding}
          onRetry={onRetry}
          authClient={authClient}
          convexClient={managed.client}
        />
      </ConvexBetterAuthProvider>
    </PortalErrorBoundary>
  );
}

function ConnectedPortal({
  convexUrl,
  convexSiteUrl,
  hubBranding,
}: {
  convexUrl: string;
  convexSiteUrl: string;
  hubBranding: PortalBranding;
}) {
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((count) => count + 1);
  return (
    <ConnectedPortalSession
      key={attempt}
      convexUrl={convexUrl}
      convexSiteUrl={convexSiteUrl}
      hubBranding={hubBranding}
      onRetry={retry}
    />
  );
}

export function App({ config = readPublicRuntimeConfig() }: { config?: PublicRuntimeConfig }) {
  const hubBranding: PortalBranding = {
    name: config.portalName ?? t("community.shell.title"),
    brandMarkUrl: config.brandMarkUrl,
    accentColor: null,
  };

  return (
    <ThemeProvider storagePrefix="kanvil-community">
      <TooltipProvider>
        {config.convexUrl && config.convexSiteUrl ? (
          <ConnectedPortal
            convexUrl={config.convexUrl}
            convexSiteUrl={config.convexSiteUrl}
            hubBranding={hubBranding}
          />
        ) : (
          <PortalShell branding={hubBranding}>
            <UnavailableState reason="unconfigured" />
          </PortalShell>
        )}
      </TooltipProvider>
    </ThemeProvider>
  );
}
