import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { ConvexAuthProvider, useAuthActions } from "@convex-dev/auth/react";
import {
  ConvexReactClient,
  useConvexAuth,
  useConvexConnectionState,
  useMutation,
  useQueries,
  useQuery,
  type RequestForQueries,
} from "convex/react";
import { AlertCircle, ArrowLeft, Inbox, RefreshCw, X } from "lucide-react";
import { z } from "zod";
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
import { COMMUNITY_OAUTH_CODE_PARAM, COMMUNITY_OAUTH_ERROR_PARAM } from "../convex/authEnv.ts";
import type { ListCommentsResult, PublicComment } from "../convex/comments.ts";
import type {
  BoardVotingMode,
  FeedbackItem,
  PortalBoard,
  ViewerVote,
} from "../convex/exampleContent.ts";
import { COMMUNITY_QUERY_LIMITS } from "../convex/policy.ts";
import { AuthHeaderControls, type PortalViewer } from "./components/auth-dialog.tsx";
import { BoardDirectoryView } from "./components/board-directory.tsx";
import { ChangelogView } from "./components/changelog-view.tsx";
import type { DiscussionController } from "./components/feedback-detail-page.tsx";
import { FeedbackListView } from "./components/feedback-list.tsx";
import { PortalShell, type PortalBranding } from "./components/portal-shell.tsx";
import { RoadmapView } from "./components/roadmap-view.tsx";
import {
  COMMUNITY_AUTH_STORAGE_PREFIX,
  clearPendingMagicLink,
  clearPendingOAuthFlow,
  clearPendingSubmitBoard,
  clearPrivateCommunityAuthCache,
  clearStoredCallbackAuthError,
  extractAuthErrorCode,
  formatCommunityError,
  mapCommunityAuthError,
  readAndConsumeCallbackAuthError,
  readPendingMagicLink,
  readPendingOAuthFlow,
  readPendingSubmitBoard,
  savePendingSubmitBoard,
} from "./lib/auth-client.ts";
import { readPublicRuntimeConfig, type PublicRuntimeConfig } from "./lib/config.ts";
import { createManagedClient } from "./lib/convex-client.ts";
import {
  compareCommentsChronological,
  mergeChronologicalComments,
} from "./lib/discussion-merge.ts";
import {
  applyLocalDemoVote,
  followingPath,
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
import {
  clearPortalCache,
  getSeededBoard,
  getSeededItem,
  PortalCacheScopeContext,
  portalCaches,
  prewarmPortalRoute,
  seedCachedBoards,
  seedCachedItems,
  useCachedQuery,
} from "./lib/portal-cache.ts";
import { useShortcut } from "./lib/shortcuts.ts";
import { ToastProvider, useToast } from "./lib/toast.tsx";
import { useCommunityAttachmentUploader } from "./lib/use-attachment-uploader.ts";

const loadDetailPageModule = () => import("./components/feedback-detail-page.tsx");
const loadManagementModule = () => import("./components/management-view.tsx");
const loadFollowingModule = () => import("./components/following-view.tsx");
const loadUnsubscribeModule = () => import("./components/unsubscribe-view.tsx");
const loadPaletteModule = () => import("./components/command-palette.tsx");
const loadAuthDialogModule = () => import("./components/auth-dialog.tsx");
const loadSubmitDialogModule = () => import("./components/submit-request-dialog.tsx");
const loadMergeDialogModule = () => import("./components/merge-duplicate-dialog.tsx");
const loadPreviewSheetModule = () => import("./components/item-preview-sheet.tsx");

const FeedbackDetailPage = lazy(() =>
  loadDetailPageModule().then((m) => ({ default: m.FeedbackDetailPage })),
);
const ManagementView = lazy(() =>
  loadManagementModule().then((m) => ({ default: m.ManagementView })),
);
const FollowingView = lazy(() => loadFollowingModule().then((m) => ({ default: m.FollowingView })));
const UnsubscribeView = lazy(() =>
  loadUnsubscribeModule().then((m) => ({ default: m.UnsubscribeView })),
);
const CommandPalette = lazy(() => loadPaletteModule().then((m) => ({ default: m.CommandPalette })));
const ShortcutsDialog = lazy(() =>
  loadPaletteModule().then((m) => ({ default: m.ShortcutsDialog })),
);
const AuthDialog = lazy(() => loadAuthDialogModule().then((m) => ({ default: m.AuthDialog })));
const AccountDialog = lazy(() =>
  loadAuthDialogModule().then((m) => ({ default: m.AccountDialog })),
);
const SubmitRequestDialog = lazy(() =>
  loadSubmitDialogModule().then((m) => ({ default: m.SubmitRequestDialog })),
);
const MergeDuplicateDialog = lazy(() =>
  loadMergeDialogModule().then((m) => ({ default: m.MergeDuplicateDialog })),
);
const ItemPreviewSheet = lazy(() =>
  loadPreviewSheetModule().then((m) => ({ default: m.ItemPreviewSheet })),
);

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

function readHistoryNavKey(state: unknown): number | null {
  if (typeof state !== "object" || state === null) return null;
  const raw: unknown = Reflect.get(state, "navKey");
  return typeof raw === "number" ? raw : null;
}

function usePortalNavigation() {
  const [route, setRoute] = useState<PortalRouteState>(() =>
    parsePortalLocation(window.location.pathname, window.location.search),
  );
  const [hash, setHash] = useState<string>(() => window.location.hash);
  const scrollPositionsRef = useRef<Map<number, number>>(new Map());
  const historyKeyRef = useRef<number>(readHistoryNavKey(window.history.state) ?? 1);

  useEffect(() => {
    const syncPopState = (event: PopStateEvent) => {
      setRoute(parsePortalLocation(window.location.pathname, window.location.search));
      setHash(window.location.hash);
      const navKey = readHistoryNavKey(event.state);
      if (navKey !== null) {
        historyKeyRef.current = navKey;
        const savedScroll = scrollPositionsRef.current.get(navKey);
        if (savedScroll !== undefined && !window.location.hash) {
          window.requestAnimationFrame(() => window.scrollTo({ top: savedScroll }));
        }
      }
    };
    const syncHashChange = () => {
      setRoute(parsePortalLocation(window.location.pathname, window.location.search));
      setHash(window.location.hash);
    };
    window.addEventListener("popstate", syncPopState);
    window.addEventListener("hashchange", syncHashChange);
    return () => {
      window.removeEventListener("popstate", syncPopState);
      window.removeEventListener("hashchange", syncHashChange);
    };
  }, []);

  const navigate = useCallback((href: string) => {
    const url = new URL(href, window.location.origin);
    const targetLocation = `${url.pathname}${url.search}${url.hash}`;
    const currentLocation = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (targetLocation === currentLocation) return;

    const pathnameChanged = url.pathname !== window.location.pathname;
    scrollPositionsRef.current.set(historyKeyRef.current, window.scrollY);
    if (scrollPositionsRef.current.size > 50) {
      const oldest = scrollPositionsRef.current.keys().next().value;
      if (oldest !== undefined) scrollPositionsRef.current.delete(oldest);
    }

    const nextKey = historyKeyRef.current + 1;
    historyKeyRef.current = nextKey;
    const next = parsePortalLocation(url.pathname, url.search);
    setRoute(next);
    setHash(url.hash);
    window.history.pushState({ navKey: nextKey }, "", targetLocation);
    if (pathnameChanged && !url.hash) {
      window.scrollTo({ top: 0 });
    }
  }, []);

  const replaceRoute = useCallback(
    (next: PortalRouteState, options?: { preserveHash?: boolean }) => {
      const nextHash = options?.preserveHash ? window.location.hash : "";
      const nextLocation = `${serializePortalLocation(next)}${nextHash}`;
      const currentLocation = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextLocation === currentLocation) return;
      setRoute(next);
      setHash(nextHash);
      window.history.replaceState({ navKey: historyKeyRef.current }, "", nextLocation);
    },
    [],
  );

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

function MagicLinkCallbackView({
  code,
  mode,
  onCompleted,
  onNavigate,
}: {
  code: string;
  mode: "sign-in" | "link";
  onCompleted: (returnPath: string, completedMode: "sign-in" | "link") => void;
  onNavigate: (href: string) => void;
}) {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const { setSession } = useAuthActions();
  const signInWithMagicLink = useMutation(api.auth.signInWithEmailMagicLink);
  const completeLinkEmail = useMutation(api.auth.completeLinkEmail);
  const [pending] = useState(() => readPendingMagicLink());
  const [asyncErrorCode, setAsyncErrorCode] = useState<string | null>(null);
  const handledKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const onCompletedRef = useRef(onCompleted);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onCompletedRef.current = onCompleted;
  }, [onCompleted]);

  const syncErrorCode = !code
    ? "invalid_challenge"
    : !pending
      ? "missing_secret"
      : mode === "link" && !isLoading && !isAuthenticated
        ? "unauthenticated"
        : null;
  const errorCode = syncErrorCode ?? asyncErrorCode;

  useEffect(() => {
    const attemptKey = `${mode}:${code}`;
    if (syncErrorCode !== null || !pending) return;
    if (mode === "link" && isLoading) return;
    if (handledKeyRef.current === attemptKey) return;

    handledKeyRef.current = attemptKey;
    void (async () => {
      try {
        if (mode === "link") {
          let lastError = "invalid_challenge";
          for (const browserBinding of pending.browserBindings) {
            const result = await completeLinkEmail({
              emailCode: code,
              browserBinding,
            });
            if (!mountedRef.current) return;
            if (result.status === "complete") {
              clearPendingMagicLink();
              onCompletedRef.current(pending.returnPath, "link");
              return;
            }
            lastError = result.userError.error;
            if (lastError !== "INVALID_CHALLENGE" && lastError !== "INCORRECT_CODE") {
              break;
            }
          }
          if (mountedRef.current) {
            setAsyncErrorCode(lastError);
          }
          return;
        }
        let lastError = "invalid_challenge";
        for (const browserBinding of pending.browserBindings) {
          const result = await signInWithMagicLink({
            emailCode: code,
            browserBinding,
          });
          if (!mountedRef.current) return;
          if (result.status === "complete") {
            await setSession(result.tokens);
            clearPendingMagicLink();
            if (mountedRef.current) {
              onCompletedRef.current(pending.returnPath, "sign-in");
            }
            return;
          }
          lastError = result.userError.error;
        }
        if (mountedRef.current) {
          setAsyncErrorCode(lastError);
        }
      } catch (error) {
        if (mountedRef.current) {
          setAsyncErrorCode(extractAuthErrorCode(error) || "invalid_challenge");
        }
      }
    })();
  }, [
    code,
    mode,
    pending,
    syncErrorCode,
    isLoading,
    signInWithMagicLink,
    completeLinkEmail,
    setSession,
  ]);

  if (errorCode) {
    return (
      <section className="flex flex-col gap-4 py-6 animate-in fade-in-0">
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
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>{mapCommunityAuthError(errorCode)}</AlertDescription>
        </Alert>
      </section>
    );
  }

  return (
    <section
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="flex items-center gap-2.5 py-10 text-sm text-muted-foreground animate-in fade-in-0"
    >
      <Spinner />
      <span>{t("community.auth.signingInWithLink")}</span>
    </section>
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

interface CommentPageCursor {
  readonly key: string;
  readonly anchorKey: string | undefined;
  readonly direction: "older" | "newer";
  readonly cursorCreatedAt: number;
  readonly cursorId?: string;
  readonly limit: number;
  readonly auto?: boolean;
}

function compareCursorBoundaries(
  a: { readonly cursorCreatedAt: number; readonly cursorId?: string },
  b: { readonly cursorCreatedAt: number; readonly cursorId?: string },
): number {
  if (a.cursorCreatedAt !== b.cursorCreatedAt) {
    return a.cursorCreatedAt - b.cursorCreatedAt;
  }
  const aId = a.cursorId ?? "";
  const bId = b.cursorId ?? "";
  if (aId === bId) return 0;
  return aId < bId ? -1 : 1;
}

const subscribedAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  altText: z.string(),
  contentType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  width: z.number(),
  height: z.number(),
  sizeBytes: z.number(),
  url: z.string(),
  createdAt: z.number(),
});

