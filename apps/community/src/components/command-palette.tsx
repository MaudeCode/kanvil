import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  Flag,
  Gauge,
  History,
  Keyboard,
  LayoutGrid,
  Mail,
  Moon,
  Plus,
  Search,
  Shield,
  Sun,
  Users,
} from "lucide-react";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import { Button } from "@kanvil/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@kanvil/ui/dialog";
import { Kbd } from "@kanvil/ui/kbd";
import { useTheme } from "@kanvil/ui/theme-provider";
import type { FeedbackItem, PortalBoard } from "../../convex/exampleContent.ts";
import {
  boardPath,
  followingPath,
  itemPath,
  managePath,
  manageSectionPath,
} from "../lib/filters.ts";
import { BrandAvatar } from "./portal-shell.tsx";
import { statusStyles } from "./status-badge.tsx";

interface PaletteEntry {
  readonly id: string;
  readonly group: "results" | "projects" | "pages" | "actions";
  readonly label: string;
  readonly meta?: string | undefined;
  readonly keywords: string;
  readonly icon: "board" | "item" | "page" | "action";
  readonly board?: PortalBoard | undefined;
  readonly item?: FeedbackItem | undefined;
  readonly iconNode?: React.ReactNode;
  readonly shortcut?: string | undefined;
  readonly onSelect: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  boards,
  activeBoard,
  boardItems,
  canManage,
  isOwner,
  isAuthenticated,
  canSubmit,
  onNavigate,
  onOpenSubmit,
  onOpenShortcuts,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  boards: readonly PortalBoard[];
  activeBoard?: PortalBoard | null | undefined;
  boardItems: readonly FeedbackItem[];
  canManage: boolean;
  isOwner: boolean;
  isAuthenticated: boolean;
  canSubmit: boolean;
  onNavigate: (path: string) => void;
  onOpenSubmit?: (() => void) | undefined;
  onOpenShortcuts: () => void;
}) {
  const { resolved, setMode } = useTheme();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const keyboardNavRef = useRef(false);

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setQuery("");
      setSelectedIndex(0);
    }
    onOpenChange(next);
  };

  useEffect(() => {
    if (open) {
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const list: PaletteEntry[] = [];
    const go = (path: string) => {
      onOpenChange(false);
      onNavigate(path);
    };

    if (activeBoard && boardItems.length > 0) {
      for (const item of boardItems.slice(0, 40)) {
        list.push({
          id: `item:${item.id}`,
          group: "results",
          label: item.title,
          meta: item.category,
          keywords: `${item.title} ${item.summary} ${item.category} ${item.kind} ${item.status} ${item.authorName} ${formatNumber(item.kind === "bug" ? item.affectedCount : item.netScore)}`,
          icon: "item",
          item,
          onSelect: () => go(itemPath(activeBoard.slug, item.slug)),
        });
      }
    }

    for (const board of boards) {
      list.push({
        id: `board:${board.slug}`,
        group: "projects",
        label: board.name,
        meta: `/${board.slug}`,
        keywords: `${board.name} ${board.slug} ${board.summary} ${(board.categories ?? []).join(" ")}`,
        icon: "board",
        board,
        onSelect: () => go(boardPath(board.slug)),
      });
    }

    if (activeBoard) {
      const feedbackLabel = t("community.tabs.feedback");
      const roadmapLabel = t("community.tabs.roadmap");
      const changelogLabel = t("community.tabs.changelog");
      list.push(
        {
          id: "view:feedback",
          group: "pages",
          label: feedbackLabel,
          meta: activeBoard.name,
          keywords: `${activeBoard.name} ${feedbackLabel} feedback posts`,
          icon: "page",
          iconNode: <LayoutGrid className="size-3.5 text-muted-foreground" aria-hidden="true" />,
          onSelect: () => go(boardPath(activeBoard.slug, "feedback")),
        },
        {
          id: "view:roadmap",
          group: "pages",
          label: roadmapLabel,
          meta: activeBoard.name,
          keywords: `${activeBoard.name} ${roadmapLabel} roadmap planned progress`,
          icon: "page",
          iconNode: <LayoutGrid className="size-3.5 text-muted-foreground" aria-hidden="true" />,
          onSelect: () => go(boardPath(activeBoard.slug, "roadmap")),
        },
        {
          id: "view:changelog",
          group: "pages",
          label: changelogLabel,
          meta: activeBoard.name,
          keywords: `${activeBoard.name} ${changelogLabel} changelog releases shipped`,
          icon: "page",
          iconNode: <History className="size-3.5 text-muted-foreground" aria-hidden="true" />,
          onSelect: () => go(boardPath(activeBoard.slug, "changelog")),
        },
      );
    }

    const directoryLabel = t("community.directory.allProjects");
    list.push({
      id: "page:directory",
      group: "pages",
      label: directoryLabel,
      keywords: `${directoryLabel} all projects directory home`,
      icon: "page",
      iconNode: <LayoutGrid className="size-3.5 text-muted-foreground" aria-hidden="true" />,
      onSelect: () => go("/"),
    });

    if (isAuthenticated) {
      const followingLabel = t("community.notifications.heading");
      list.push({
        id: "page:following",
        group: "pages",
        label: followingLabel,
        keywords: `${followingLabel} following subscriptions notifications email`,
        icon: "page",
        iconNode: <Bell className="size-3.5 text-muted-foreground" aria-hidden="true" />,
        onSelect: () => go(followingPath),
      });
    }

    if (canManage) {
      const manageHeading = t("community.manage.heading");
      const moderationLabel = t("community.moderation.heading");
      const boardsLabel = t("community.manage.boardsHeading");
      const accountsLabel = t("community.manage.accountsHeading");
      const limitsLabel = t("community.manage.limitsHeading");
      const deliveriesLabel = t("community.notifications.operatorHeading");
      const auditLabel = t("community.manage.auditHeading");
      list.push(
        {
          id: "manage:moderation",
          group: "pages",
          label: moderationLabel,
          meta: manageHeading,
          keywords: `${manageHeading} ${moderationLabel} manage admin moderation queue reports spam`,
          icon: "page",
          iconNode: <Flag className="size-3.5 text-muted-foreground" aria-hidden="true" />,
          onSelect: () => go(managePath),
        },
        {
          id: "manage:boards",
          group: "pages",
          label: boardsLabel,
          meta: manageHeading,
          keywords: `${manageHeading} ${boardsLabel} manage admin boards settings grants maintainers`,
          icon: "page",
          iconNode: <Shield className="size-3.5 text-muted-foreground" aria-hidden="true" />,
          onSelect: () => go(manageSectionPath("boards")),
        },
      );
      if (isOwner) {
        list.push(
          {
            id: "manage:accounts",
            group: "pages",
            label: accountsLabel,
            meta: manageHeading,
            keywords: `${manageHeading} ${accountsLabel} manage admin accounts owners users members suspend`,
            icon: "page",
            iconNode: <Users className="size-3.5 text-muted-foreground" aria-hidden="true" />,
            onSelect: () => go(manageSectionPath("accounts")),
          },
          {
            id: "manage:limits",
            group: "pages",
            label: limitsLabel,
            meta: manageHeading,
            keywords: `${manageHeading} ${limitsLabel} manage admin write limits rate limit`,
            icon: "page",
            iconNode: <Gauge className="size-3.5 text-muted-foreground" aria-hidden="true" />,
            onSelect: () => go(manageSectionPath("limits")),
          },
        );
      }
      list.push(
        {
          id: "manage:notifications",
          group: "pages",
          label: deliveriesLabel,
          meta: manageHeading,
          keywords: `${manageHeading} ${deliveriesLabel} manage admin notification deliveries email retries`,
          icon: "page",
          iconNode: <Mail className="size-3.5 text-muted-foreground" aria-hidden="true" />,
          onSelect: () => go(manageSectionPath("notifications")),
        },
        {
          id: "manage:audit",
          group: "pages",
          label: auditLabel,
          meta: manageHeading,
          keywords: `${manageHeading} ${auditLabel} manage admin audit trail logs history`,
          icon: "page",
          iconNode: <History className="size-3.5 text-muted-foreground" aria-hidden="true" />,
          onSelect: () => go(manageSectionPath("audit")),
        },
      );
    }

    if (canSubmit && onOpenSubmit) {
      const submitLabel = t("community.submit.newRequest");
      list.push({
        id: "action:submit",
        group: "actions",
        label: submitLabel,
        keywords: `${submitLabel} submit new request bug feature post create`,
        icon: "action",
        iconNode: <Plus className="size-3.5 text-primary" aria-hidden="true" />,
        shortcut: "C",
        onSelect: () => {
          onOpenChange(false);
          onOpenSubmit();
        },
      });
    }

    const themeLabel =
      resolved === "dark" ? t("shell.palette.lightMode") : t("shell.palette.darkMode");
    const shortcutsLabel = t("shell.action.help");
    list.push(
      {
        id: "action:theme",
        group: "actions",
        label: themeLabel,
        keywords: `${themeLabel} theme appearance light dark mode`,
        icon: "action",
        iconNode:
          resolved === "dark" ? (
            <Sun className="size-3.5 text-muted-foreground" aria-hidden="true" />
          ) : (
            <Moon className="size-3.5 text-muted-foreground" aria-hidden="true" />
          ),
        onSelect: () => {
          setMode(resolved === "dark" ? "light" : "dark");
          onOpenChange(false);
        },
      },
      {
        id: "action:shortcuts",
        group: "actions",
        label: shortcutsLabel,
        keywords: `${shortcutsLabel} keyboard shortcuts help keys`,
        icon: "action",
        iconNode: <Keyboard className="size-3.5 text-muted-foreground" aria-hidden="true" />,
        shortcut: "?",
        onSelect: () => {
          onOpenChange(false);
          onOpenShortcuts();
        },
      },
    );

    return list;
  }, [
    activeBoard,
    boardItems,
    boards,
    canManage,
    canSubmit,
    isAuthenticated,
    isOwner,
    onNavigate,
    onOpenChange,
    onOpenShortcuts,
    onOpenSubmit,
    resolved,
    setMode,
  ]);

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      // Show projects, pages, actions, plus up to 5 top posts from active board when empty
      const topItems = entries.filter((e) => e.group === "results").slice(0, 5);
      const rest = entries.filter((e) => e.group !== "results");
      return [
        ...rest.filter((e) => e.group === "projects"),
        ...topItems,
        ...rest.filter((e) => e.group !== "projects"),
      ];
    }
    return entries.filter((entry) => {
      const hay = `${entry.label} ${entry.keywords}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [entries, query]);

  const safeIndex = filtered.length === 0 ? 0 : Math.min(selectedIndex, filtered.length - 1);

  const groupLabels: Record<PaletteEntry["group"], string> = {
    projects: t("shell.page.projects"),
    results: t("shell.palette.results"),
    pages: t("shell.palette.pages"),
    actions: t("shell.palette.actions"),
  };

  const groupsOrder: readonly PaletteEntry["group"][] = query.trim()
    ? ["results", "projects", "pages", "actions"]
    : ["projects", "results", "pages", "actions"];

  const flatGrouped: {
    group: PaletteEntry["group"];
    items: { entry: PaletteEntry; idx: number }[];
  }[] = [];
  let runningIdx = 0;
  for (const group of groupsOrder) {
    const groupItems = filtered.filter((entry) => entry.group === group);
    if (groupItems.length === 0) continue;
    flatGrouped.push({
      group,
      items: groupItems.map((entry) => ({ entry, idx: runningIdx++ })),
    });
  }
  const flatOrdered = flatGrouped.flatMap((g) => g.items.map((i) => i.entry));

  useEffect(() => {
    if (!open || !keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    const activeEl = listRef.current?.querySelector(`[data-palette-index="${safeIndex}"]`);
    if (activeEl instanceof HTMLElement && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [open, safeIndex]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="top-[18%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{t("shell.primitive.commandTitle")}</DialogTitle>
          <DialogDescription>{t("shell.primitive.commandDescription")}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2.5 border-b border-border/70 px-3.5 py-2.5">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                keyboardNavRef.current = true;
                setSelectedIndex((i) =>
                  flatOrdered.length > 0 ? (i + 1) % flatOrdered.length : 0,
                );
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                keyboardNavRef.current = true;
                setSelectedIndex((i) =>
                  flatOrdered.length > 0 ? (i - 1 + flatOrdered.length) % flatOrdered.length : 0,
                );
              } else if (event.key === "Enter") {
                const chosen = flatOrdered[safeIndex];
                if (chosen) {
                  event.preventDefault();
                  chosen.onSelect();
                }
              }
            }}
            placeholder={t("shell.palette.open")}
            aria-label={t("shell.palette.title")}
            className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          <Kbd>Esc</Kbd>
        </div>

        <div ref={listRef} className="max-h-[min(60vh,420px)] overflow-y-auto p-1.5">
          {flatGrouped.length === 0 ? (
            <p className="m-0 py-8 text-center text-xs text-muted-foreground">
              {t("shell.palette.noResults")}
            </p>
          ) : (
            flatGrouped.map(({ group, items }) => (
              <div key={group} className="mb-1.5 last:mb-0">
                <div className="px-2.5 py-1.5 text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
                  {groupLabels[group]}
                </div>
                <ul className="m-0 list-none p-0">
                  {items.map(({ entry, idx }) => {
                    const active = idx === safeIndex;
                    return (
                      <li key={entry.id} data-palette-index={idx}>
                        <Button
                          type="button"
                          variant="ghost"
                          onMouseEnter={() => setSelectedIndex(idx)}
                          onFocus={() => setSelectedIndex(idx)}
                          onClick={entry.onSelect}
                          className={`h-auto w-full justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] font-normal ${
                            active
                              ? "bg-muted text-foreground hover:bg-muted"
                              : "text-foreground/85 hover:bg-muted/60"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            {entry.board ? (
                              <BrandAvatar
                                name={entry.board.name}
                                brandMarkUrl={entry.board.brandMarkUrl}
                                accentColor={entry.board.accentColor}
                                size="sm"
                              />
                            ) : entry.item ? (
                              <span
                                aria-hidden="true"
                                className={`size-2 shrink-0 rounded-full ${statusStyles[entry.item.status].dot}`}
                              />
                            ) : (
                              entry.iconNode
                            )}
                            <span dir="auto" className="truncate font-medium">
                              {entry.label}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                            {entry.meta && (
                              <span className="font-mono text-[11px]">{entry.meta}</span>
                            )}
                            {entry.shortcut && <Kbd>{entry.shortcut}</Kbd>}
                          </span>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const rows: readonly { keys: readonly string[]; label: string }[] = [
    { keys: ["⌘", "K"], label: t("shell.action.palette") },
    { keys: ["C"], label: t("community.submit.newRequest") },
    { keys: ["/"], label: t("community.feedback.filters") },
    { keys: ["J", "K"], label: t("shell.action.highlight") },
    { keys: ["Space"], label: t("shell.action.preview") },
    { keys: ["↵"], label: t("shell.action.open") },
    { keys: ["?"], label: t("shell.action.help") },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("shell.action.help")}</DialogTitle>
        </DialogHeader>
        <ul className="m-0 list-none divide-y divide-border/60 p-0">
          {rows.map((row) => (
            <li key={row.label} className="flex items-center justify-between gap-4 py-2.5 text-xs">
              <span className="text-foreground/90">{row.label}</span>
              <span className="flex shrink-0 items-center gap-1">
                {row.keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
