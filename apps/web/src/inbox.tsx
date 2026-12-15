import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bell,
  BellDot,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ListX,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  commentAnchorOf,
  formatEvent,
  groupInboxEntries,
  notificationCategories,
  notificationCategoryLabels,
  type InboxTicketGroup,
  type NotificationEntry,
  type NotificationScope,
} from "@kanvil/contracts";
import { t } from "@kanvil/contracts/i18n";
import { notificationCategoryIcons } from "./lib/notification-categories.ts";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { api, useAllProjects, useWorkspace } from "./data.tsx";
import {
  Button,
  EmptyState,
  ErrorNotice,
  IconButton,
  Loading,
  PageHeader,
  RelativeTime,
  Select,
  SelectItem,
  reportError,
} from "./ui.tsx";
import { usePreviewCollection, useTicketPreview } from "./components/ticket-preview.tsx";
import { useShortcut } from "./hooks/use-shortcut.ts";
import { actions } from "./lib/actions.ts";
import { inboxSearchSchema, type InboxSearch } from "./search.ts";
import { cn } from "@/lib/utils";

const interactive = "a, button, input, [role=tab], [role=menu]";
const openButton = (id: string | null | undefined) =>
  id ? document.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id)}"] [data-open]`) : null;
// Focuses an entry's open button, or the selected tab when the entry is gone.
const focusRow = (id: string | null | undefined) =>
  (
    openButton(id) ??
    document.querySelector<HTMLElement>('.inbox-tabs [role="tab"][aria-selected="true"]')
  )?.focus();

const ticketOf = (entry: NotificationEntry) =>
  entry.event.type === "ticket.deleted" ? null : entry.event.ticketId;

function entryDescription(entry: NotificationEntry) {
  return entry.event.type === "ticket.updated" &&
    (entry.category === "assignment" || entry.category === "status")
    ? notificationCategoryLabels[entry.category]
    : formatEvent(entry.event);
}

function compareEntriesDesc(a: NotificationEntry, b: NotificationEntry) {
  const timeA = Date.parse(a.createdAt ?? a.event.createdAt),
    timeB = Date.parse(b.createdAt ?? b.event.createdAt);
  if (timeA !== timeB) return timeB - timeA;
  const eventA = BigInt(a.event.id),
    eventB = BigInt(b.event.id);
  if (eventA !== eventB) return eventA > eventB ? -1 : 1;
  return b.id.localeCompare(a.id);
}

type NavigableRow =
  | { kind: "single"; rowId: string; entry: NotificationEntry; group: InboxTicketGroup }
  | { kind: "group"; rowId: string; group: InboxTicketGroup }
  | { kind: "child"; rowId: string; entry: NotificationEntry; group: InboxTicketGroup };

async function runInBatches(ids: string[], apply: (batch: string[]) => Promise<unknown>) {
  for (let offset = 0; offset < ids.length; offset += 100)
    await apply(ids.slice(offset, offset + 100));
}