const subscribedCommentSchema = z.object({
  id: z.string(),
  boardId: z.string(),
  feedbackItemId: z.string(),
  authorName: z.string().optional(),
  authorRole: z.literal("team").optional(),
  body: z.string().optional(),
  visibility: z.enum(["public", "hidden", "removed"]),
  withdrawn: z.boolean(),
  withdrawnAt: z.number().optional(),
  version: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  editedAt: z.number().optional(),
  attachments: z.array(subscribedAttachmentSchema).optional(),
  canEdit: z.boolean(),
  canWithdraw: z.boolean(),
});

const subscribedCommentsPageSchema = z.object({
  boardId: z.string(),
  feedbackItemId: z.string(),
  discussionsEnabled: z.boolean(),
  discussionLocked: z.boolean().optional(),
  canComment: z.boolean(),
  commentCount: z.number(),
  comments: z.array(subscribedCommentSchema),
  hasOlder: z.boolean(),
  olderBeforeCreatedAt: z.number().optional(),
  olderBeforeId: z.string().optional(),
  hasNewer: z.boolean(),
  newerAfterCreatedAt: z.number().optional(),
  newerAfterId: z.string().optional(),
  targetFound: z.boolean().optional(),
});

function toSubscribedComment(raw: z.infer<typeof subscribedCommentSchema>): PublicComment {
  return {
    id: raw.id,
    boardId: raw.boardId,
    feedbackItemId: raw.feedbackItemId,
    visibility: raw.visibility,
    withdrawn: raw.withdrawn,
    version: raw.version,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    canEdit: raw.canEdit,
    canWithdraw: raw.canWithdraw,
    ...(raw.authorName !== undefined ? { authorName: raw.authorName } : {}),
    ...(raw.authorRole !== undefined ? { authorRole: raw.authorRole } : {}),
    ...(raw.body !== undefined ? { body: raw.body } : {}),
    ...(raw.withdrawnAt !== undefined ? { withdrawnAt: raw.withdrawnAt } : {}),
    ...(raw.editedAt !== undefined ? { editedAt: raw.editedAt } : {}),
    ...(raw.attachments !== undefined ? { attachments: raw.attachments } : {}),
  };
}

