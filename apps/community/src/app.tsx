import { Component, useEffect, useMemo, useState, type ErrorInfo, type ReactNode } from "react";
import { ConvexBetterAuthProvider } from "@convex-dev/better-auth/react";
import { ConvexReactClient, useConvexConnectionState, useMutation, useQuery } from "convex/react";
import { AlertCircle, ArrowLeft, Inbox, RefreshCw, X } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@kanvil/ui/alert";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Skeleton } from "@kanvil/ui/skeleton";
import { Spinner } from "@kanvil/ui/spinner";
import { ThemeProvider } from "@kanvil/ui/theme-provider";
import { TooltipProvider } from "@kanvil/ui/tooltip";
import { api } from "../convex/_generated/api";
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
import {
  clearPrivateCommunityAuthCache,
  clearStoredCallbackAuthError,
  createCommunityAuthClient,
  mapCommunityAuthError,
  readAndConsumeCallbackAuthError,
  type CommunityAuthClient,
} from "./lib/auth-client.ts";
import { readPublicRuntimeConfig, type PublicRuntimeConfig } from "./lib/config.ts";
import { createManagedClient } from "./lib/convex-client.ts";
import {
  managePath,
  parsePortalLocation,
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
  const [authError, setAuthError] = useState<string | null>(() =>
    readAndConsumeCallbackAuthError(),
  );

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
          onOpenChange={setSignInOpen}
          methods={methods}
          authClient={authClient}
          initialError={authError}
          onClearInitialError={dismissAuthError}
          onSignedIn={() => {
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

  const activeBoard = status.boards.find((candidate) => candidate.slug === route.boardSlug) ?? null;

  if (!activeBoard) {
    return (
      <PortalShell branding={hubBranding} onNavigate={navigate} authControls={authControls}>
        {inlineAuthBanner}
        <BoardNotFound onNavigate={navigate} />
        {authDialogs}
      </PortalShell>
    );
  }

  const boardBranding: PortalBranding = {
    name: activeBoard.name,
    brandMarkUrl: activeBoard.brandMarkUrl ?? null,
    accentColor: activeBoard.accentColor ?? null,
  };
  const boardItems = status.items.filter((item) => item.projectSlug === activeBoard.slug);

  if (route.kind === "item") {
    const activeItem = boardItems.find((candidate) => candidate.slug === route.itemSlug) ?? null;
    const itemKey = activeItem ? `${activeItem.projectSlug}/${activeItem.slug}` : "";
    return (
      <PortalShell
        branding={boardBranding}
        pageTitle={activeItem?.title}
        activeBoard={activeBoard}
        boards={status.boards}
        activeView={null}
        onNavigate={navigate}
        authControls={authControls}
      >
        {inlineAuthBanner}
        <FeedbackDetailPage
          board={activeBoard}
          item={activeItem}
          voted={activeItem ? votedKeys.has(itemKey) : false}
          onToggleVote={toggleVote}
          onNavigate={navigate}
        />
        {authDialogs}
      </PortalShell>
    );
  }

  return (
    <PortalShell
      branding={boardBranding}
      activeBoard={activeBoard}
      boards={status.boards}
      activeView={route.view}
      onNavigate={navigate}
      authControls={authControls}
    >
      {inlineAuthBanner}
      {route.view === "feedback" && (
        <FeedbackListView
          boardSlug={activeBoard.slug}
          items={boardItems}
          filter={route}
          votedSlugs={votedKeys}
          onChangeFilter={(filter) =>
            replaceRoute({
              kind: "board",
              boardSlug: activeBoard.slug,
              view: "feedback",
              ...filter,
            })
          }
          onToggleVote={toggleVote}
          onNavigate={navigate}
        />
      )}
      {route.view === "roadmap" && (
        <RoadmapView
          boardSlug={activeBoard.slug}
          items={boardItems}
          votedSlugs={votedKeys}
          onToggleVote={toggleVote}
          onNavigate={navigate}
        />
      )}
      {route.view === "changelog" && (
        <ChangelogView boardSlug={activeBoard.slug} items={boardItems} onNavigate={navigate} />
      )}
      {authDialogs}
    </PortalShell>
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
