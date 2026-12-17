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
import type { PublicComment } from "../convex/comments.ts";
import type {
  BoardVotingMode,
  FeedbackItem,
  PortalBoard,
  ViewerVote,
} from "../convex/exampleContent.ts";
import { COMMUNITY_QUERY_LIMITS } from "../convex/policy.ts";
import {
  AccountDialog,
  AuthDialog,
  AuthHeaderControls,
  type PortalViewer,
} from "./components/auth-dialog.tsx";
import { BoardDirectoryView } from "./components/board-directory.tsx";
import { ChangelogView } from "./components/changelog-view.tsx";
import {
  FeedbackDetailPage,
  type DiscussionController,
} from "./components/feedback-detail-page.tsx";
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
  formatCommunityError,
  mapCommunityAuthError,
  readAndConsumeCallbackAuthError,
  readPendingSubmitBoard,
  savePendingSubmitBoard,
  type CommunityAuthClient,
} from "./lib/auth-client.ts";
import { readPublicRuntimeConfig, type PublicRuntimeConfig } from "./lib/config.ts";
import { createManagedClient } from "./lib/convex-client.ts";
import {
  mergeChronologicalComments,
  retainScrolledOffOlderComments,
} from "./lib/discussion-merge.ts";
import {
  applyLocalDemoVote,
  itemPath,
  managePath,
  parseCommentHash,
  parsePortalLocation,
  sanitizeBoardCategoryParam,
  sanitizeBoardSearchInput,
  serializePortalLocation,
  sortFeedbackItems,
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
  const [hash, setHash] = useState<string>(() => window.location.hash);

  useEffect(() => {
    const syncLocation = () => {
      setRoute(parsePortalLocation(window.location.pathname, window.location.search));
      setHash(window.location.hash);
    };
    window.addEventListener("popstate", syncLocation);
    window.addEventListener("hashchange", syncLocation);
    return () => {
      window.removeEventListener("popstate", syncLocation);
      window.removeEventListener("hashchange", syncLocation);
    };
  }, []);

  const navigate = (href: string) => {
    const url = new URL(href, window.location.origin);
    const next = parsePortalLocation(url.pathname, url.search);
    setRoute(next);
    setHash(url.hash);
    window.history.pushState(null, "", `${url.pathname}${url.search}${url.hash}`);
    if (!url.hash) {
      window.scrollTo({ top: 0 });
    }
  };

  const replaceRoute = (next: PortalRouteState) => {
    setRoute(next);
    setHash("");
    window.history.replaceState(null, "", serializePortalLocation(next));
  };

  return { route, hash, navigate, replaceRoute };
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
  nextBeforeScore?: number;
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

interface OlderCommentsPagination {
  anchorKey: string | undefined;
  comments: PublicComment[];
  hasOlder: boolean;
  beforeCreatedAt?: number;
  beforeId?: string;
}

interface NewerCommentsPagination {
  anchorKey: string | undefined;
  comments: PublicComment[];
  hasNewer: boolean;
  afterCreatedAt?: number;
  afterId?: string;
}

function patchCommentInList(
  list: readonly PublicComment[],
  updated: PublicComment,
): PublicComment[] {
  return list.map((entry) => (entry.id === updated.id ? updated : entry));
}

function applyWithdrawalToList(
  list: readonly PublicComment[],
  result: { id: string; retainPlaceholder: boolean; version: number; withdrawnAt: number },
): PublicComment[] {
  if (!result.retainPlaceholder) {
    return list.filter((entry) => entry.id !== result.id);
  }
  return list.map((entry) =>
    entry.id === result.id
      ? {
          id: entry.id,
          boardId: entry.boardId,
          feedbackItemId: entry.feedbackItemId,
          visibility: entry.visibility,
          withdrawn: true,
          withdrawnAt: result.withdrawnAt,
          version: result.version,
          createdAt: entry.createdAt,
          updatedAt: result.withdrawnAt,
          canEdit: false,
          canWithdraw: false,
        }
      : entry,
  );
}

function ItemRouteView({
  boardSlug,
  itemSlug,
  hash,
  configured,
  boards,
  fallbackBoard,
  fallbackItem,
  hubBranding,
  convexClient,
  viewer,
  canSignIn,
  demoVotes,
  onDemoVote,
  onOpenSignIn,
  onNavigate,
  authControls,
  inlineAuthBanner,
  authDialogs,
}: {
  boardSlug: string;
  itemSlug: string;
  hash: string;
  configured: boolean;
  boards: readonly PortalBoard[];
  fallbackBoard: PortalBoard | null;
  fallbackItem: FeedbackItem | null;
  hubBranding: PortalBranding;
  convexClient: ConvexReactClient;
  viewer: PortalViewer | undefined;
  canSignIn: boolean;
  demoVotes: ReadonlyMap<string, ViewerVote>;
  onDemoVote: (itemKey: string, direction: ViewerVote) => void;
  onOpenSignIn: () => void;
  onNavigate: (href: string) => void;
  authControls: ReactNode;
  inlineAuthBanner: ReactNode;
  authDialogs: ReactNode;
}) {
  const boardPage = useQuery(
    api.portal.getBoard,
    configured ? { slug: boardSlug, limit: 1 } : "skip",
  );
  const queriedItem = useQuery(api.portal.getItem, configured ? { boardSlug, itemSlug } : "skip");
  const setVoteMutation = useMutation(api.portal.setVote);
  const [busyVote, setBusyVote] = useState(false);
  const [voteError, setVoteError] = useState<string | null>(null);
  const createComment = useMutation(api.comments.create);
  const editComment = useMutation(api.comments.edit);
  const withdrawComment = useMutation(api.comments.withdraw);

  const highlightedCommentId = parseCommentHash(hash);
  const [anchorQueryId, setAnchorQueryId] = useState<string | undefined>(
    () => highlightedCommentId ?? undefined,
  );
  const [observedHighlightId, setObservedHighlightId] = useState<string | null>(
    () => highlightedCommentId,
  );
  const activeAnchorId = anchorQueryId;

  const rawItem = configured
    ? queriedItem !== undefined
      ? queriedItem
      : fallbackItem
    : fallbackItem;

  const commentsPage = useQuery(
    api.comments.list,
    configured && rawItem
      ? {
          boardSlug,
          itemSlug,
          limit: COMMUNITY_QUERY_LIMITS.defaultCommentsLimit,
          ...(activeAnchorId ? { targetCommentId: activeAnchorId } : {}),
        }
      : "skip",
  );

  const [lastLiveState, setLastLiveState] = useState<{
    anchorKey: string | undefined;
    comments: readonly PublicComment[];
    scrolledOlder: readonly PublicComment[];
  }>({
    anchorKey: activeAnchorId,
    comments: [],
    scrolledOlder: [],
  });
  const [olderState, setOlderState] = useState<OlderCommentsPagination | null>(null);
  const [newerState, setNewerState] = useState<NewerCommentsPagination | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);

  if (commentsPage && commentsPage.comments !== lastLiveState.comments) {
    const sameAnchor = lastLiveState.anchorKey === activeAnchorId;
    const nextScrolled =
      sameAnchor && !commentsPage.hasNewer
        ? retainScrolledOffOlderComments(
            lastLiveState.scrolledOlder,
            lastLiveState.comments,
            commentsPage.comments,
          )
        : [];
    setLastLiveState({
      anchorKey: activeAnchorId,
      comments: commentsPage.comments,
      scrolledOlder: nextScrolled,
    });
  }

  if (configured && !fallbackBoard && boardPage === undefined) {
    return (
      <PortalShell branding={hubBranding} onNavigate={onNavigate} authControls={authControls}>
        <LoadingState />
        {authDialogs}
      </PortalShell>
    );
  }

  const activeBoard = configured
    ? boardPage === null
      ? null
      : (boardPage?.board ?? fallbackBoard)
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

  const votingMode: BoardVotingMode = configured
    ? (boardPage?.votingMode ?? activeBoard.votingMode ?? "positive")
    : (activeBoard.votingMode ?? "positive");
  const activeItem =
    rawItem && !configured
      ? applyLocalDemoVote(
          rawItem,
          demoVotes.get(`${rawItem.projectSlug}/${rawItem.slug}`) ?? null,
          votingMode,
        )
      : rawItem;

  const handleVote = async (item: FeedbackItem, direction: ViewerVote) => {
    if (!configured) {
      onDemoVote(`${item.projectSlug}/${item.slug}`, direction);
      return;
    }
    if (!viewer?.authenticated) {
      if (canSignIn) {
        onOpenSignIn();
      } else {
        setVoteError(t("community.manage.error.unauthenticated"));
      }
      return;
    }
    const targetBoardId = boardPage?.id ?? item.boardId;
    if (!targetBoardId || busyVote) return;
    setBusyVote(true);
    setVoteError(null);
    try {
      await setVoteMutation({
        boardId: targetBoardId,
        itemId: item.id,
        direction,
      });
    } catch (error) {
      setVoteError(formatCommunityError(error));
    } finally {
      setBusyVote(false);
    }
  };

  const activeOlder = olderState?.anchorKey === activeAnchorId ? olderState : null;
  const activeNewer = newerState?.anchorKey === activeAnchorId ? newerState : null;
  const scrolledOlder =
    lastLiveState.anchorKey === activeAnchorId ? lastLiveState.scrolledOlder : [];
  const liveComments = commentsPage?.comments ?? [];
  const combinedOlder = mergeChronologicalComments(activeOlder?.comments ?? [], scrolledOlder);
  const mergedComments = mergeChronologicalComments(
    combinedOlder,
    liveComments,
    activeNewer?.comments ?? [],
  );

  if (highlightedCommentId !== observedHighlightId) {
    setObservedHighlightId(highlightedCommentId);
    if (
      highlightedCommentId &&
      !mergedComments.some((comment) => comment.id === highlightedCommentId)
    ) {
      setAnchorQueryId(highlightedCommentId);
    }
  }

  const hasOlder = activeOlder ? activeOlder.hasOlder : (commentsPage?.hasOlder ?? false);
  const oldestLoaded = mergedComments[0];
  const olderBeforeCreatedAt = activeOlder
    ? activeOlder.beforeCreatedAt
    : (oldestLoaded?.createdAt ?? commentsPage?.olderBeforeCreatedAt);
  const olderBeforeId = activeOlder
    ? activeOlder.beforeId
    : (oldestLoaded?.id ?? commentsPage?.olderBeforeId);

  const hasNewer = activeNewer ? activeNewer.hasNewer : (commentsPage?.hasNewer ?? false);
  const newestLoaded = mergedComments[mergedComments.length - 1];
  const newerAfterCreatedAt = activeNewer
    ? activeNewer.afterCreatedAt
    : (newestLoaded?.createdAt ?? commentsPage?.newerAfterCreatedAt);
  const newerAfterId = activeNewer
    ? activeNewer.afterId
    : (newestLoaded?.id ?? commentsPage?.newerAfterId);

  const jumpToLatest = () => {
    setAnchorQueryId(undefined);
    setOlderState(null);
    setNewerState(null);
    if (hash) {
      onNavigate(itemPath(boardSlug, itemSlug));
    }
  };

  const handleLoadOlder = async () => {
    if (!hasOlder || loadingOlder || olderBeforeCreatedAt === undefined) return;
    setLoadingOlder(true);
    const requestAnchorKey = activeAnchorId;
    try {
      const page = await convexClient.query(api.comments.list, {
        boardSlug,
        itemSlug,
        limit: COMMUNITY_QUERY_LIMITS.defaultCommentsLimit,
        beforeCreatedAt: olderBeforeCreatedAt,
        ...(olderBeforeId !== undefined ? { beforeId: olderBeforeId } : {}),
      });
      if (!page) {
        setOlderState((current) => ({
          anchorKey: requestAnchorKey,
          comments: current && current.anchorKey === requestAnchorKey ? current.comments : [],
          hasOlder: false,
        }));
        return;
      }
      setOlderState((current) => {
        const previous = current && current.anchorKey === requestAnchorKey ? current.comments : [];
        const combined = mergeChronologicalComments(page.comments, previous);
        const earliest = combined[0];
        return {
          anchorKey: requestAnchorKey,
          comments: combined,
          hasOlder: page.hasOlder,
          ...(page.hasOlder && earliest
            ? { beforeCreatedAt: earliest.createdAt, beforeId: earliest.id }
            : {}),
        };
      });
    } catch {
      // Keep the current cursor so the user can retry after a transient failure.
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleLoadNewer = async () => {
    if (!hasNewer || loadingNewer || newerAfterCreatedAt === undefined) return;
    setLoadingNewer(true);
    const requestAnchorKey = activeAnchorId;
    try {
      const page = await convexClient.query(api.comments.list, {
        boardSlug,
        itemSlug,
        limit: COMMUNITY_QUERY_LIMITS.defaultCommentsLimit,
        afterCreatedAt: newerAfterCreatedAt,
        ...(newerAfterId !== undefined ? { afterId: newerAfterId } : {}),
      });
      if (!page || !page.hasNewer) {
        jumpToLatest();
        return;
      }
      setNewerState((current) => {
        const previous = current && current.anchorKey === requestAnchorKey ? current.comments : [];
        const combined = mergeChronologicalComments(previous, page.comments);
        const latest = combined[combined.length - 1];
        return {
          anchorKey: requestAnchorKey,
          comments: combined,
          hasNewer: page.hasNewer,
          ...(latest ? { afterCreatedAt: latest.createdAt, afterId: latest.id } : {}),
        };
      });
    } catch {
      // Keep the current cursor so the user can retry after a transient failure.
    } finally {
      setLoadingNewer(false);
    }
  };

  const discussion: DiscussionController | undefined =
    configured && activeItem
      ? {
          loading: commentsPage === undefined,
          comments: mergedComments,
          commentCount: commentsPage?.commentCount ?? activeItem.commentCount,
          discussionsEnabled: commentsPage?.discussionsEnabled ?? false,
          canComment: commentsPage?.canComment ?? false,
          hasOlder,
          loadingOlder,
          onLoadOlder: handleLoadOlder,
          hasNewer,
          loadingNewer,
          onLoadNewer: handleLoadNewer,
          onJumpToLatest: jumpToLatest,
          onCreateComment: async ({ body, requestId }) => {
            if (!commentsPage) {
              throw new Error("Discussion is still loading.");
            }
            const created = await createComment({
              boardId: commentsPage.boardId,
              feedbackItemId: commentsPage.feedbackItemId,
              body,
              requestId,
            });
            if (hasNewer || activeAnchorId) {
              setAnchorQueryId(undefined);
              setNewerState(null);
            }
            return created;
          },
          onEditComment: async ({ commentId, body, expectedVersion }) => {
            const updated = await editComment({ commentId, body, expectedVersion });
            setOlderState((current) =>
              current
                ? { ...current, comments: patchCommentInList(current.comments, updated) }
                : null,
            );
            setNewerState((current) =>
              current
                ? { ...current, comments: patchCommentInList(current.comments, updated) }
                : null,
            );
            setLastLiveState((current) => ({
              ...current,
              scrolledOlder: patchCommentInList(current.scrolledOlder, updated),
            }));
            return updated;
          },
          onWithdrawComment: async ({ commentId, expectedVersion }) => {
            const result = await withdrawComment({ commentId, expectedVersion });
            setOlderState((current) =>
              current
                ? { ...current, comments: applyWithdrawalToList(current.comments, result) }
                : null,
            );
            setNewerState((current) =>
              current
                ? { ...current, comments: applyWithdrawalToList(current.comments, result) }
                : null,
            );
            setLastLiveState((current) => ({
              ...current,
              scrolledOlder: applyWithdrawalToList(current.scrolledOlder, result),
            }));
          },
        }
      : undefined;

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
        votingMode={votingMode}
        busyVote={busyVote}
        voteError={voteError}
        onDismissVoteError={() => setVoteError(null)}
        onVote={(item, direction) => void handleVote(item, direction)}
        onNavigate={onNavigate}
        viewer={viewer}
        canSignIn={canSignIn}
        onOpenSignIn={onOpenSignIn}
        highlightedCommentId={highlightedCommentId}
        discussion={discussion}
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
  onOpenSignIn,
  demoVotes,
  onDemoVote,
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
  onOpenSignIn: () => void;
  demoVotes: ReadonlyMap<string, ViewerVote>;
  onDemoVote: (itemKey: string, direction: ViewerVote) => void;
  onNavigate: (href: string) => void;
  onReplaceRoute: (next: PortalRouteState) => void;
  authControls: ReactNode;
  inlineAuthBanner: ReactNode;
  authDialogs: ReactNode;
}) {
  const pageLimit =
    route.view === "feedback"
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
          sort: route.view === "feedback" ? route.sort : ("recent" as const),
          ...(safeQuery ? { q: safeQuery } : {}),
          ...(route.status ? { status: route.status } : {}),
          ...(route.itemKind ? { kind: route.itemKind } : {}),
          ...(safeCategory ? { category: safeCategory } : {}),
          limit: pageLimit,
        };
  const boardPage = useQuery(api.portal.getBoard, configured ? queryArgs : "skip");
  const setVoteMutation = useMutation(api.portal.setVote);
  const [lastKnownBoard, setLastKnownBoard] = useState<typeof boardPage>(undefined);
  if (boardPage !== undefined && boardPage !== lastKnownBoard) {
    setLastKnownBoard(boardPage);
  }
  const [pagination, setPagination] = useState<BoardPaginationState | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [busyVoteItemId, setBusyVoteItemId] = useState<string | null>(null);
  const [voteErrorState, setVoteErrorState] = useState<{ scope: string; message: string } | null>(
    null,
  );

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

  const votingMode: BoardVotingMode = configured
    ? (effectivePage?.votingMode ?? activeBoard.votingMode ?? "positive")
    : (activeBoard.votingMode ?? "positive");
  const viewerScopeKey = viewer?.authenticated ? viewer.participant.handle : "guest";
  const filterKey = JSON.stringify({ queryArgs, votingMode, viewerScopeKey });
  const voteError = voteErrorState?.scope === viewerScopeKey ? voteErrorState.message : null;
  const activePagination = pagination?.filterKey === filterKey ? pagination : null;
  const primaryItems = configured
    ? (effectivePage?.items ?? fallbackItems)
    : fallbackItems.map((item) =>
        applyLocalDemoVote(
          item,
          demoVotes.get(`${item.projectSlug}/${item.slug}`) ?? null,
          votingMode,
        ),
      );
  const mergedBoardItems = mergeUniqueFeedbackItems(
    primaryItems,
    activePagination?.extraItems ?? [],
  );
  const boardItems =
    configured && activePagination !== null && route.view === "feedback" && route.sort !== "recent"
      ? sortFeedbackItems(mergedBoardItems, route.sort)
      : mergedBoardItems;
  const hasMore = configured
    ? activePagination
      ? activePagination.hasMore
      : (effectivePage?.hasMore ?? false)
    : false;
  const nextBeforeScore = activePagination
    ? activePagination.nextBeforeScore
    : effectivePage?.nextBeforeScore;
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

  const handleVote = async (item: FeedbackItem, direction: ViewerVote) => {
    if (!configured) {
      onDemoVote(`${item.projectSlug}/${item.slug}`, direction);
      return;
    }
    if (!viewer?.authenticated) {
      if (canSignIn) {
        onOpenSignIn();
      } else {
        setVoteErrorState({
          scope: viewerScopeKey,
          message: t("community.manage.error.unauthenticated"),
        });
      }
      return;
    }
    const targetBoardId = activeBoardId ?? item.boardId;
    if (!targetBoardId || busyVoteItemId !== null) return;
    const requestFilterKey = filterKey;
    const loadedExtraCount = activePagination?.extraItems.length ?? 0;
    setBusyVoteItemId(item.id);
    setVoteErrorState(null);
    try {
      const result = await setVoteMutation({
        boardId: targetBoardId,
        itemId: item.id,
        direction,
      });
      if (loadedExtraCount > 0 && route.view === "feedback" && route.sort !== "recent") {
        // Reconcile loaded ranked pages and cursor against the server so rank changes stay ordered.
        let reconciled = false;
        try {
          const targetTotal = pageLimit + loadedExtraCount;
          const collected: FeedbackItem[] = [];
          let cursorScore: number | undefined;
          let cursorCreatedAt: number | undefined;
          let cursorId: string | undefined;
          let lastHasMore = false;
          while (collected.length < targetTotal) {
            const remaining = targetTotal - collected.length;
            const chunkLimit = Math.min(COMMUNITY_QUERY_LIMITS.maxBoardItemsLimit, remaining);
            const refreshed = await convexClient.query(api.portal.getBoard, {
              ...queryArgs,
              limit: chunkLimit,
              ...(cursorScore !== undefined ? { beforeScore: cursorScore } : {}),
              ...(cursorCreatedAt !== undefined ? { beforeCreatedAt: cursorCreatedAt } : {}),
              ...(cursorId !== undefined ? { beforeId: cursorId } : {}),
            });
            if (!refreshed) {
              lastHasMore = false;
              cursorScore = undefined;
              cursorCreatedAt = undefined;
              cursorId = undefined;
              break;
            }
            collected.push(...refreshed.items);
            lastHasMore = refreshed.hasMore;
            cursorScore = refreshed.nextBeforeScore;
            cursorCreatedAt = refreshed.nextBeforeCreatedAt;
            cursorId = refreshed.nextBeforeId;
            if (!refreshed.hasMore || refreshed.items.length === 0) break;
          }
          setPagination((current) => {
            if (current && current.filterKey !== requestFilterKey) return current;
            return {
              filterKey: requestFilterKey,
              extraItems: collected.slice(pageLimit),
              hasMore: lastHasMore,
              ...(cursorScore !== undefined ? { nextBeforeScore: cursorScore } : {}),
              ...(cursorCreatedAt !== undefined ? { nextBeforeCreatedAt: cursorCreatedAt } : {}),
              ...(cursorId !== undefined ? { nextBeforeId: cursorId } : {}),
            };
          });
          reconciled = true;
        } catch {
          // Fall back to patching the voted item locally; mergedBoardItems still re-sorts it.
        }
        if (!reconciled) {
          setPagination((current) => {
            if (!current || current.filterKey !== requestFilterKey) return current;
            if (!current.extraItems.some((candidate) => candidate.id === item.id)) return current;
            return {
              ...current,
              extraItems: current.extraItems.map((candidate) =>
                candidate.id === item.id
                  ? {
                      ...candidate,
                      votes: result.netScore,
                      upvotes: result.upvotes,
                      downvotes: result.downvotes,
                      affectedCount: result.affectedCount,
                      netScore: result.netScore,
                      trendingScore: result.trendingScore,
                      viewerVote: result.viewerVote,
                    }
                  : candidate,
              ),
            };
          });
        }
      } else {
        setPagination((current) => {
          if (!current || current.filterKey !== requestFilterKey) return current;
          if (!current.extraItems.some((candidate) => candidate.id === item.id)) return current;
          return {
            ...current,
            extraItems: current.extraItems.map((candidate) =>
              candidate.id === item.id
                ? {
                    ...candidate,
                    votes: result.netScore,
                    upvotes: result.upvotes,
                    downvotes: result.downvotes,
                    affectedCount: result.affectedCount,
                    netScore: result.netScore,
                    trendingScore: result.trendingScore,
                    viewerVote: result.viewerVote,
                  }
                : candidate,
            ),
          };
        });
      }
    } catch (error) {
      setVoteErrorState({ scope: viewerScopeKey, message: formatCommunityError(error) });
    } finally {
      setBusyVoteItemId(null);
    }
  };

  const handleLoadMore = async () => {
    if (!hasMore || loadingMore || nextBeforeCreatedAt === undefined) return;
    setLoadingMore(true);
    const requestFilterKey = filterKey;
    try {
      const nextPage = await convexClient.query(api.portal.getBoard, {
        ...queryArgs,
        ...(nextBeforeScore !== undefined ? { beforeScore: nextBeforeScore } : {}),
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
        ...(nextPage.nextBeforeScore !== undefined
          ? { nextBeforeScore: nextPage.nextBeforeScore }
          : {}),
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
          votingMode={votingMode}
          serverFiltered={configured}
          submissionsClosed={submissionsClosed}
          onRequestSubmit={canOpenSubmit ? handleRequestSubmit : undefined}
          filter={route}
          busyVoteItemId={busyVoteItemId}
          voteError={voteError}
          onDismissVoteError={() => setVoteErrorState(null)}
          onChangeFilter={(filter) =>
            onReplaceRoute({
              kind: "board",
              boardSlug: activeBoard.slug,
              view: "feedback",
              ...filter,
            })
          }
          onVote={(item, direction) => void handleVote(item, direction)}
          onNavigate={onNavigate}
        />
      )}
      {route.view === "roadmap" && (
        <RoadmapView
          boardSlug={activeBoard.slug}
          configuredCategories={activeBoard.categories}
          items={boardItems}
          votingMode={votingMode}
          serverFiltered={configured}
          filter={route}
          busyVoteItemId={busyVoteItemId}
          voteError={voteError}
          onDismissVoteError={() => setVoteErrorState(null)}
          onChangeFilter={(filter) =>
            onReplaceRoute({
              kind: "board",
              boardSlug: activeBoard.slug,
              view: "roadmap",
              ...filter,
            })
          }
          onVote={(item, direction) => void handleVote(item, direction)}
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
  const { route, hash, navigate, replaceRoute } = usePortalNavigation();
  const [demoVotes, setDemoVotes] = useState<ReadonlyMap<string, ViewerVote>>(() => new Map());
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
      setDemoVotes(new Map());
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

  const setDemoVote = (itemKey: string, direction: ViewerVote) => {
    setDemoVotes((current) => {
      const next = new Map(current);
      if (direction === null) next.delete(itemKey);
      else next.set(itemKey, direction);
      return next;
    });
  };

  const canSignIn = Boolean(methods && (methods.providers.length > 0 || methods.emailCode));

  if (route.kind === "manage") {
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

  const canSignIn = Boolean(methods && (methods.providers.length > 0 || methods.emailCode));

  if (route.kind === "item") {
    const fallbackItem =
      fallbackItems.find((candidate) => candidate.slug === route.itemSlug) ?? null;
    return (
      <ItemRouteView
        key={`${route.boardSlug}/${route.itemSlug}`}
        boardSlug={route.boardSlug}
        itemSlug={route.itemSlug}
        hash={hash}
        configured={status.configured}
        boards={status.boards}
        fallbackBoard={fallbackBoard}
        fallbackItem={fallbackItem}
        hubBranding={hubBranding}
        convexClient={convexClient}
        viewer={viewer}
        canSignIn={canSignIn}
        demoVotes={demoVotes}
        onDemoVote={setDemoVote}
        onOpenSignIn={() => setSignInOpen(true)}
        onNavigate={navigate}
        authControls={authControls}
        inlineAuthBanner={inlineAuthBanner}
        authDialogs={authDialogs}
      />
    );
  }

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
      onOpenSignIn={() => setSignInOpen(true)}
      demoVotes={demoVotes}
      onDemoVote={setDemoVote}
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