function readSubscribedCommentsPage(
  results: Record<string, unknown>,
  key: string,
): ListCommentsResult | null | undefined {
  const value = results[key];
  if (value === undefined) return undefined;
  if (value === null || value instanceof Error) return null;
  const parsed = subscribedCommentsPageSchema.safeParse(value);
  if (!parsed.success) return null;
  const data = parsed.data;
  return {
    boardId: data.boardId,
    feedbackItemId: data.feedbackItemId,
    discussionsEnabled: data.discussionsEnabled,
    discussionLocked: data.discussionLocked ?? false,
    canComment: data.canComment,
    commentCount: data.commentCount,
    comments: data.comments.map(toSubscribedComment),
    hasOlder: data.hasOlder,
    hasNewer: data.hasNewer,
    ...(data.olderBeforeCreatedAt !== undefined
      ? { olderBeforeCreatedAt: data.olderBeforeCreatedAt }
      : {}),
    ...(data.olderBeforeId !== undefined ? { olderBeforeId: data.olderBeforeId } : {}),
    ...(data.newerAfterCreatedAt !== undefined
      ? { newerAfterCreatedAt: data.newerAfterCreatedAt }
      : {}),
    ...(data.newerAfterId !== undefined ? { newerAfterId: data.newerAfterId } : {}),
    ...(data.targetFound !== undefined ? { targetFound: data.targetFound } : {}),
  };
}

interface RouteShellMeta {
  readonly routeKey: string;
  readonly board?: PortalBoard | null;
  readonly pageTitle?: string | undefined;
}

