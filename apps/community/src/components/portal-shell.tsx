import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Check,
  ChevronsUpDown,
  Languages,
  LayoutGrid,
  Monitor,
  Moon,
  Search,
  Sun,
} from "lucide-react";
import {
  localeDetails,
  locales,
  t,
  type Locale,
  type LocalePreference,
} from "@kanvil/contracts/i18n";
import { brandMark, type ThemeMode } from "@kanvil/contracts/theme";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@kanvil/ui/dropdown-menu";
import { IconButton } from "@kanvil/ui/icon-button";
import { modeNames, useTheme } from "@kanvil/ui/theme-provider";
import type { PortalBoard } from "../../convex/exampleContent.ts";
import { parseAccentColor, parseBrandMarkUrl, resolveReadableAccentTokens } from "../lib/config.ts";
import { boardPath, portalViews, type PortalView } from "../lib/filters.ts";
import { setLocalePreference, useLocalePreference } from "../lib/locale.tsx";
import { isPlainLeftClick } from "../lib/navigation.ts";

const themeModes: readonly ThemeMode[] = ["system", "light", "dark"];
const isLocaleValue = (value: string): value is Locale =>
  locales.some((candidate) => candidate === value);

export interface PortalBranding {
  name: string;
  brandMarkUrl: string | null;
  accentColor: string | null;
}