export function Inbox({
  search,
  onSearch,
}: {
  search: InboxSearch;
  onSearch: (next: InboxSearch) => void;
}) {
  const cache = useQueryClient(),
    workspace = useWorkspace(),
    allProjects = useAllProjects(),
    [pending, setPending] = useState(false),
    [filtersOpen, setFiltersOpen] = useState(false);

  const workspaceId = workspace.active?.id;
  const workspaceProjects = (allProjects.data ?? []).filter(
    (project) => project.workspaceId === workspaceId,
  );
  const projectById = new Map((allProjects.data ?? []).map((project) => [project.id, project]));

  // Entries read while Unread is open stay until the tab or filter changes, so highlight and
  // preview order hold still.
  const scopeKey = `${workspaceId ?? ""}:${search.view}:${search.projectId ?? ""}:${search.category ?? ""}`;
  const [lastScopeKey, setLastScopeKey] = useState(scopeKey);
  const [kept, setKept] = useState<ReadonlyMap<string, NotificationEntry>>(new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  if (scopeKey !== lastScopeKey) {
    setLastScopeKey(scopeKey);
    if (kept.size) setKept(new Map());
    if (expanded.size) setExpanded(new Set());
  }

  const queryInput = {
    ...(workspaceId ? { workspaceId } : {}),
    ...(search.projectId ? { projectId: search.projectId } : {}),
    ...(search.category ? { category: search.category } : {}),
    ...(search.view === "unread" ? { unread: true } : {}),
    ...(search.view === "mentions" ? { mention: true } : {}),
  };
  const pages = useInfiniteQuery({
    ...api.notificationPages(queryInput),
    enabled: !workspace.pending && !!workspaceId,
  });
  const firstPage = pages.data?.pages[0];
  const counts = firstPage?.counts;
  const cutoff = firstPage?.cutoff;

  const loadedEntries: NotificationEntry[] = [];
  const seenIds = new Set<string>();
  for (const page of pages.data?.pages ?? []) {
    for (const item of page.items) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      loadedEntries.push(item);
    }
  }
  const entries =
    search.view === "unread" && kept.size
      ? [
          ...loadedEntries,
          ...[...kept.values()].filter((entry) => !seenIds.has(entry.id)),
        ].toSorted(compareEntriesDesc)
      : loadedEntries;

  const groups = groupInboxEntries(entries);
  const navigable: NavigableRow[] = [];
  for (const group of groups) {
    if (group.entries.length === 1) {
      const only = group.entries[0]!;
      navigable.push({ kind: "single", rowId: only.id, entry: only, group });
    } else {
      navigable.push({ kind: "group", rowId: group.key, group });
      if (expanded.has(group.key)) {
        for (const entry of group.entries)
          navigable.push({ kind: "child", rowId: entry.id, entry, group });
      }
    }
  }

  const order = [...new Set(groups.flatMap((group) => group.ticketId ?? []))];
  const [active, setActive] = useState<string | null>(null);
  const highlighted = navigable.find((row) => row.rowId === active);

  const bulkScope: NotificationScope = {
    ...(workspaceId ? { workspaceId } : {}),
    ...(search.projectId ? { projectId: search.projectId } : {}),
    ...(search.category ? { category: search.category } : {}),
    ...(search.view === "mentions" ? { mention: true } : {}),
  };
  const keptReadCount = [...kept.values()].filter((entry) => entry.readAt).length;
  const keptUnreadCount = [...kept.values()].filter((entry) => !entry.readAt).length;
  const bulkUnread = Math.max(
    search.view === "mentions" ? (counts?.unreadMentions ?? 0) : (counts?.unread ?? 0),
    keptUnreadCount,
  );
  const bulkRead = Math.max(
    search.view === "mentions"
      ? counts
        ? counts.mentions - counts.unreadMentions
        : 0
      : (counts?.read ?? 0),
    keptReadCount,
  );
  const activeFilters = [search.projectId, search.category].filter(Boolean).length;

  async function write<T>(
    change: () => Promise<T>,
    options: { preserveCommentsForTicket?: string } = {},
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    setPending(true);
    try {
      const value = await change();
      await cache.invalidateQueries({ queryKey: api.notificationsKey() });
      await cache.invalidateQueries({
        predicate: (query) => {
          const [namespace, , name, input] = query.queryKey;
          if (namespace !== "kanvil") return false;
          if (
            name === "list_comments" &&
            options.preserveCommentsForTicket &&
            typeof input === "object" &&
            input !== null &&
            "ticketId" in input &&
            input.ticketId === options.preserveCommentsForTicket
          )
            return false;
          return (
            name === "list_tickets" ||
            name === "list_my_work" ||
            name === "list_epic_tickets" ||
            name === "get_ticket" ||
            name === "list_comments"
          );
        },
        refetchType: "none",
      });
      return { ok: true, value };
    } catch (cause) {
      reportError(cause);
      return { ok: false };
    } finally {
      setPending(false);
    }
  }

  function markEntries(
    targetEntries: NotificationEntry[],
    isRead: boolean,
    keep = true,
    preserveCommentsForTicket?: string,
  ) {
    if (!targetEntries.length) return Promise.resolve(true);
    const ids = targetEntries.map((entry) => entry.id);
    if (search.view === "unread") {
      setKept((current) => {
        const next = new Map(current);
        const stamp = isRead ? new Date().toISOString() : null;
        for (const entry of targetEntries) {
          if (isRead && keep) next.set(entry.id, { ...entry, readAt: entry.readAt ?? stamp });
          else if (!isRead && next.has(entry.id)) next.set(entry.id, { ...entry, readAt: null });
          else if (isRead && !keep) next.delete(entry.id);
        }
        return next;
      });
    }
    return write(
      () => runInBatches(ids, (batch) => api.markNotifications({ ids: batch, read: isRead })),
      preserveCommentsForTicket ? { preserveCommentsForTicket } : {},
    ).then((result) => result.ok);
  }

  function nextFocusAfterDismiss(row: NavigableRow): string | null {
    if (row.kind === "child" && row.group.entries.length === 2) {
      const survivor = row.group.entries.find((entry) => entry.id !== row.entry.id);
      if (survivor) return survivor.id;
    }
    const index = navigable.indexOf(row);
    const removeIds = new Set(
      row.kind === "group" ? [row.rowId, ...row.group.allIds] : [row.rowId],
    );
    const after = navigable.slice(index + 1).find((candidate) => !removeIds.has(candidate.rowId));
    if (after) return after.rowId;
    const before = navigable
      .slice(0, index)
      .findLast((candidate) => !removeIds.has(candidate.rowId));
    return before?.rowId ?? null;
  }

  function dismissRow(row: NavigableRow) {
    const ids = row.kind === "group" ? row.group.allIds : [row.entry.id];
    const next = nextFocusAfterDismiss(row);
    void write(() => runInBatches(ids, (batch) => api.dismissNotifications({ ids: batch }))).then(
      (result) => {
        if (!result.ok) return;
        setKept((current) => {
          if (!current.size) return current;
          const updated = new Map(current);
          for (const id of ids) updated.delete(id);
          return updated;
        });
        setActive(next);
        // The dismissed row is gone, so focus settles on its neighbor, or the tabs when none is left.
        requestAnimationFrame(() => focusRow(next));
      },
    );
  }

  function toggleGroup(groupKey: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }

  // Entries open in the app's preview sheet, resolving unread discussion context before marking
  // Inbox entries read so non-comment entries still jump to the latest unread comment.
  const preview = useTicketPreview();
  function openTicketPreview(
    projectId: string,
    ticketId: string,
    hash: string | undefined,
    unreadEntries: NotificationEntry[],
  ) {
    const anchoredId = hash?.startsWith("comment-") ? hash.slice("comment-".length) : undefined;
    if (unreadEntries.length) {
      const resolve = anchoredId
        ? cache.fetchQuery({
            ...api.query("list_comments", { projectId, ticketId, aroundCommentId: anchoredId }),
            staleTime: 0,
          })
        : cache
            .fetchQuery({
              ...api.query("list_comments", { projectId, ticketId, aroundUnread: true }),
              staleTime: 0,
            })
            .then((data) => {
              cache.setQueryData(
                api.query("list_comments", { projectId, ticketId, offset: data.offset }).queryKey,
                data,
                { updatedAt: Date.now() },
              );
              return data;
            });
      void resolve
        .catch(() => undefined)
        .finally(() => {
          void markEntries(unreadEntries, true, true, ticketId);
        });
    }
    preview?.open({ ticketId, projectId, hash });
  }

  function openGroup(group: InboxTicketGroup, focusId?: string) {
    const rowId = focusId ?? (group.entries.length === 1 ? group.latest.id : group.key);
    setActive(rowId);
    if (!group.ticketId) return null;
    const unreadEntries = group.entries.filter((entry) => !entry.readAt);
    openTicketPreview(
      group.projectId,
      group.ticketId,
      commentAnchorOf(group.primary.event),
      unreadEntries,
    );
    return rowId;
  }

  function openEntry(entry: NotificationEntry, group: InboxTicketGroup) {
    setActive(entry.id);
    const ticketId = group.deleted ? null : ticketOf(entry);
    if (!ticketId) return;
    openTicketPreview(
      entry.event.projectId,
      ticketId,
      commentAnchorOf(entry.event),
      entry.readAt ? [] : [entry],
    );
  }

  function showByTicketId(ticketId: string) {
    const group = groups.find((candidate) => candidate.ticketId === ticketId);
    if (!group) return null;
    return openGroup(group);
  }

  usePreviewCollection(
    order,
    (id) => {
      const rowId = showByTicketId(id);
      if (rowId) setActive(rowId);
    },
    () => openButton(active),
  );

  useEffect(() => {
    if (active)
      document
        .querySelector(`[data-entry="${CSS.escape(active)}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const move = (delta: number) => {
    if (!navigable.length) return;
    const index = highlighted ? navigable.indexOf(highlighted) : -1,
      next =
        index < 0
          ? delta > 0
            ? 0
            : navigable.length - 1
          : Math.min(navigable.length - 1, Math.max(0, index + delta));
    setActive(navigable[next]?.rowId ?? null);
  };
  const rowKeys = { enabled: !search.peek };
  // A focused control keeps Enter, Space, and the arrows for itself.
  const navKeys = {
    ...rowKeys,
    guard: (event: KeyboardEvent) =>
      !(event.target instanceof Element && event.target.closest(interactive)),
  };
  useShortcut("j", () => move(1), rowKeys);
  useShortcut("ArrowDown", () => move(1), navKeys);
  useShortcut("k", () => move(-1), rowKeys);
  useShortcut("ArrowUp", () => move(-1), navKeys);
  useShortcut(
    "ArrowRight",
    () => {
      if (highlighted?.kind === "group" && !expanded.has(highlighted.group.key))
        toggleGroup(highlighted.group.key);
    },
    navKeys,
  );
  useShortcut(
    "ArrowLeft",
    () => {
      if (highlighted?.kind === "group" && expanded.has(highlighted.group.key))
        toggleGroup(highlighted.group.key);
      else if (highlighted?.kind === "child") setActive(highlighted.group.key);
    },
    navKeys,
  );
  const openHighlighted = () => {
    if (!highlighted) return;
    if (highlighted.kind === "group") openGroup(highlighted.group);
    else openEntry(highlighted.entry, highlighted.group);
  };
  useShortcut("Enter", openHighlighted, navKeys);
  useShortcut(" ", openHighlighted, navKeys);
  useShortcut(
    "u",
    () => {
      if (!highlighted) return;
      if (highlighted.kind === "group") {
        const unreadInGroup = highlighted.group.entries.filter((entry) => !entry.readAt);
        void markEntries(
          unreadInGroup.length ? unreadInGroup : highlighted.group.entries,
          unreadInGroup.length > 0,
        );
      } else {
        void markEntries([highlighted.entry], !highlighted.entry.readAt);
      }
    },
    rowKeys,
  );
  const dismissHighlighted = () => {
    if (highlighted) dismissRow(highlighted);
  };
  useShortcut("Backspace", dismissHighlighted, rowKeys);
  useShortcut("Delete", dismissHighlighted, rowKeys);

  const updateSearch = (patch: Partial<InboxSearch>) =>
    onSearch(inboxSearchSchema.parse({ ...search, ...patch }));

  const selectedProject = search.projectId ? projectById.get(search.projectId) : undefined;

  return (
    <>
      <PageHeader title={t("shell.page.inbox")}>
        <div className="flex items-center gap-1">
          <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
            <PopoverTrigger
              render={
                <IconButton
                  label={
                    activeFilters
                      ? t("ticket.filter.filtersActive", { active: activeFilters })
                      : t("ticket.filter.filters")
                  }
                  className={cn("relative", activeFilters > 0 && "text-primary")}
                />
              }
            >
              <SlidersHorizontal />
              {activeFilters > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none text-primary-foreground tabular-nums"
                >
                  {activeFilters}
                </span>
              )}
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[min(20rem,calc(100vw-2rem))] gap-3 p-4">
              <PopoverTitle>{t("ticket.filter.filters")}</PopoverTitle>
              <div className="grid grid-cols-1 gap-3">
                <Select
                  label={t("shell.inbox.project")}
                  value={search.projectId ?? ""}
                  onValueChange={(value) => updateSearch({ projectId: value || undefined })}
                >
                  <SelectItem value="">{t("shell.inbox.allProjects")}</SelectItem>
                  {workspaceProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.name}
                    </SelectItem>
                  ))}
                </Select>
                <Select
                  label={t("shell.inbox.category")}
                  value={search.category ?? ""}
                  onValueChange={(value) =>
                    updateSearch({
                      category: value
                        ? notificationCategories.find((item) => item === value)
                        : undefined,
                    })
                  }
                >
                  <SelectItem value="">{t("shell.inbox.allCategories")}</SelectItem>
                  {notificationCategories.map((category) => (
                    <SelectItem key={category} value={category}>
                      {notificationCategoryLabels[category]}
                    </SelectItem>
                  ))}
                </Select>
              </div>
              <Button
                variant="ghost"
                onClick={() => {
                  updateSearch({ projectId: undefined, category: undefined });
                  setFiltersOpen(false);
                }}
              >
                {t("ticket.filter.reset")}
              </Button>
            </PopoverContent>
          </Popover>
          <IconButton
            label={t("shell.inbox.markAllRead")}
            disabled={pending || !cutoff || !bulkUnread}
            onClick={() => {
              if (!cutoff) return;
              void write(() =>
                api.markNotifications({ scope: bulkScope, cutoff, read: true }),
              ).then((result) => {
                if (!result.ok) return;
                setKept(new Map());
                if (result.value.count > 0 && search.view === "all")
                  toast.success(t("shell.inbox.markedRead", { count: result.value.count }));
              });
            }}
          >
            <CheckCheck />
          </IconButton>
          <IconButton
            label={t("shell.inbox.clearRead")}
            disabled={pending || !cutoff || !bulkRead}
            onClick={() => {
              if (!cutoff) return;
              void write(() =>
                api.dismissNotifications({
                  scope: { ...bulkScope, unread: false },
                  cutoff,
                }),
              ).then((result) => {
                if (!result.ok) return;
                setKept((current) => {
                  const remaining = new Map<string, NotificationEntry>();
                  for (const [id, entry] of current) if (!entry.readAt) remaining.set(id, entry);
                  return remaining;
                });
                // Unread hides read entries, so say what went.
                toast.success(t("shell.inbox.cleared", { count: result.value.count }));
              });
            }}
          >
            <ListX />
          </IconButton>
        </div>
      </PageHeader>
      <Tabs
        value={search.view}
        onValueChange={(value) => {
          updateSearch({ view: inboxSearchSchema.shape.view.parse(value) });
        }}
        className="inbox-tabs mb-4"
      >
        <TabsList variant="line">
          <TabsTrigger value="unread">
            {t("shell.inbox.unread")}
            {(counts?.unread ?? 0) > 0 && (
              <Badge variant="secondary" className="ml-1 tabular-nums">
                {counts?.unread}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="mentions">
            {t("shell.inbox.mentions")}
            {(counts?.unreadMentions ?? 0) > 0 && (
              <Badge variant="secondary" className="ml-1 tabular-nums">
                {counts?.unreadMentions}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="all">{t("shell.inbox.all")}</TabsTrigger>
        </TabsList>
      </Tabs>
      {activeFilters > 0 && (
        <div
          className="active-filters mb-4 flex flex-wrap items-center gap-2 animate-in fade-in-0 slide-in-from-top-1 duration-150 [&_[data-slot=button]]:h-7 [&_[data-slot=button]]:text-xs"
          aria-label={t("ticket.filter.active")}
        >
          {search.projectId && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => updateSearch({ projectId: undefined })}
            >
              {t("shell.inbox.project")}: {selectedProject?.name ?? search.projectId}
              <X className="size-3" />
            </Button>
          )}
          {search.category && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => updateSearch({ category: undefined })}
            >
              {t("shell.inbox.category")}: {notificationCategoryLabels[search.category]}
              <X className="size-3" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => updateSearch({ projectId: undefined, category: undefined })}
          >
            {t("ticket.filter.clear")}
          </Button>
        </div>
      )}
      <ErrorNotice error={pages.error} />
      {pages.isPending ? (
        <Loading />
      ) : (
        <ItemGroup className="gap-0 border-t">
          {groups.map((group) => {
            const projectName = projectById.get(group.projectId)?.name;
            if (group.entries.length === 1) {
              const entry = group.entries[0]!;
              return (
                <InboxEntry
                  key={entry.id}
                  rowId={entry.id}
                  entry={entry}
                  active={entry.id === active}
                  unread={!entry.readAt}
                  linked={!!group.ticketId}
                  timestamp={entry.createdAt ?? entry.event.createdAt}
                  projectName={projectName}
                  onOpen={() => openEntry(entry, group)}
                  onMark={() => void markEntries([entry], !entry.readAt)}
                  onDismiss={() => dismissRow({ kind: "single", rowId: entry.id, entry, group })}
                />
              );
            }
            const isExpanded = expanded.has(group.key);
            const panelId = `inbox-group-${group.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
            return (
              <InboxGroupSection
                key={group.key}
                group={group}
                panelId={panelId}
                expanded={isExpanded}
                activeId={active}
                projectName={projectName}
                onToggle={() => toggleGroup(group.key)}
                onOpenGroup={() => openGroup(group)}
                onMarkGroup={() => {
                  const unreadInGroup = group.entries.filter((entry) => !entry.readAt);
                  void markEntries(
                    unreadInGroup.length ? unreadInGroup : group.entries,
                    unreadInGroup.length > 0,
                  );
                }}
                onDismissGroup={() => dismissRow({ kind: "group", rowId: group.key, group })}
                onOpenEntry={(entry) => openEntry(entry, group)}
                onMarkEntry={(entry) => void markEntries([entry], !entry.readAt)}
                onDismissEntry={(entry) =>
                  dismissRow({ kind: "child", rowId: entry.id, entry, group })
                }
              />
            );
          })}
        </ItemGroup>
      )}
      {!pages.isPending && !groups.length && (
        <EmptyState
          title={
            {
              unread: t("shell.inbox.noUnread"),
              mentions: t("shell.inbox.noMentions"),
              all: t("shell.inbox.noNotifications"),
            }[search.view]
          }
          icon={Bell}
        />
      )}
      {!pages.isPending &&
        (pages.hasNextPage || (counts && loadedEntries.length < counts.matching)) && (
          <div className="mt-4 flex items-center justify-between gap-3 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {t("shell.inbox.showing", {
                shown: loadedEntries.length,
                total: counts?.matching ?? loadedEntries.length,
              })}
            </span>
            {pages.hasNextPage && (
              <Button
                variant="outline"
                size="sm"
                disabled={pages.isFetchingNextPage}
                onClick={() => {
                  void pages.fetchNextPage();
                }}
              >
                {t("shell.inbox.loadMore")}
              </Button>
            )}
          </div>
        )}
    </>
  );
}