function ItemRouteView({
  routeKey,
  boardSlug,
  itemSlug,
  hash,
  configured,
  convexSiteUrl,
  fallbackBoard,
  fallbackItem,
  viewer,
  canSignIn,
  demoVotes,
  onDemoVote,
  onOpenSignIn,
  onNavigate,
  redirectedFromSlug,
  onCanonicalRedirect,
  onDismissRedirectNotice,
  onShellMeta,
}: {
  routeKey: string;
  boardSlug: string;
  itemSlug: string;
  hash: string;
  configured: boolean;
  convexSiteUrl: string;
  fallbackBoard: PortalBoard | null;
  fallbackItem: FeedbackItem | null;
  viewer: PortalViewer | undefined;
  canSignIn: boolean;
  demoVotes: ReadonlyMap<string, ViewerVote>;
  onDemoVote: (itemKey: string, direction: ViewerVote) => void;
  onOpenSignIn: () => void;
  onNavigate: (href: string) => void;
  redirectedFromSlug: string | null;
  onCanonicalRedirect: (canonicalSlug: string, fromSlug: string) => void;
  onDismissRedirectNotice: () => void;
  onShellMeta: (meta: RouteShellMeta) => void;
}) {
  const boardPage = useCachedQuery(
    api.portal.getBoard,
    configured ? { slug: boardSlug, limit: 1 } : "skip",
    portalCaches.boardPage,
  );
  const queriedItem = useCachedQuery(
    api.portal.getItem,
    configured ? { boardSlug, itemSlug } : "skip",
    portalCaches.boardItem,
  );
  const itemSubscription = useCachedQuery(
    api.notifications.getItemSubscription,
    configured ? { boardSlug, itemSlug } : "skip",
    portalCaches.itemSubscription,
  );
  const setVoteMutation = useMutation(api.portal.setVote);
  const setFollowingMutation = useMutation(api.notifications.setFollowing);
  const [busyVote, setBusyVote] = useState(false);
  const [busyFollow, setBusyFollow] = useState(false);
  const [voteError, setVoteError] = useState<string | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const createComment = useMutation(api.comments.create);
  const editComment = useMutation(api.comments.edit);
  const withdrawComment = useMutation(api.comments.withdraw);
  const reportContent = useMutation(api.moderation.reportContent);
  const moderateContent = useMutation(api.moderation.moderateContent);
  const attachmentUploader = useCommunityAttachmentUploader();

  const highlightedCommentId = parseCommentHash(hash);
  const [anchorQueryId, setAnchorQueryId] = useState<string | undefined>(
    () => highlightedCommentId ?? undefined,
  );
  const [observedHighlightId, setObservedHighlightId] = useState<string | null>(
    () => highlightedCommentId,
  );
  const activeAnchorId = anchorQueryId;
  const [extraCursors, setExtraCursors] = useState<readonly CommentPageCursor[]>([]);
  const [lastLiveWindow, setLastLiveWindow] = useState<{
    anchorKey: string | undefined;
    first: { createdAt: number; id: string } | null;
    commentCount: number;
  }>({
    anchorKey: activeAnchorId,
    first: null,
    commentCount: 0,
  });

  const seededItem = useMemo(
    () => getSeededItem(boardSlug, itemSlug) ?? fallbackItem,
    [boardSlug, itemSlug, fallbackItem],
  );
  const seededBoard = useMemo(
    () => getSeededBoard(boardSlug) ?? fallbackBoard,
    [boardSlug, fallbackBoard],
  );

  const rawItem = configured
    ? queriedItem !== undefined
      ? queriedItem
      : seededItem
    : fallbackItem;

  useEffect(() => {
    if (queriedItem) {
      seedCachedItems([queriedItem]);
    }
  }, [queriedItem]);

  useEffect(() => {
    if (boardPage?.board) {
      seedCachedBoards([boardPage.board]);
    }
  }, [boardPage]);

  useEffect(() => {
    if (!configured || !queriedItem) return;
    if (queriedItem.slug !== itemSlug) {
      onCanonicalRedirect(queriedItem.slug, queriedItem.redirectedFromSlug ?? itemSlug);
    }
  }, [configured, queriedItem, itemSlug, onCanonicalRedirect]);

  const commentsPage = useCachedQuery(
    api.comments.list,
    configured && rawItem
      ? {
          boardSlug,
          itemSlug,
          limit: COMMUNITY_QUERY_LIMITS.defaultCommentsLimit,
          ...(activeAnchorId ? { targetCommentId: activeAnchorId } : {}),
        }
      : "skip",
    portalCaches.comments,
  );

  const activeExtraCursors = useMemo(
    () => extraCursors.filter((cursor) => cursor.anchorKey === activeAnchorId),
    [extraCursors, activeAnchorId],
  );
  const activeOlderCursors = activeExtraCursors.filter((cursor) => cursor.direction === "older");
  const activeNewerCursors = activeExtraCursors.filter((cursor) => cursor.direction === "newer");

  // Keep every loaded older/newer page live-subscribed so remote edits, withdrawals, and
  // revoked staff badges propagate immediately without stale one-shot caches.
  const extraQueries = useMemo(() => {
    const map: RequestForQueries = {};
    if (!configured || !rawItem) return map;
    for (const cursor of activeExtraCursors) {
      map[cursor.key] = {
        query: api.comments.list,
        args:
          cursor.direction === "older"
            ? {
                boardSlug,
                itemSlug,
                limit: cursor.limit,
                beforeCreatedAt: cursor.cursorCreatedAt,
                ...(cursor.cursorId !== undefined ? { beforeId: cursor.cursorId } : {}),
              }
            : {
                boardSlug,
                itemSlug,
                limit: cursor.limit,
                afterCreatedAt: cursor.cursorCreatedAt,
                ...(cursor.cursorId !== undefined ? { afterId: cursor.cursorId } : {}),
              },
      };
    }
    return map;
  }, [configured, rawItem, activeExtraCursors, boardSlug, itemSlug]);

  const extraResults: Record<string, unknown> = useQueries(extraQueries);

  if (commentsPage) {
    const nextFirst = commentsPage.comments[0]
      ? { createdAt: commentsPage.comments[0].createdAt, id: commentsPage.comments[0].id }
      : null;
    const sameAnchor = lastLiveWindow.anchorKey === activeAnchorId;
    const prevFirst = sameAnchor ? lastLiveWindow.first : null;
    const prevCount = sameAnchor ? lastLiveWindow.commentCount : 0;
    const windowChanged =
      !sameAnchor ||
      prevFirst?.id !== nextFirst?.id ||
      prevFirst?.createdAt !== nextFirst?.createdAt ||
      prevCount !== commentsPage.commentCount;
    if (windowChanged) {
      // When new replies shift the latest window forward, maintain a live-subscribed older
      // boundary cursor so scrolled-off comments stay visible and receive live updates.
      if (
        sameAnchor &&
        !activeAnchorId &&
        !commentsPage.hasNewer &&
        commentsPage.hasOlder &&
        commentsPage.commentCount > prevCount &&
        prevFirst &&
        nextFirst &&
        compareCommentsChronological(nextFirst, prevFirst) > 0
      ) {
        const delta = Math.max(1, commentsPage.commentCount - prevCount);
        setExtraCursors((current) => {
          const existingAutoIndex = current.findIndex(
            (entry) => entry.auto && entry.anchorKey === activeAnchorId,
          );
          if (existingAutoIndex >= 0) {
            const existing = current[existingAutoIndex];
            if (existing && existing.limit < COMMUNITY_QUERY_LIMITS.maxCommentsLimit) {
              const nextLimit = Math.min(
                COMMUNITY_QUERY_LIMITS.maxCommentsLimit,
                existing.limit + delta,
              );
              const updated: CommentPageCursor = {
                ...existing,
                cursorCreatedAt: nextFirst.createdAt,
                cursorId: nextFirst.id,
                limit: nextLimit,
              };
              return current.map((entry, index) => (index === existingAutoIndex ? updated : entry));
            }
          }
          const frozen = current.map((entry) =>
            entry.auto && entry.anchorKey === activeAnchorId ? { ...entry, auto: false } : entry,
          );
          const autoKey = `auto-older:${activeAnchorId ?? ""}:${nextFirst.createdAt}:${nextFirst.id}`;
          if (frozen.some((entry) => entry.key === autoKey)) return frozen;
          return [
            ...frozen,
            {
              key: autoKey,
              anchorKey: activeAnchorId,
              direction: "older",
              cursorCreatedAt: nextFirst.createdAt,
              cursorId: nextFirst.id,
              limit: Math.min(COMMUNITY_QUERY_LIMITS.maxCommentsLimit, delta),
              auto: true,
            },
          ];
        });
      }
      setLastLiveWindow({
        anchorKey: activeAnchorId,
        first: nextFirst,
        commentCount: commentsPage.commentCount,
      });
    }
  }

  const activeBoard = configured
    ? boardPage === null
      ? null
      : (boardPage?.board ?? seededBoard)
    : fallbackBoard;

  useEffect(() => {
    onShellMeta({
      routeKey,
      board: activeBoard,
      pageTitle: rawItem?.title,
    });
  }, [onShellMeta, routeKey, activeBoard, rawItem?.title]);

  if (configured && !seededBoard && boardPage === undefined) {
    return <LoadingState />;
  }

  if (!activeBoard) {
    return <BoardNotFound onNavigate={onNavigate} />;
  }

  if (configured && queriedItem === undefined && !seededItem) {
    return <LoadingState />;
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

  const handleToggleFollow = async (nextFollowing: boolean) => {
    if (!configured || !activeItem) return;
    if (!viewer?.authenticated) {
      if (canSignIn) {
        onOpenSignIn();
      } else {
        setVoteError(t("community.notifications.signInRequired"));
      }
      return;
    }
    const targetBoardId = boardPage?.id ?? activeItem.boardId;
    if (!targetBoardId || busyFollow) return;
    setBusyFollow(true);
    setVoteError(null);
    try {
      await setFollowingMutation({
        boardId: targetBoardId,
        feedbackItemId: activeItem.id,
        following: nextFollowing,
      });
    } catch (error) {
      setVoteError(formatCommunityError(error));
    } finally {
      setBusyFollow(false);
    }
  };

  const olderComments: PublicComment[] = [];
  for (const cursor of activeOlderCursors) {
    const page = readSubscribedCommentsPage(extraResults, cursor.key);
    if (page) olderComments.push(...page.comments);
  }
  const newerComments: PublicComment[] = [];
  for (const cursor of activeNewerCursors) {
    const page = readSubscribedCommentsPage(extraResults, cursor.key);
    if (page) newerComments.push(...page.comments);
  }
  const liveComments = commentsPage?.comments ?? [];
  const mergedComments = mergeChronologicalComments(olderComments, liveComments, newerComments);

  if (highlightedCommentId !== observedHighlightId) {
    setObservedHighlightId(highlightedCommentId);
    if (
      highlightedCommentId &&
      !mergedComments.some((comment) => comment.id === highlightedCommentId)
    ) {
      setAnchorQueryId(highlightedCommentId);
    }
  }

  const earliestOlderCursor =
    activeOlderCursors.length > 0
      ? activeOlderCursors.reduce((earliest, candidate) =>
          compareCursorBoundaries(candidate, earliest) < 0 ? candidate : earliest,
        )
      : undefined;
  const earliestOlderPage = earliestOlderCursor
    ? readSubscribedCommentsPage(extraResults, earliestOlderCursor.key)
    : undefined;
  const loadingOlder = Boolean(earliestOlderCursor && earliestOlderPage === undefined);
  const hasOlder = earliestOlderCursor
    ? earliestOlderPage === undefined
      ? true
      : (earliestOlderPage?.hasOlder ?? false)
    : (commentsPage?.hasOlder ?? false);
  const olderBeforeCreatedAt = earliestOlderCursor
    ? earliestOlderPage?.olderBeforeCreatedAt
    : commentsPage?.olderBeforeCreatedAt;
  const olderBeforeId = earliestOlderCursor
    ? earliestOlderPage?.olderBeforeId
    : commentsPage?.olderBeforeId;

  const latestNewerCursor =
    activeNewerCursors.length > 0
      ? activeNewerCursors.reduce((latest, candidate) =>
          compareCursorBoundaries(candidate, latest) > 0 ? candidate : latest,
        )
      : undefined;
  const latestNewerPage = latestNewerCursor
    ? readSubscribedCommentsPage(extraResults, latestNewerCursor.key)
    : undefined;
  const loadingNewer = Boolean(latestNewerCursor && latestNewerPage === undefined);
  const hasNewer = latestNewerCursor
    ? latestNewerPage === undefined
      ? true
      : (latestNewerPage?.hasNewer ?? false)
    : (commentsPage?.hasNewer ?? false);
  const newerAfterCreatedAt = latestNewerCursor
    ? latestNewerPage?.newerAfterCreatedAt
    : commentsPage?.newerAfterCreatedAt;
  const newerAfterId = latestNewerCursor
    ? latestNewerPage?.newerAfterId
    : commentsPage?.newerAfterId;

  const jumpToLatest = () => {
    setAnchorQueryId(undefined);
    setExtraCursors([]);
    if (hash) {
      onNavigate(itemPath(boardSlug, itemSlug));
    }
  };

  const handleLoadOlder = async () => {
    if (!hasOlder || loadingOlder || olderBeforeCreatedAt === undefined) return;
    const key = `older:${activeAnchorId ?? ""}:${olderBeforeCreatedAt}:${olderBeforeId ?? ""}`;
    setExtraCursors((current) =>
      current.some((entry) => entry.key === key)
        ? current
        : [
            ...current,
            {
              key,
              anchorKey: activeAnchorId,
              direction: "older",
              cursorCreatedAt: olderBeforeCreatedAt,
              ...(olderBeforeId !== undefined ? { cursorId: olderBeforeId } : {}),
              limit: COMMUNITY_QUERY_LIMITS.defaultCommentsLimit,
            },
          ],
    );
  };

  const handleLoadNewer = async () => {
    if (!hasNewer || loadingNewer || newerAfterCreatedAt === undefined) return;
    const key = `newer:${activeAnchorId ?? ""}:${newerAfterCreatedAt}:${newerAfterId ?? ""}`;
    setExtraCursors((current) =>
      current.some((entry) => entry.key === key)
        ? current
        : [
            ...current,
            {
              key,
              anchorKey: activeAnchorId,
              direction: "newer",
              cursorCreatedAt: newerAfterCreatedAt,
              ...(newerAfterId !== undefined ? { cursorId: newerAfterId } : {}),
              limit: COMMUNITY_QUERY_LIMITS.defaultCommentsLimit,
            },
          ],
    );
  };

  const discussion: DiscussionController | undefined =
    configured && activeItem
      ? {
          loading: commentsPage === undefined,
          comments: mergedComments,
          commentCount: commentsPage?.commentCount ?? activeItem.commentCount,
          discussionsEnabled: commentsPage?.discussionsEnabled ?? false,
          discussionLocked: commentsPage?.discussionLocked ?? Boolean(activeItem.discussionLocked),
          canComment: commentsPage?.canComment ?? false,
          hasOlder,
          loadingOlder,
          onLoadOlder: handleLoadOlder,
          hasNewer,
          loadingNewer,
          onLoadNewer: handleLoadNewer,
          onJumpToLatest: jumpToLatest,
          onCreateComment: async ({ body, requestId, attachments }) => {
            if (!commentsPage) {
              throw new Error("Discussion is still loading.");
            }
            const created = await createComment({
              boardId: commentsPage.boardId,
              feedbackItemId: commentsPage.feedbackItemId,
              body,
              requestId,
              ...(attachments && attachments.length > 0
                ? {
                    attachments: attachments.map((entry) => ({
                      stagedUploadId: entry.stagedUploadId,
                      ...(entry.altText !== undefined ? { altText: entry.altText } : {}),
                    })),
                  }
                : {}),
            });
            if (hasNewer || activeAnchorId) {
              setAnchorQueryId(undefined);
              setExtraCursors((current) =>
                current.filter((cursor) => cursor.direction !== "newer"),
              );
            }
            return created;
          },
          onEditComment: async ({ commentId, body, expectedVersion }) =>
            editComment({ commentId, body, expectedVersion }),
          onWithdrawComment: async ({ commentId, expectedVersion }) => {
            await withdrawComment({ commentId, expectedVersion });
          },
        }
      : undefined;

  const resolvedItemBoardId = boardPage?.id ?? activeItem?.boardId ?? null;
  const canModerateBoard = Boolean(
    configured &&
    viewer?.authenticated &&
    viewer.access &&
    !viewer.access.suspended &&
    resolvedItemBoardId &&
    (viewer.access.isOwner || viewer.access.maintainerBoardIds.includes(resolvedItemBoardId)),
  );
  const boardSuspended = Boolean(
    configured &&
    viewer?.authenticated &&
    resolvedItemBoardId &&
    viewer.access?.suspendedBoardIds?.includes(resolvedItemBoardId),
  );

  return (
    <Suspense fallback={<LoadingState />}>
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
        convexSiteUrl={convexSiteUrl}
        attachmentUploader={attachmentUploader}
        boardId={resolvedItemBoardId}
        canModerate={canModerateBoard}
        boardSuspended={boardSuspended}
        following={itemSubscription?.following ?? false}
        canFollow={itemSubscription?.canFollow ?? false}
        busyFollow={busyFollow}
        onToggleFollow={configured ? (next) => void handleToggleFollow(next) : undefined}
        onReportContent={configured ? (input) => reportContent(input) : undefined}
        onModerateContent={
          configured && canModerateBoard ? (input) => moderateContent(input) : undefined
        }
        onRequestMerge={
          configured && canModerateBoard && resolvedItemBoardId && activeItem
            ? () => setMergeOpen(true)
            : undefined
        }
        redirectedFromSlug={redirectedFromSlug ?? activeItem?.redirectedFromSlug ?? null}
        onDismissRedirectNotice={onDismissRedirectNotice}
      />
      {mergeOpen && configured && canModerateBoard && resolvedItemBoardId && activeItem && (
        <Suspense fallback={null}>
          <MergeDuplicateDialog
            open={mergeOpen}
            boardId={resolvedItemBoardId}
            sourceItem={activeItem}
            onOpenChange={setMergeOpen}
            onMerged={(destinationSlug) => onNavigate(itemPath(boardSlug, destinationSlug))}
          />
        </Suspense>
      )}
    </Suspense>
  );
}

function BoardRouteView({
  routeKey,
  route,
  configured,
  fallbackBoard,
  fallbackItems,
  convexClient,
  convexSiteUrl,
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
  onShellMeta,
}: {
  routeKey: string;
  route: Extract<PortalRouteState, { kind: "board" }>;
  configured: boolean;
  fallbackBoard: PortalBoard | null;
  fallbackItems: readonly FeedbackItem[];
  convexClient: ConvexReactClient;
  convexSiteUrl: string;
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
  onShellMeta: (meta: RouteShellMeta) => void;
}) {
  const [previewItemId, setPreviewItemId] = useState<string | null>(null);
  const pageLimit =
    route.view === "feedback"
      ? COMMUNITY_QUERY_LIMITS.defaultBoardItemsLimit
      : COMMUNITY_QUERY_LIMITS.maxBoardItemsLimit;
  const safeQuery = sanitizeBoardSearchInput(route.q).trim();
  const safeCategory = route.category ? sanitizeBoardCategoryParam(route.category) : null;
  const queryArgs = useMemo(
    () =>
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
          },
    [
      route.view,
      route.boardSlug,
      route.sort,
      route.status,
      route.itemKind,
      safeQuery,
      safeCategory,
      pageLimit,
    ],
  );
  const boardPage = useCachedQuery(
    api.portal.getBoard,
    configured ? queryArgs : "skip",
    portalCaches.boardPage,
  );
  const setVoteMutation = useMutation(api.portal.setVote);
  const viewScope = `${route.boardSlug}:${route.view}`;
  const [lastKnownForView, setLastKnownForView] = useState<{
    scope: string;
    page: typeof boardPage;
  } | null>(null);
  if (
    boardPage !== undefined &&
    (lastKnownForView?.scope !== viewScope || lastKnownForView.page !== boardPage)
  ) {
    setLastKnownForView({ scope: viewScope, page: boardPage });
  }
  const [pagination, setPagination] = useState<BoardPaginationState | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [busyVoteItemId, setBusyVoteItemId] = useState<string | null>(null);
  const [voteErrorState, setVoteErrorState] = useState<{ scope: string; message: string } | null>(
    null,
  );

  const effectivePage =
    boardPage !== undefined
      ? boardPage
      : lastKnownForView?.scope === viewScope
        ? lastKnownForView.page
        : undefined;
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
    if (boardPage?.board) {
      seedCachedBoards([boardPage.board]);
    }
    if (boardPage?.items && boardPage.items.length > 0) {
      seedCachedItems(boardPage.items);
    }
  }, [boardPage]);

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

  const seededBoard = useMemo(
    () => getSeededBoard(route.boardSlug) ?? fallbackBoard,
    [route.boardSlug, fallbackBoard],
  );
  const activeBoard = configured
    ? effectivePage === null
      ? null
      : (effectivePage?.board ?? seededBoard)
    : fallbackBoard;

  useEffect(() => {
    onShellMeta({ routeKey, board: activeBoard });
  }, [onShellMeta, routeKey, activeBoard]);

  if (configured && !seededBoard && effectivePage === undefined) {
    return <LoadingState />;
  }

  if (!activeBoard) {
    return <BoardNotFound onNavigate={onNavigate} />;
  }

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

  const previewIndex = previewItemId
    ? boardItems.findIndex((item) => item.id === previewItemId)
    : -1;
  const previewItem = previewIndex >= 0 ? (boardItems[previewIndex] ?? null) : null;

  return (
    <>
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
          boardSummary={activeBoard.summary}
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
          onPreviewItem={(item) => {
            void loadPreviewSheetModule();
            setPreviewItemId(item.id);
          }}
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
      {effectiveSubmitOpen && configured && viewer?.authenticated && activeBoardId && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
      {previewItem !== null && (
        <Suspense fallback={null}>
          <ItemPreviewSheet
            item={previewItem}
            boardSlug={activeBoard.slug}
            configured={configured}
            votingMode={votingMode}
            convexSiteUrl={convexSiteUrl}
            busyVote={busyVoteItemId === previewItem.id}
            canStepPrev={previewIndex > 0}
            canStepNext={previewIndex >= 0 && previewIndex < boardItems.length - 1}
            onStepPrev={() => {
              const prev = boardItems[previewIndex - 1];
              if (prev) setPreviewItemId(prev.id);
            }}
            onStepNext={() => {
              const next = boardItems[previewIndex + 1];
              if (next) setPreviewItemId(next.id);
            }}
            onVote={(item, direction) => void handleVote(item, direction)}
            onOpenFull={(href) => {
              setPreviewItemId(null);
              onNavigate(href);
            }}
            onClose={() => setPreviewItemId(null)}
          />
        </Suspense>
      )}
    </>
  );
}