export function BackToDirectoryLink({ onNavigate }: { onNavigate: (path: string) => void }) {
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

export function BrandAvatar({
  name,
  brandMarkUrl,
  accentColor,
  size = "md",
}: {
  name: string;
  brandMarkUrl?: string | null | undefined;
  accentColor?: string | null | undefined;
  size?: "sm" | "md" | "lg";
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const monogram = Array.from(name.trim())[0]?.toUpperCase() ?? "C";
  const safeBrandMarkUrl = parseBrandMarkUrl(brandMarkUrl);
  const safeAccentColor = parseAccentColor(accentColor);
  const accentTokens = resolveReadableAccentTokens(safeAccentColor, "light");
  const box =
    size === "sm"
      ? "size-5 rounded-md text-[10px]"
      : size === "lg"
        ? "size-9 rounded-xl text-sm"
        : "size-7 rounded-lg text-[13px]";

  if (safeBrandMarkUrl && failedUrl !== safeBrandMarkUrl) {
    return (
      <img
        src={safeBrandMarkUrl}
        alt=""
        aria-hidden="true"
        referrerPolicy="no-referrer"
        onError={() => setFailedUrl(safeBrandMarkUrl)}
        className={`${box} shrink-0 object-contain`}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      style={
        safeAccentColor
          ? {
              background: `linear-gradient(135deg, ${safeAccentColor}, color-mix(in oklab, ${safeAccentColor} 78%, black))`,
              color: accentTokens?.monogramForeground ?? "#ffffff",
            }
          : undefined
      }
      className={`community-monogram inline-flex shrink-0 items-center justify-center font-semibold tracking-tight text-white ${box}`}
    >
      {monogram}
    </span>
  );
}

function HeaderBrand({
  branding,
  activeBoard,
  boards,
  onNavigate,
}: {
  branding: PortalBranding;
  activeBoard?: PortalBoard | undefined;
  boards?: readonly PortalBoard[] | undefined;
  onNavigate?: ((path: string) => void) | undefined;
}) {
  if (activeBoard && onNavigate) {
    const switcherBoards = boards ?? [];
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t("community.directory.switchProject")}
          className="flex min-w-0 items-center gap-2.5 rounded-lg py-1 pr-2 pl-1 text-left transition-colors outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <BrandAvatar
            name={activeBoard.name}
            brandMarkUrl={activeBoard.brandMarkUrl}
            accentColor={activeBoard.accentColor}
          />
          <span
            dir="auto"
            className="truncate text-[15px] font-semibold tracking-[-0.02em] text-foreground"
          >
            {activeBoard.name}
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          {switcherBoards.map((board) => {
            const current = board.slug === activeBoard.slug;
            return (
              <DropdownMenuItem
                key={board.slug}
                onClick={() => onNavigate(boardPath(board.slug))}
                className="gap-2.5"
              >
                <BrandAvatar
                  name={board.name}
                  brandMarkUrl={board.brandMarkUrl}
                  accentColor={board.accentColor}
                  size="sm"
                />
                <span dir="auto" className="min-w-0 flex-1 truncate font-medium">
                  {board.name}
                </span>
                {current && <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}
              </DropdownMenuItem>
            );
          })}
          {switcherBoards.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem onClick={() => onNavigate("/")} className="gap-2.5">
            <LayoutGrid className="size-4 text-muted-foreground" aria-hidden="true" />
            <span>{t("community.directory.allProjects")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <a
      href="/"
      onClick={(event) => {
        if (onNavigate && isPlainLeftClick(event)) {
          event.preventDefault();
          onNavigate("/");
        }
      }}
      className="flex min-w-0 items-center gap-2.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <BrandAvatar
        name={branding.name}
        brandMarkUrl={branding.brandMarkUrl}
        accentColor={branding.accentColor}
      />
      <span
        dir="auto"
        className="truncate text-[15px] font-semibold tracking-[-0.02em] text-foreground"
      >
        {branding.name}
      </span>
    </a>
  );
}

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

export function PortalShell({
  branding,
  pageTitle,
  activeBoard,
  boards,
  activeView,
  wide = false,
  onNavigate,
  onPrewarm,
  onOpenPalette,
  authControls,
  children,
}: {
  branding: PortalBranding;
  pageTitle?: string | undefined;
  activeBoard?: PortalBoard | undefined;
  boards?: readonly PortalBoard[] | undefined;
  activeView?: PortalView | null | undefined;
  wide?: boolean;
  onNavigate?: ((path: string) => void) | undefined;
  onPrewarm?: ((href: string) => void) | undefined;
  onOpenPalette?: (() => void) | undefined;
  authControls?: ReactNode;
  children: ReactNode;
}) {
  const { resolved } = useTheme();

  useEffect(() => {
    document.title = pageTitle ? `${pageTitle} · ${branding.name}` : branding.name;
  }, [branding.name, pageTitle]);

  useEffect(() => {
    const tokens = resolveReadableAccentTokens(branding.accentColor, resolved);
    const root = document.documentElement;
    if (!tokens) {
      root.style.removeProperty("--primary");
      root.style.removeProperty("--primary-foreground");
      root.style.removeProperty("--ring");
      return;
    }
    root.style.setProperty("--primary", tokens.primary);
    root.style.setProperty("--primary-foreground", tokens.primaryForeground);
    root.style.setProperty("--ring", tokens.ring);
  }, [branding.accentColor, resolved]);

  useEffect(() => {
    return () => {
      const root = document.documentElement;
      root.style.removeProperty("--primary");
      root.style.removeProperty("--primary-foreground");
      root.style.removeProperty("--ring");
    };
  }, []);

  const showBoardTabs = Boolean(activeBoard && onNavigate);
  const containerWidth = wide ? "max-w-6xl" : "max-w-5xl";

  const handleIntentTarget = (target: EventTarget | null) => {
    if (!onPrewarm || !(target instanceof Element)) return;
    const anchor = target.closest("a[href]");
    const href = anchor?.getAttribute("href");
    if (href && href.startsWith("/")) {
      onPrewarm(href);
    }
  };

  return (
    <div
      className="community-canvas flex min-h-svh flex-col bg-background text-foreground"
      onPointerOver={(event) => handleIntentTarget(event.target)}
      onFocus={(event) => handleIntentTarget(event.target)}
    >
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-float"
      >
        {t("shell.app.skipToContent")}
      </a>
      <header className="sticky top-0 z-30 border-b border-border/70 bg-background/85 backdrop-blur-xl">
        {activeBoard && <div aria-hidden="true" className="h-[2px] w-full bg-primary/80" />}
        <div
          className={`mx-auto flex w-full ${containerWidth} items-center justify-between gap-4 px-4 py-2.5 sm:px-6`}
        >
          <div className="flex min-w-0 items-center gap-6">
            <HeaderBrand
              branding={branding}
              activeBoard={activeBoard}
              boards={boards}
              onNavigate={onNavigate}
            />
            {showBoardTabs && activeBoard && onNavigate && (
              <nav
                aria-label={t("community.tabs.nav")}
                className="hidden items-center gap-1 sm:flex"
              >
                {portalViews.map((view) => {
                  const href = boardPath(activeBoard.slug, view);
                  const current = view === activeView;
                  return (
                    <a
                      key={view}
                      href={href}
                      aria-current={current ? "page" : undefined}
                      onClick={(event) => {
                        if (isPlainLeftClick(event)) {
                          event.preventDefault();
                          onNavigate(href);
                        }
                      }}
                      className={`relative rounded-md px-2.5 py-1.5 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
                        current
                          ? "text-foreground"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      }`}
                    >
                      {t(`community.tabs.${view}`)}
                      {current && (
                        <span
                          aria-hidden="true"
                          className="absolute inset-x-2.5 -bottom-[11px] h-[2px] rounded-full bg-primary"
                        />
                      )}
                    </a>
                  );
                })}
              </nav>
            )}
          </div>
          <nav
            aria-label={t("community.shell.navigation")}
            className="flex shrink-0 items-center gap-1"
          >
            {onOpenPalette && (
              <IconButton
                label={`${t("shell.palette.open")} (⌘K)`}
                onClick={onOpenPalette}
                className="hidden sm:inline-flex"
              >
                <Search />
              </IconButton>
            )}
            {authControls}
            <AppearanceMenu />
            <LanguageMenu />
          </nav>
        </div>
        {showBoardTabs && activeBoard && onNavigate && (
          <nav
            aria-label={t("community.tabs.nav")}
            className={`mx-auto flex w-full ${containerWidth} items-center gap-1 border-t border-border/50 px-4 sm:hidden`}
          >
            {portalViews.map((view) => {
              const href = boardPath(activeBoard.slug, view);
              const current = view === activeView;
              return (
                <a
                  key={view}
                  href={href}
                  aria-current={current ? "page" : undefined}
                  onClick={(event) => {
                    if (isPlainLeftClick(event)) {
                      event.preventDefault();
                      onNavigate(href);
                    }
                  }}
                  className={`relative inline-flex min-h-11 items-center px-2.5 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    current ? "text-foreground" : "text-muted-foreground"
                  }`}
                >
                  {t(`community.tabs.${view}`)}
                  {current && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-2.5 bottom-0 h-[2px] rounded-full bg-primary"
                    />
                  )}
                </a>
              );
            })}
          </nav>
        )}
      </header>
      <main
        id="main"
        tabIndex={-1}
        className={`mx-auto flex w-full ${containerWidth} flex-1 flex-col px-4 py-7 outline-none sm:px-6 sm:py-9`}
      >
        {children}
      </main>
      <footer className="mt-auto border-t border-border/50">
        <div
          className={`mx-auto flex w-full ${containerWidth} items-center justify-between gap-4 px-4 py-4 text-xs text-muted-foreground/75 sm:px-6`}
        >
          <span dir="auto" className="truncate">
            {branding.name}
          </span>
          <a
            href="/"
            onClick={(event) => {
              if (onNavigate && isPlainLeftClick(event)) {
                event.preventDefault();
                onNavigate("/");
              }
            }}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-sm transition-colors outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <svg
              className="h-3 w-4 shrink-0 opacity-70"
              viewBox={brandMark.viewBox}
              aria-hidden="true"
            >
              <path d={brandMark.path} fill="currentColor" />
            </svg>
            <span>{t("community.shell.poweredBy")}</span>
          </a>
        </div>
      </footer>
    </div>
  );
}
