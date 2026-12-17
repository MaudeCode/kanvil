import { Component, useEffect, useMemo, useState, type ErrorInfo, type ReactNode } from "react";
import {
  ConvexProvider,
  ConvexReactClient,
  useConvexConnectionState,
  useQuery,
} from "convex/react";
import { AlertCircle, Languages, Monitor, Moon, RefreshCw, Sun } from "lucide-react";
import {
  localeDetails,
  locales,
  t,
  type Locale,
  type LocalePreference,
} from "@kanvil/contracts/i18n";
import { brandMark, type ThemeMode } from "@kanvil/contracts/theme";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import { Brand } from "@kanvil/ui/brand";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@kanvil/ui/dropdown-menu";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { Separator } from "@kanvil/ui/separator";
import { Skeleton } from "@kanvil/ui/skeleton";
import { Spinner } from "@kanvil/ui/spinner";
import { modeNames, ThemeProvider, useTheme } from "@kanvil/ui/theme-provider";
import { TooltipProvider } from "@kanvil/ui/tooltip";
import { api } from "../convex/_generated/api";
import { readPublicRuntimeConfig, type PublicRuntimeConfig } from "./lib/config.ts";
import { createManagedClient } from "./lib/convex-client.ts";
import { setLocalePreference, useLocalePreference } from "./lib/locale.tsx";

const themeModes: readonly ThemeMode[] = ["system", "light", "dark"];
const isLocaleValue = (value: string): value is Locale =>
  locales.some((candidate) => candidate === value);

function AppearanceMenu() {
  const { mode, resolved, setMode } = useTheme();
  const Icon = mode === "system" ? Monitor : resolved === "dark" ? Moon : Sun;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<IconButton label={t("community.shell.appearance")} />}>
        <Icon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuRadioGroup
          value={mode}
          onValueChange={(value) => {
            if (value === "system" || value === "light" || value === "dark") setMode(value);
          }}
        >
          {themeModes.map((option) => (
            <DropdownMenuRadioItem key={option} value={option} closeOnClick>
              {modeNames[option]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function LanguageMenu() {
  const { preference } = useLocalePreference();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<IconButton label={t("common.language.label")} />}>
        <Languages />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-72 w-48">
        <DropdownMenuRadioGroup
          value={preference}
          onValueChange={(value) => {
            const next: LocalePreference =
              value === "system" ? "system" : isLocaleValue(value) ? value : "system";
            void setLocalePreference(next);
          }}
        >
          <DropdownMenuRadioItem value="system" closeOnClick>
            {t("common.language.system")}
          </DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {locales.map((locale) => (
            <DropdownMenuRadioItem key={locale} value={locale} closeOnClick>
              {localeDetails[locale].name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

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
        <Skeleton className="h-6 w-48 max-w-full" />
        <Skeleton className="h-4 w-72 max-w-full" />
        <Skeleton className="h-4 w-56 max-w-full" />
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

class PortalErrorBoundary extends Component<
  { children: ReactNode; onRetry: () => void },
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
      return <UnavailableState reason="connection" onRetry={this.props.onRetry} />;
    }
    return this.props.children;
  }
}

function PortalStatusView({ onRetry }: { onRetry: () => void }) {
  const status = useQuery(api.portal.status, {});
  const connection = useConvexConnectionState();
  const title = status?.installationName ?? t("community.shell.title");

  useEffect(() => {
    document.title = status?.installationName
      ? t("community.shell.documentTitle", { name: status.installationName })
      : t("community.shell.title");
  }, [status?.installationName]);

  if (
    !connection.isWebSocketConnected &&
    (connection.connectionRetries > 0 || connection.hasEverConnected)
  ) {
    return <UnavailableState reason="connection" onRetry={onRetry} />;
  }

  if (status === undefined) {
    return <LoadingState />;
  }

  return (
    <section className="flex flex-1 flex-col animate-in fade-in-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="min-w-0">{title}</h1>
        <Badge variant="outline" className="gap-1.5">
          <span className="size-1.5 rounded-full bg-[var(--success)]" aria-hidden="true" />
          {t("community.state.ready")}
        </Badge>
      </div>
      <Separator className="my-6" />
      <Empty className="py-16">
        <EmptyHeader>
          <EmptyMedia>
            <svg
              className="h-9 w-16 text-muted-foreground/30"
              viewBox={brandMark.viewBox}
              aria-hidden="true"
            >
              <path d={brandMark.path} fill="none" stroke="currentColor" strokeWidth={5} />
            </svg>
          </EmptyMedia>
          <EmptyTitle>{t("community.ready.noBoards")}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    </section>
  );
}

function ConnectedPortalSession({
  convexUrl,
  onRetry,
}: {
  convexUrl: string;
  onRetry: () => void;
}) {
  const managed = useMemo(
    () => createManagedClient(() => new ConvexReactClient(convexUrl, { logger: false })),
    [convexUrl],
  );

  useEffect(() => managed.attach(), [managed]);

  return (
    <PortalErrorBoundary onRetry={onRetry}>
      <ConvexProvider client={managed.client}>
        <PortalStatusView onRetry={onRetry} />
      </ConvexProvider>
    </PortalErrorBoundary>
  );
}

function ConnectedPortal({ convexUrl }: { convexUrl: string }) {
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((count) => count + 1);
  return <ConnectedPortalSession key={attempt} convexUrl={convexUrl} onRetry={retry} />;
}

export function App({ config = readPublicRuntimeConfig() }: { config?: PublicRuntimeConfig }) {
  useEffect(() => {
    document.title = t("community.shell.title");
  }, []);

  return (
    <ThemeProvider storagePrefix="kanvil-community">
      <TooltipProvider>
        <div className="flex min-h-svh flex-col bg-background text-foreground">
          <a
            href="#main"
            className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-float"
          >
            {t("shell.app.skipToContent")}
          </a>
          <header className="border-b">
            <div className="mx-auto flex w-full max-w-4xl items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
              <span className="flex min-w-0 items-center gap-2">
                <Brand badge={t("community.shell.brand")} />
              </span>
              <nav
                aria-label={t("community.shell.navigation")}
                className="flex shrink-0 items-center gap-1"
              >
                <AppearanceMenu />
                <LanguageMenu />
              </nav>
            </div>
          </header>
          <main
            id="main"
            tabIndex={-1}
            className="mx-auto flex w-full max-w-4xl flex-1 flex-col px-4 py-6 outline-none sm:px-6"
          >
            {config.convexUrl ? (
              <ConnectedPortal convexUrl={config.convexUrl} />
            ) : (
              <UnavailableState reason="unconfigured" />
            )}
          </main>
        </div>
      </TooltipProvider>
    </ThemeProvider>
  );
}