function PortalStatusView({
  hubBranding,
  onRetry,
  convexClient,
  convexSiteUrl,
}: {
  hubBranding: PortalBranding;
  onRetry: () => void;
  convexClient: ConvexReactClient;
  convexSiteUrl: string;
}) {
  const status = useQuery(api.portal.status, {});
  const methods = useQuery(api.auth.methods, {});
  const viewer = useQuery(api.auth.viewer, {}) as PortalViewer | undefined;
  const authState = useConvexAuth();
  const { setSession, signOut } = useAuthActions();
  const updateDisplayName = useMutation(api.participants.updateDisplayName);
  const completeSignInWithGithub = useMutation(api.auth.completeSignInWithGithub);
  const completeSignInWithGoogle = useMutation(api.auth.completeSignInWithGoogle);
  const completeLinkWithGithub = useMutation(api.auth.completeLinkWithGithub);
  const completeLinkWithGoogle = useMutation(api.auth.completeLinkWithGoogle);
  const connection = useConvexConnectionState();
  const { route, hash, navigate, replaceRoute } = usePortalNavigation();
  const [demoVotes, setDemoVotes] = useState<ReadonlyMap<string, ViewerVote>>(() => new Map());
  const [signInOpen, setSignInOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const toast = useToast();
  const handledOAuthCodeRef = useRef<string | null>(null);

  useShortcut({
    key: "k",
    meta: true,
    allowInInput: true,
    allowInOverlay: true,
    onTrigger: () => setPaletteOpen((open) => !open),
  });

  useShortcut({
    key: "?",
    onTrigger: () => setShortcutsOpen((open) => !open),
  });
  const [redirectNotice, setRedirectNotice] = useState<{
    readonly boardSlug: string;
    readonly canonicalSlug: string;
    readonly fromSlug: string;
  } | null>(null);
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

  const dismissAuthError = useCallback(() => {
    setAuthError(null);
    clearStoredCallbackAuthError();
  }, []);

  const viewerCacheScope = authState.isAuthenticated
    ? viewer?.authenticated
      ? `user:${viewer.participant.handle}`
      : "auth-pending"
    : "guest";
  const prevViewerScopeRef = useRef(viewerCacheScope);

  useEffect(() => {
    if (prevViewerScopeRef.current !== viewerCacheScope) {
      prevViewerScopeRef.current = viewerCacheScope;
      // React runs child effects before parent effects, so any stale live result a descendant
      // wrote under the incoming scope during this commit is wiped here immediately.
      clearPortalCache();
    }
  }, [viewerCacheScope]);

  useEffect(() => {
    if (route.kind === "sign-in-with-link") return;
    const url = new URL(window.location.href);
    const code = url.searchParams.get(COMMUNITY_OAUTH_CODE_PARAM)?.trim();
    if (!code) return;
    if (handledOAuthCodeRef.current === code) return;

    const pending = readPendingOAuthFlow();
    if (!pending) {
      handledOAuthCodeRef.current = code;
      url.searchParams.delete(COMMUNITY_OAUTH_CODE_PARAM);
      url.searchParams.delete(COMMUNITY_OAUTH_ERROR_PARAM);
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      void Promise.resolve().then(() => setAuthError("invalid_state"));
      return;
    }
    if (pending.mode === "link" && authState.isLoading) {
      return;
    }

    handledOAuthCodeRef.current = code;
    clearPendingOAuthFlow();
    url.searchParams.delete(COMMUNITY_OAUTH_CODE_PARAM);
    url.searchParams.delete(COMMUNITY_OAUTH_ERROR_PARAM);
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);

    void (async () => {
      try {
        if (pending.mode === "link") {
          const result =
            pending.provider === "github"
              ? await completeLinkWithGithub({ code, state: pending.state })
              : await completeLinkWithGoogle({ code, state: pending.state });
          if (result.status === "error") {
            setAuthError(result.userError.error);
            return;
          }
          dismissAuthError();
          toast.show(t("community.auth.linked"));
          navigate(pending.returnPath);
          return;
        }
        const result =
          pending.provider === "github"
            ? await completeSignInWithGithub({ code, state: pending.state })
            : await completeSignInWithGoogle({ code, state: pending.state });
        if (result.status === "error") {
          setAuthError(result.userError.error);
          return;
        }
        await setSession(result.tokens);
        dismissAuthError();
        navigate(pending.returnPath);
      } catch (error) {
        setAuthError(extractAuthErrorCode(error) || "provider_failed");
      }
    })();
  }, [
    route.kind,
    authState.isLoading,
    completeSignInWithGithub,
    completeSignInWithGoogle,
    completeLinkWithGithub,
    completeLinkWithGoogle,
    setSession,
    dismissAuthError,
    navigate,
    toast,
  ]);

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut();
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

  const [shellMeta, setShellMeta] = useState<RouteShellMeta | null>(null);
  const handleShellMeta = useCallback((meta: RouteShellMeta) => {
    setShellMeta((current) => {
      if (
        current &&
        current.routeKey === meta.routeKey &&
        current.board === meta.board &&
        current.pageTitle === meta.pageTitle
      ) {
        return current;
      }
      return meta;
    });
  }, []);

  useEffect(() => {
    if (status?.boards) {
      seedCachedBoards(status.boards);
    }
    if (status?.items) {
      seedCachedItems(status.items);
    }
  }, [status]);

  const handlePrewarm = useCallback(
    (href: string) => {
      prewarmPortalRoute(convexClient, href, {
        configured: Boolean(status?.configured),
        onPreloadChunk: (kind) => {
          if (kind === "item") void loadDetailPageModule();
          else if (kind === "manage") void loadManagementModule();
          else if (kind === "following") void loadFollowingModule();
          else if (kind === "unsubscribe") void loadUnsubscribeModule();
        },
      });
    },
    [convexClient, status?.configured],
  );

  const authControls = (
    <AuthHeaderControls
      methods={methods}
      viewer={viewer}
      activeRoute={route.kind === "following" || route.kind === "manage" ? route.kind : undefined}
      onOpenSignIn={() => {
        void loadAuthDialogModule();
        setSignInOpen(true);
      }}
      onOpenAccount={() => {
        void loadAuthDialogModule();
        setAccountOpen(true);
      }}
      onOpenFollowing={() => navigate(followingPath)}
      onOpenManage={() => navigate(managePath)}
      onPrewarmFollowing={() => handlePrewarm(followingPath)}
      onPrewarmManage={() => handlePrewarm(managePath)}
      onSignOut={() => void handleSignOut()}
      signingOut={signingOut}
    />
  );

  const activePaletteBoard =
    route.kind === "board" || route.kind === "item"
      ? (status?.boards.find((b) => b.slug === route.boardSlug) ??
        getSeededBoard(route.boardSlug) ??
        null)
      : null;
  const activePaletteItems = activePaletteBoard
    ? (status?.items.filter((i) => i.projectSlug === activePaletteBoard.slug) ?? [])
    : (status?.items ?? []);
  const viewerAccess = viewer?.authenticated ? viewer.access : undefined;
  const canManagePalette = Boolean(
    viewerAccess &&
    !viewerAccess.suspended &&
    (viewerAccess.isOwner ||
      viewerAccess.maintainerBoardIds.length > 0 ||
      viewerAccess.canClaimBootstrap),
  );

  const authDialogs = (
    <>
      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            onOpenChange={setPaletteOpen}
            boards={status?.boards ?? []}
            activeBoard={activePaletteBoard}
            boardItems={activePaletteItems}
            canManage={canManagePalette}
            isOwner={Boolean(viewerAccess?.isOwner)}
            isAuthenticated={Boolean(viewer?.authenticated)}
            canSubmit={false}
            onNavigate={navigate}
            onOpenShortcuts={() => setShortcutsOpen(true)}
          />
        </Suspense>
      )}
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        </Suspense>
      )}
      {signInOpen &&
        methods &&
        (methods.providers.length > 0 || methods.emailLink || methods.passkey) && (
          <Suspense fallback={null}>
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
              initialError={authError}
              onClearInitialError={dismissAuthError}
              onSignedIn={() => {
                justSignedInRef.current = true;
                dismissAuthError();
              }}
            />
          </Suspense>
        )}
      {accountOpen && viewer?.authenticated && methods && (
        <Suspense fallback={null}>
          <AccountDialog
            open={accountOpen}
            onOpenChange={setAccountOpen}
            viewer={viewer}
            methods={methods}
            initialError={authError}
            onClearInitialError={dismissAuthError}
            onOpenFollowing={() => navigate(followingPath)}
            onUpdateDisplayName={async (displayName) => {
              await updateDisplayName({ displayName });
              toast.show(t("community.auth.saved"));
            }}
          />
        </Suspense>
      )}
    </>
  );

  const inlineAuthBanner =
    authError && !signInOpen && !accountOpen ? (
      <AuthErrorBanner errorCode={authError} onDismiss={dismissAuthError} />
    ) : null;

  const isDisconnected =
    !connection.isWebSocketConnected &&
    (connection.connectionRetries > 0 || connection.hasEverConnected);

  const setDemoVote = (itemKey: string, direction: ViewerVote) => {
    setDemoVotes((current) => {
      const next = new Map(current);
      if (direction === null) next.delete(itemKey);
      else next.set(itemKey, direction);
      return next;
    });
  };

  const canSignIn = Boolean(
    methods && (methods.providers.length > 0 || methods.emailLink || methods.passkey),
  );

  const currentRouteKey =
    route.kind === "item"
      ? `item:${route.boardSlug}/${route.itemSlug}`
      : route.kind === "board"
        ? `board:${route.boardSlug}`
        : route.kind;

  const activeShellMeta = shellMeta?.routeKey === currentRouteKey ? shellMeta : null;
  const routeBoardFallback =
    route.kind === "board" || route.kind === "item"
      ? (status?.boards.find((candidate) => candidate.slug === route.boardSlug) ??
        getSeededBoard(route.boardSlug) ??
        null)
      : null;
  const resolvedShellBoard =
    !isDisconnected && status !== undefined && (route.kind === "board" || route.kind === "item")
      ? activeShellMeta && activeShellMeta.board !== undefined
        ? activeShellMeta.board
        : routeBoardFallback
      : null;

  const shellBranding: PortalBranding = resolvedShellBoard
    ? {
        name: resolvedShellBoard.name,
        brandMarkUrl: resolvedShellBoard.brandMarkUrl ?? null,
        accentColor: resolvedShellBoard.accentColor ?? null,
      }
    : hubBranding;

  const shellPageTitle =
    isDisconnected || status === undefined
      ? undefined
      : route.kind === "following"
        ? t("community.notifications.heading")
        : route.kind === "unsubscribe"
          ? t("community.notifications.unsubscribeHeading")
          : route.kind === "manage"
            ? t("community.manage.heading")
            : route.kind === "item"
              ? (activeShellMeta?.pageTitle ??
                getSeededItem(route.boardSlug, route.itemSlug)?.title)
              : undefined;

  const shellWide =
    !isDisconnected &&
    status !== undefined &&
    (route.kind === "manage" || (route.kind === "board" && route.view === "roadmap"));

  let routeBody: ReactNode;
  if (isDisconnected) {
    routeBody = <UnavailableState reason="connection" onRetry={onRetry} />;
  } else if (status === undefined) {
    routeBody = <LoadingState />;
  } else if (route.kind === "following") {
    routeBody = (
      <Suspense fallback={<LoadingState />}>
        <FollowingView
          viewer={viewer}
          canSignIn={canSignIn}
          filter={route}
          onOpenSignIn={() => setSignInOpen(true)}
          onChangeFilter={(filter) => replaceRoute({ kind: "following", ...filter })}
          onNavigate={navigate}
        />
      </Suspense>
    );
  } else if (route.kind === "sign-in-with-link") {
    routeBody = (
      <MagicLinkCallbackView
        code={route.code}
        mode={route.mode}
        onCompleted={(returnPath, completedMode) => {
          dismissAuthError();
          if (completedMode === "link") {
            toast.show(t("community.auth.emailCodeEnabled"));
          }
          navigate(returnPath);
        }}
        onNavigate={navigate}
      />
    );
  } else if (route.kind === "unsubscribe") {
    routeBody = (
      <Suspense fallback={<LoadingState />}>
        <UnsubscribeView
          token={route.token}
          canSignIn={canSignIn}
          onOpenSignIn={() => setSignInOpen(true)}
          onNavigate={navigate}
        />
      </Suspense>
    );
  } else if (route.kind === "manage") {
    routeBody = (
      <Suspense fallback={<LoadingState />}>
        <ManagementView
          viewer={viewer}
          canSignIn={canSignIn}
          filter={route}
          onOpenSignIn={() => setSignInOpen(true)}
          onChangeFilter={(filter) => replaceRoute({ kind: "manage", ...filter })}
          onNavigate={navigate}
        />
      </Suspense>
    );
  } else if (route.kind === "directory") {
    routeBody = (
      <BoardDirectoryView
        boards={status.boards}
        items={status.items}
        query={route.q}
        onChangeQuery={(q) => replaceRoute({ kind: "directory", q })}
        onNavigate={navigate}
      />
    );
  } else if (route.kind === "item") {
    const fallbackBoard =
      status.boards.find((candidate) => candidate.slug === route.boardSlug) ?? null;
    const fallbackItems = status.items.filter((item) => item.projectSlug === route.boardSlug);
    const fallbackItem =
      fallbackItems.find((candidate) => candidate.slug === route.itemSlug) ?? null;
    const activeRedirectFrom =
      redirectNotice &&
      redirectNotice.boardSlug === route.boardSlug &&
      redirectNotice.canonicalSlug === route.itemSlug
        ? redirectNotice.fromSlug
        : null;
    routeBody = (
      <ItemRouteView
        key={`${route.boardSlug}/${route.itemSlug}`}
        routeKey={currentRouteKey}
        boardSlug={route.boardSlug}
        itemSlug={route.itemSlug}
        hash={hash}
        configured={status.configured}
        convexSiteUrl={convexSiteUrl}
        fallbackBoard={fallbackBoard}
        fallbackItem={fallbackItem}
        viewer={viewer}
        canSignIn={canSignIn}
        demoVotes={demoVotes}
        onDemoVote={setDemoVote}
        onOpenSignIn={() => setSignInOpen(true)}
        onNavigate={(href) => {
          setRedirectNotice(null);
          navigate(href);
        }}
        redirectedFromSlug={activeRedirectFrom}
        onCanonicalRedirect={(canonicalSlug, fromSlug) => {
          setRedirectNotice({ boardSlug: route.boardSlug, canonicalSlug, fromSlug });
          replaceRoute(
            { kind: "item", boardSlug: route.boardSlug, itemSlug: canonicalSlug },
            { preserveHash: true },
          );
        }}
        onDismissRedirectNotice={() => setRedirectNotice(null)}
        onShellMeta={handleShellMeta}
      />
    );
  } else {
    const fallbackBoard =
      status.boards.find((candidate) => candidate.slug === route.boardSlug) ?? null;
    const fallbackItems = status.items.filter((item) => item.projectSlug === route.boardSlug);
    routeBody = (
      <BoardRouteView
        key={route.boardSlug}
        routeKey={currentRouteKey}
        route={route}
        configured={status.configured}
        fallbackBoard={fallbackBoard}
        fallbackItems={fallbackItems}
        convexClient={convexClient}
        convexSiteUrl={convexSiteUrl}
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
        onShellMeta={handleShellMeta}
      />
    );
  }

  return (
    <PortalCacheScopeContext.Provider value={viewerCacheScope}>
      <PortalShell
        branding={shellBranding}
        pageTitle={shellPageTitle}
        activeBoard={resolvedShellBoard ?? undefined}
        boards={status?.boards}
        activeView={route.kind === "board" && resolvedShellBoard ? route.view : null}
        wide={shellWide}
        onNavigate={navigate}
        onPrewarm={handlePrewarm}
        onOpenPalette={
          !isDisconnected && status !== undefined
            ? () => {
                void loadPaletteModule();
                setPaletteOpen(true);
              }
            : undefined
        }
        authControls={isDisconnected ? undefined : authControls}
      >
        {!isDisconnected && status !== undefined && inlineAuthBanner}
        {routeBody}
        {!isDisconnected && authDialogs}
      </PortalShell>
    </PortalCacheScopeContext.Provider>
  );
}

const convexAuthApi = {
  refreshSession: api.auth.refreshSession,
  signOut: api.auth.signOut,
  isAuthenticated: api.auth.isAuthenticated,
};

const noAmbientSignIns: never[] = [];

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

  useEffect(() => managed.attach(), [managed]);

  return (
    <PortalErrorBoundary branding={hubBranding} onRetry={onRetry}>
      <ConvexAuthProvider
        client={managed.client}
        storageNamespace={COMMUNITY_AUTH_STORAGE_PREFIX}
        api={convexAuthApi}
        ambientSignIns={noAmbientSignIns}
      >
        <PortalStatusView
          hubBranding={hubBranding}
          onRetry={onRetry}
          convexClient={managed.client}
          convexSiteUrl={convexSiteUrl}
        />
      </ConvexAuthProvider>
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
        <ToastProvider>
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
        </ToastProvider>
      </TooltipProvider>
    </ThemeProvider>
  );
}