function InboxEntry({
  rowId,
  entry,
  active,
  unread,
  linked,
  timestamp,
  projectName,
  compact = false,
  groupChildOf,
  leadingAction,
  onOpen,
  onMark,
  onDismiss,
}: {
  rowId: string;
  entry: NotificationEntry;
  active: boolean;
  unread: boolean;
  linked: boolean;
  timestamp: string;
  projectName: string | undefined;
  compact?: boolean;
  groupChildOf?: string;
  leadingAction?: ReactNode;
  onOpen: () => void;
  onMark: () => void;
  onDismiss: () => void;
}) {
  const { event } = entry,
    title = typeof event.data.title === "string" ? event.data.title : formatEvent(event),
    key = typeof event.data.key === "string" ? event.data.key : null,
    CategoryIcon = notificationCategoryIcons[entry.category];
  const body = (
    <>
      <ItemMedia variant="icon" title={notificationCategoryLabels[entry.category]}>
        <CategoryIcon role="img" aria-label={notificationCategoryLabels[entry.category]} />
      </ItemMedia>
      {compact ? (
        <ItemContent className="min-w-0 gap-0">
          <ItemDescription className="m-0 text-xs text-foreground">
            {entryDescription(entry)}
          </ItemDescription>
        </ItemContent>
      ) : (
        <ItemContent className="min-w-0 gap-0.5">
          <ItemTitle className="line-clamp-none max-w-full text-[13px] leading-5 wrap-anywhere">
            {title}
          </ItemTitle>
          <ItemDescription className="m-0 text-xs">
            {projectName}
            {key && ` · ${key}`} · {entryDescription(entry)}
          </ItemDescription>
        </ItemContent>
      )}
    </>
  );
  return (
    <Item
      data-entry={rowId}
      data-group-child={groupChildOf}
      data-unread={unread}
      data-active={active || undefined}
      // Whole rows open; their buttons keep their own clicks.
      onClick={(click: MouseEvent) => {
        if (linked && !(click.target instanceof Element && click.target.closest(interactive)))
          onOpen();
      }}
      className={cn(
        "flex-nowrap rounded-none border-x-0 border-t-0 data-[active=true]:shadow-[inset_2px_0_0_var(--primary)] data-[unread=true]:bg-primary/5 data-[unread=true]:shadow-[inset_2px_0_0_var(--primary)] data-[active=true]:data-[unread=true]:bg-primary/10",
        compact
          ? "border-b-border/60 py-2 pr-3 pl-9 last:border-b-0 data-[active=true]:bg-muted/70"
          : "border-b-border px-3 py-3 data-[active=true]:bg-muted/60",
        linked && "cursor-pointer",
      )}
    >
      {linked ? (
        <button
          type="button"
          data-open
          onClick={onOpen}
          className={cn(
            "flex min-w-0 flex-1 items-center rounded-sm text-left text-foreground outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring",
            compact ? "gap-2" : "gap-2.5",
          )}
        >
          {body}
        </button>
      ) : (
        <div className={cn("flex min-w-0 flex-1 items-center", compact ? "gap-2" : "gap-2.5")}>
          {body}
        </div>
      )}
      <ItemActions className={cn("gap-1", compact ? "self-center" : "self-start")}>
        {leadingAction}
        <IconButton
          label={unread ? t("shell.inbox.markRead") : t("shell.inbox.markUnread")}
          {...(!compact ? { shortcut: actions.inboxRead.keys } : {})}
          size="icon-sm"
          onClick={onMark}
        >
          {unread ? <Check /> : <BellDot />}
        </IconButton>
        <IconButton
          label={t("shell.inbox.dismiss")}
          {...(!compact ? { shortcut: actions.inboxDismiss.keys } : {})}
          size="icon-sm"
          onClick={onDismiss}
        >
          <X />
        </IconButton>
        <RelativeTime
          value={timestamp}
          className="ml-1 self-center text-xs whitespace-nowrap text-muted-foreground"
        />
      </ItemActions>
    </Item>
  );
}

function InboxGroupSection({
  group,
  panelId,
  expanded,
  activeId,
  projectName,
  onToggle,
  onOpenGroup,
  onMarkGroup,
  onDismissGroup,
  onOpenEntry,
  onMarkEntry,
  onDismissEntry,
}: {
  group: InboxTicketGroup;
  panelId: string;
  expanded: boolean;
  activeId: string | null;
  projectName: string | undefined;
  onToggle: () => void;
  onOpenGroup: () => void;
  onMarkGroup: () => void;
  onDismissGroup: () => void;
  onOpenEntry: (entry: NotificationEntry) => void;
  onMarkEntry: (entry: NotificationEntry) => void;
  onDismissEntry: (entry: NotificationEntry) => void;
}) {
  const lead = group.primary,
    title =
      typeof lead.event.data.title === "string" ? lead.event.data.title : formatEvent(lead.event);

  return (
    <div data-ticket-group={group.key}>
      <InboxEntry
        rowId={group.key}
        entry={lead}
        active={activeId === group.key}
        unread={group.unreadCount > 0}
        linked={!!group.ticketId}
        timestamp={group.latest.createdAt ?? group.latest.event.createdAt}
        projectName={projectName}
        leadingAction={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            aria-controls={panelId}
            aria-label={
              expanded
                ? t("shell.inbox.hideEvents", { count: group.entries.length })
                : t("shell.inbox.showEvents", { count: group.entries.length })
            }
            onClick={onToggle}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground tabular-nums"
          >
            {expanded ? (
              <ChevronDown className="size-3.5" />
            ) : (
              <ChevronRight className="size-3.5" />
            )}
            <span>{group.entries.length}</span>
          </Button>
        }
        onOpen={onOpenGroup}
        onMark={onMarkGroup}
        onDismiss={onDismissGroup}
      />
      {expanded && (
        <div
          id={panelId}
          role="group"
          aria-label={title}
          className="border-b border-border bg-muted/20"
        >
          {group.entries.map((entry) => (
            <InboxEntry
              key={entry.id}
              rowId={entry.id}
              entry={entry}
              active={activeId === entry.id}
              unread={!entry.readAt}
              linked={!group.deleted && !!ticketOf(entry)}
              timestamp={entry.createdAt ?? entry.event.createdAt}
              projectName={projectName}
              compact
              groupChildOf={group.key}
              onOpen={() => onOpenEntry(entry)}
              onMark={() => onMarkEntry(entry)}
              onDismiss={() => onDismissEntry(entry)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
