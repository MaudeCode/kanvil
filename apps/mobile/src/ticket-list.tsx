import { createSearchDelay, previousSearch } from "@kanvil/client";
import { labelOptions } from "./ticket-values.tsx";
import { useFocusEffect, useIsFocused, usePreventRemove } from "@react-navigation/native";
import { calendarDay, scheduleWindow } from "@kanvil/contracts/schedule";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Alert, Platform, View, useWindowDimensions } from "react-native";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { z } from "zod";
import type {
  NativeStackHeaderItem,
  NativeStackHeaderItemMenu,
} from "@react-navigation/native-stack";
import {
  ticketFilter,
  filterFieldNames,
  filterFieldLabels,
  filterList,
  filterKey,
  sortLabels,
  defaultOrder,
  dueFilterLabels,
  operations,
  ticketPredicates,
  type Input,
  type TicketListRow,
  type FilterField,
} from "@kanvil/contracts";
import { ticketLayouts } from "@kanvil/contracts/navigation";
import { firstWeekday, t } from "@kanvil/contracts/i18n";
import {
  useClaimExpiryRefresh,
  useConnection,
  useAllProjects,
  useOperation,
  useProjectAccess,
  useFetchRemaining,
} from "./data.tsx";
import {
  nativeHeaderOptions,
  Body,
  Button,
  Choice,
  ErrorNotice,
  EmptyState,
  Field,
  Heading,
  TitleRow,
  List,
  Loading,
  Screen,
  ScreenTitle,
  Scroll,
  Sheet,
  TicketRow,
  StatusHeading,
  usePalette,
  RemovableSummary,
  ContextBar,
  Section,
  Row,
  PropertyValue,
  TicketGlyph,
} from "./ui.tsx";
import {
  createHeaderAction,
  useProjectSwitchItems,
  filterHeaderItem,
  createHeaderMenu,
  moreHeaderMenu,
  ticketHeaderItems,
  sidebarHeaderItem,
} from "./navigation-actions.tsx";
import {
  TicketActions,
  BulkProperties,
  RelocationSheet,
  ticketMenuItems,
  useTicketActions,
} from "./ticket-actions.tsx";
import { TicketSchedule } from "./ticket-schedule.tsx";
import { TicketContent } from "./ticket-detail.tsx";
import { SplitView } from "./split-view.tsx";
import { reconcileTicketLayoutChange, splitEligibleLayout } from "./pane-layout.ts";
import {
  shouldRetryTicketQuery,
  useSectionDisclosure,
  useProjectNavigation,
  WideNavigation,
  type ScreenProps,
} from "./navigation.ts";
import { fixedFilterChoices } from "./ticket-filters.ts";
import { ticketSections, sectionEntries, sectionHeaderIndices } from "./ticket-sections.ts";

function useTicketPages(
  input: Input<"list_tickets">,
  enabled: boolean,
  delay: ReturnType<typeof createSearchDelay>,
) {
  const { api } = useConnection();
  const request = api.ticketRows("list_tickets", input, delay);
  const result = useInfiniteQuery({
    queryKey: [...request.queryKey, "collection"],
    placeholderData: previousSearch(request.queryKey[3]),
    initialPageParam: request.initialPageParam,
    queryFn: ({ pageParam, signal }) => request.page(pageParam, signal),
    getNextPageParam: request.getNextPageParam,
    enabled,
  });
  useFetchRemaining(result, enabled && !result.isPlaceholderData);
  return result;
}

export function Tickets({ route, navigation }: ScreenProps<"Tickets">) {
  const { api } = useConnection(),
    projects = useAllProjects(),
    color = usePalette();
  const { width } = useWindowDimensions();
  const project = projects.data?.find(
      (item) =>
        item.id === route.params.projectId || item.key === route.params.projectId.toUpperCase(),
    ),
    projectId = project?.id ?? route.params.projectId,
    access = useProjectAccess(projectId);
  const { contexts, openTicket } = useProjectNavigation();
  const wideNavigation = useContext(WideNavigation);
  const projectSwitchItems = useProjectSwitchItems();
  const isFocused = useIsFocused();
  const [initial] = useState(() => contexts.get(projectId));
  const hasRouteSelection = route.params.selectedTicketId !== undefined;
  const [anchor, setAnchor] = useState(() => initial?.anchor ?? calendarDay(new Date()));
  const [sidebarHidden, setSidebarHidden] = useState(initial?.sidebarHidden ?? false);
  const [splitState, setSplitState] = useState({
    collapsed: !wideNavigation,
    secondaryVisible: hasRouteSelection
      ? true
      : (initial?.secondaryVisible ?? !!initial?.selectedTicketId),
  });
  const views = useQuery(api.query("list_views", { projectId })),
    workflow = useQuery(api.query("list_workflow_states", { projectId }));
  const [filters, setFilters] = useState(() => ticketFilter.parse(initial?.filters ?? {})),
    [query, setQuery] = useState(initial?.query ?? ""),
    [filtering, setFiltering] = useState(false),
    [name, setName] = useState(""),
    [focused, setFocused] = useState<TicketListRow>(),
    [selectedTicketId, setSelectedTicketId] = useState(
      hasRouteSelection ? route.params.selectedTicketId : initial?.selectedTicketId,
    ),
    [selectedCommentId, setSelectedCommentId] = useState(
      hasRouteSelection ? route.params.commentId : initial?.selectedCommentId,
    ),
    [selectedRelocated, setSelectedRelocated] = useState(
      hasRouteSelection ? !!route.params.relocated : (initial?.selectedRelocated ?? false),
    ),
    [lastSelectionToken, setLastSelectionToken] = useState(route.params.selectionToken),
    [selection, setSelection] = useState<Map<string, TicketListRow>>(() => new Map()),
    [bulkOpen, setBulkOpen] = useState(false),
    [selecting, setSelecting] = useState(false),
    [error, setError] = useState<unknown>();
  if (
    route.params.selectionToken !== undefined &&
    route.params.selectionToken !== lastSelectionToken
  ) {
    setLastSelectionToken(route.params.selectionToken);
    setSelectedTicketId(route.params.selectedTicketId);
    setSelectedCommentId(route.params.commentId);
    setSelectedRelocated(!!route.params.relocated);
    setSplitState((state) => ({ ...state, secondaryVisible: !!route.params.selectedTicketId }));
    setSidebarHidden(false);
  }
  const planning = route.params.collection === "planning";
  const layout = planning ? "list" : (route.params.layout ?? "list");
  const split =
    Platform.OS === "ios" &&
    Number.parseInt(Platform.Version, 10) >= 26 &&
    splitEligibleLayout(layout, route.params.collection);
  // The list and a ticket share the screen only where both fit; a phone pushes the ticket.
  const wide = split && !splitState.collapsed;
  const detailOnly = wide && splitState.secondaryVisible && sidebarHidden;
  const handleSplitChange = useCallback(
    (next: { collapsed: boolean; secondaryVisible: boolean }) => {
      const nextWide = split && !next.collapsed;
      if (wide && !nextWide && isFocused) {
        const transition = reconcileTicketLayoutChange({
          routes: [
            {
              name: "Tickets",
              params: {
                projectId,
                layout,
                ...(route.params.collection ? { collection: route.params.collection } : {}),
              },
            },
          ],
          useSplitPane: false,
          selectedTicketId,
          selectedCommentId,
          selectedRelocated,
          secondaryVisible: splitState.secondaryVisible,
        });
        if (transition.action === "pushCompactTicket") {
          setSplitState({ ...next, secondaryVisible: false });
          navigation.navigate("Ticket", transition.target);
          return;
        }
      }
      setSplitState(next);
    },
    [
      split,
      wide,
      isFocused,
      projectId,
      layout,
      route.params.collection,
      selectedTicketId,
      selectedCommentId,
      selectedRelocated,
      splitState.secondaryVisible,
      navigation,
    ],
  );
  const exitSelection = useCallback(() => {
    setSelecting(false);
    setSelection(new Map());
  }, []);
  usePreventRemove(selecting, exitSelection);
  useFocusEffect(useCallback(() => exitSelection, [exitSelection]));
  const [delay] = useState(createSearchDelay);
  const collection = planning ? "planning" : "all";
  const { normalCollapsed, collapsed, onQuery, changeCollapsed } = useSectionDisclosure(
    query,
    setQuery,
    initial?.collapsedSections,
    collection,
  );
  const changeQuery = delay.onChange(onQuery);
  const changeFilters = useCallback(
    (next: typeof filters) => {
      setFilters(next);
      navigation.setParams({ viewId: "" });
    },
    [navigation],
  );
  const sortItems = useMemo<NativeStackHeaderItemMenu["menu"]["items"]>(() => {
    const common = new Set<string>(["priority", "updated", "created", "title", filters.sort]);
    const options = ticketFilter.shape.sort.unwrap().options.map((sort) => ({
      sort,
      item: {
        type: "action" as const,
        label: sortLabels[sort],
        state: filters.sort === sort ? ("on" as const) : ("off" as const),
        onPress: () => changeFilters({ ...filters, sort }),
      },
    }));
    return [
      {
        type: "submenu",
        label: t("ticket.display.orderBy"),
        inline: true,
        items: [
          ...options.filter(({ sort }) => common.has(sort)).map(({ item }) => item),
          {
            type: "submenu",
            label: t("shell.primitive.more"),
            items: options.filter(({ sort }) => !common.has(sort)).map(({ item }) => item),
          },
        ],
      },
      {
        type: "submenu",
        label: t("ticket.display.direction"),
        inline: true,
        layout: "palette",
        items: (["asc", "desc"] as const).map((order) => ({
          type: "action",
          label: t(order === "asc" ? "ticket.display.ascending" : "ticket.display.descending"),
          icon: {
            type: "sfSymbol",
            name: order === "asc" ? "arrow.up" : "arrow.down",
          },
          state: (filters.order ?? defaultOrder[filters.sort]) === order ? "on" : "off",
          onPress: () => changeFilters({ ...filters, order }),
        })),
      },
    ];
  }, [filters, changeFilters]);

  const save = useOperation("save_view"),
    deleteView = useOperation("delete_view"),
    bulk = useOperation("bulk_update_tickets"),
    remove = useOperation("bulk_delete_tickets");
  const range = useMemo(
    () =>
      layout === "calendar" || layout === "timeline"
        ? scheduleWindow(layout, anchor, firstWeekday())
        : null,
    [layout, anchor],
  );
  const input = {
    ...filters,
    q: query,
    projectId,
    limit: 100,
    ...(range
      ? { scheduledFrom: range.from.toISOString(), scheduledTo: range.to.toISOString() }
      : {}),
  };
  const includesBacklog =
    (!filterList(filters.status).length || filterList(filters.status).includes("backlog")) &&
    !filterList(filters.statusNot).includes("backlog");
  const tickets = useTicketPages(input, !planning, delay);
  const backlog = useTicketPages(
    { ...input, status: "backlog", statusNot: undefined, archived: "exclude" },
    planning && includesBacklog,
    delay,
  );
  const archived = useTicketPages({ ...input, archived: "only" }, planning, delay);
  const rows = useMemo(() => {
    const pages = planning
      ? [...(includesBacklog ? (backlog.data?.pages ?? []) : []), ...(archived.data?.pages ?? [])]
      : (tickets.data?.pages ?? []);
    return [
      ...new Map(pages.flatMap((page) => page.items).map((ticket) => [ticket.id, ticket])).values(),
    ];
  }, [planning, includesBacklog, backlog.data, archived.data, tickets.data]);
  const eligibilityFiltered =
    filterList(filters.eligibility).length > 0 || filterList(filters.eligibilityNot).length > 0;
  const watchExpiredFilter =
    filterList(filters.eligibility).includes("expired_claim") ||
    filterList(filters.eligibilityNot).includes("claimed");
  useClaimExpiryRefresh(projectId, rows, watchExpiredFilter);
  const sections = useMemo(
    () =>
      planning
        ? [
            {
              id: "planned",
              name: t("ticket.list.planned"),
              category: "backlog" as const,
              tickets: rows.filter((ticket) => !ticket.archived),
            },
            {
              id: "archived",
              name: t("ticket.list.archived"),
              category: "done" as const,
              tickets: rows.filter((ticket) => ticket.archived),
            },
          ]
        : ticketSections(rows, workflow.data),
    [planning, rows, workflow.data],
  );
  const selected = useQuery({
    ...api.query("get_ticket", { projectId, ticketId: selectedTicketId ?? "none" }),
    enabled: !!selectedTicketId,
    retry: shouldRetryTicketQuery,
  });
  const selectedTicket =
    rows.find(
      (item) => item.id === selectedTicketId || item.key === selectedTicketId?.toUpperCase(),
    ) ?? selected.data?.ticket;
  const activeTicketId = selectedTicket?.id ?? selectedTicketId;
  const visibleTicket = wide && splitState.secondaryVisible ? selectedTicket : undefined;
  const newTicket = useCallback(
    () => navigation.navigate("Edit", { projectId }),
    [navigation, projectId],
  );
  const [relocating, setRelocating] = useState<TicketListRow>();
  const { actions: ticketActions, error: ticketActionError } = useTicketActions({
    projectId,
    ticket: visibleTicket,
    onRelocate: setRelocating,
  });
  useEffect(() => {
    if (isFocused)
      contexts.save(projectId, {
        filters,
        query,
        anchor,
        selectedTicketId,
        selectedCommentId,
        selectedRelocated,
        secondaryVisible: splitState.secondaryVisible,
        sidebarHidden,
        location: {
          projectId,
          ...(route.params.name ? { name: route.params.name } : {}),
          ...(route.params.layout ? { layout: route.params.layout } : {}),
          ...(route.params.collection ? { collection: route.params.collection } : {}),
          ...(route.params.viewId ? { viewId: route.params.viewId } : {}),
        },
        collapsedSections: {
          ...contexts.get(projectId)?.collapsedSections,
          [collection]: [...normalCollapsed],
        },
      });
  }, [
    isFocused,
    contexts,
    projectId,
    filters,
    query,
    anchor,
    selectedTicketId,
    selectedCommentId,
    selectedRelocated,
    splitState.secondaryVisible,
    sidebarHidden,
    route.params.name,
    route.params.layout,
    route.params.collection,
    route.params.viewId,
    collection,
    normalCollapsed,
  ]);
  const pending = planning
    ? (includesBacklog && backlog.isPending) || archived.isPending
    : tickets.isPending;
  const searching = planning
    ? (includesBacklog && backlog.isPlaceholderData) || archived.isPlaceholderData
    : tickets.isPlaceholderData;
  const listError = planning ? (backlog.error ?? archived.error) : tickets.error;
  const incomplete = planning
    ? (includesBacklog && backlog.hasNextPage) || archived.hasNextPage
    : tickets.hasNextPage;
  const loadingMore = planning
    ? backlog.isFetchingNextPage || archived.isFetchingNextPage
    : tickets.isFetchingNextPage;
  const title = project?.name ?? route.params.name ?? t("native.screen.tickets");
  const selectedTickets = useMemo(() => [...selection.values()], [selection]);
  const versions = useMemo(
    () =>
      selectedTickets.map((ticket) => ({ ticketId: ticket.id, expectedVersion: ticket.version })),
    [selectedTickets],
  );
  const restoreSelection =
    selectedTickets.length > 0 && selectedTickets.every((ticket) => ticket.archived);
  const applyBulk = bulk.mutateAsync,
    deleteTickets = remove.mutateAsync,
    removeView = deleteView.mutateAsync;
  const apply = useCallback(
    async (changes: Input<"update_ticket">["changes"]) => {
      await applyBulk({ projectId, tickets: versions, changes });
      setSelection(new Map());
      setSelecting(false);
      setBulkOpen(false);
    },
    [applyBulk, projectId, versions],
  );
  const toggle = useCallback(
    (ticket: TicketListRow) => {
      const next = new Map(selection);
      if (next.has(ticket.id)) next.delete(ticket.id);
      else next.set(ticket.id, ticket);
      const parsed = operations.bulk_update_tickets.input.shape.tickets.safeParse(
        [...next.values()].map((item) => ({ ticketId: item.id, expectedVersion: item.version })),
      );
      if (next.size && !parsed.success) setError(parsed.error);
      else {
        setSelection(next);
        setSelecting(true);
      }
    },
    [selection],
  );
  const destroy = useCallback(
    () =>
      Alert.alert(
        t("ticket.selection.delete"),
        t("ticket.selection.deleteConfirm", { count: selection.size, collection: title }),
        [
          { text: t("common.action.cancel"), style: "cancel" },
          {
            text: t("common.action.delete"),
            style: "destructive",
            onPress: () => {
              void deleteTickets({ projectId, tickets: versions })
                .then(() => setSelection(new Map()))
                .catch(() => {});
            },
          },
        ],
      ),
    [deleteTickets, projectId, versions, selection.size, title],
  );
  const filterCount =
    ticketPredicates(filters).length +
    (filters.archived !== "exclude" ? 1 : 0) +
    (filters.due ? 1 : 0) +
    (filters.parentId ? 1 : 0);
  const filtered = !!query.trim() || filterCount > 0;
  const narrowed = filterCount + (query.trim() ? 1 : 0);
  const clearFilters = () => {
    setFilters(ticketFilter.parse({}));
    navigation.setParams({ viewId: "" });
  };
  const viewItems = useMemo<NativeStackHeaderItemMenu["menu"]["items"]>(
    () => [
      ...(split && selectedTicketId
        ? [
            {
              type: "action" as const,
              label: t("detail.page.closePreview"),
              icon: { type: "sfSymbol" as const, name: "xmark" as const },
              onPress: () => {
                setSelectedTicketId(undefined);
                setSelectedCommentId(undefined);
                setSelectedRelocated(false);
                setSplitState((state) => ({ ...state, secondaryVisible: false }));
              },
            },
          ]
        : []),
      {
        type: "submenu",
        label: t("ticket.display.layout"),
        inline: true,
        layout: "palette",
        items: ticketLayouts
          .filter((value) => !planning || value === "list")
          .map((value) => ({
            type: "action",
            label:
              value === "calendar" || value === "timeline"
                ? t(`ticket.schedule.${value}`)
                : t(`ticket.display.${value}`),
            icon: {
              type: "sfSymbol",
              name:
                value === "list"
                  ? "list.bullet"
                  : value === "board"
                    ? "rectangle.split.3x1"
                    : value === "calendar"
                      ? "calendar"
                      : "chart.bar.xaxis",
            },
            state: value === layout ? "on" : "off",
            onPress: () =>
              navigation.setParams({ layout: value, collection: planning ? "planning" : "all" }),
          })),
      },
      {
        type: "submenu",
        label: t("ticket.list.tickets"),
        inline: true,
        items: [
          {
            type: "action",
            label: t("ticket.list.allTickets"),
            state: planning ? "off" : "on",
            onPress: () => navigation.setParams({ collection: "all", viewId: "" }),
          },
          {
            type: "action",
            label: t("ticket.list.planningLink"),
            state: planning ? "on" : "off",
            onPress: () =>
              navigation.setParams({ collection: "planning", layout: "list", viewId: "" }),
          },
        ],
      },
      {
        type: "submenu",
        label: "",
        inline: true,
        items: [
          {
            type: "action",
            label: t("shell.settingsNav.projectSettings"),
            icon: { type: "sfSymbol", name: "gearshape" },
            onPress: () =>
              navigation.navigate("ProjectSettings", { projectId, section: "general" }),
          },
          {
            type: "action",
            label: t("native.tickets.select"),
            disabled: !rows.length || !access.canWrite,
            onPress: () => {
              if (layout === "calendar" || layout === "timeline")
                navigation.setParams({ layout: "list" });
              setSelecting(true);
            },
          },
          ...(layout === "list"
            ? [
                {
                  type: "action" as const,
                  label: t("native.tickets.expandAll"),
                  onPress: () => changeCollapsed(new Set()),
                },
                {
                  type: "action" as const,
                  label: t("native.tickets.collapseAll"),
                  onPress: () => changeCollapsed(new Set(sections.map((section) => section.id))),
                },
              ]
            : []),
        ],
      },
    ],
    [
      planning,
      layout,
      navigation,
      rows.length,
      access.canWrite,
      changeCollapsed,
      sections,
      projectId,
      split,
      selectedTicketId,
    ],
  );
  const headerItems = useMemo<NativeStackHeaderItem[]>(
    () =>
      selecting
        ? [
            createHeaderAction(
              t("common.action.done"),
              () => {
                setSelection(new Map());
                setSelecting(false);
              },
              { type: "sfSymbol", name: "xmark" },
              false,
              { identifier: "selection-done" },
            ),
            createHeaderMenu(
              t("ticket.selection.more"),
              { type: "sfSymbol", name: "checklist" },
              [
                {
                  type: "action",
                  label: t("ticket.selection.fields"),
                  icon: { type: "sfSymbol", name: "slider.horizontal.3" },
                  disabled: bulk.isPending || !selection.size,
                  onPress: () => setBulkOpen(true),
                },
                {
                  type: "action",
                  label: restoreSelection
                    ? t("ticket.selection.restore")
                    : t("ticket.selection.archive"),
                  disabled: !selection.size || bulk.isPending,
                  onPress: () => {
                    void apply({ archived: !restoreSelection }).catch(setError);
                  },
                },
                ...(access.canDelete
                  ? [
                      {
                        type: "action" as const,
                        label: t("ticket.selection.delete"),
                        destructive: true,
                        disabled: !selection.size || remove.isPending,
                        onPress: destroy,
                      },
                    ]
                  : []),
              ],
              { identifier: "selection-actions" },
            ),
          ]
        : [
            ...(visibleTicket
              ? ticketHeaderItems(
                  access.canWrite
                    ? {
                        title: t("common.action.edit"),
                        onPress: () =>
                          navigation.navigate("Edit", { projectId, ticketId: visibleTicket.id }),
                      }
                    : undefined,
                  ticketMenuItems(ticketActions),
                  true,
                )
              : []),
            ...(detailOnly
              ? []
              : ([
                  ...(access.canWrite
                    ? [
                        createHeaderAction(
                          t("native.screen.newTicket"),
                          newTicket,
                          { type: "sfSymbol", name: "plus" },
                          false,
                          { identifier: "ticket-create" },
                        ),
                      ]
                    : []),
                  filterHeaderItem(() => setFiltering(true), narrowed),
                  moreHeaderMenu(
                    t("native.tickets.options"),
                    [...sortItems, ...viewItems],
                    "list-options",
                  ),
                ] satisfies NativeStackHeaderItem[])),
          ],
    [
      selection.size,
      access.canDelete,
      access.canWrite,
      bulk.isPending,
      remove.isPending,
      restoreSelection,
      apply,
      destroy,
      navigation,
      projectId,
      visibleTicket,
      newTicket,
      ticketActions,
      selecting,
      narrowed,
      detailOnly,
      sortItems,
      viewItems,
    ],
  );
  const sidebarShown = wide && !!selectedTicket && splitState.secondaryVisible;
  const leftItems = useCallback(
    () =>
      selecting
        ? []
        : [
            ...(sidebarShown
              ? [sidebarHeaderItem(() => setSidebarHidden((hidden) => !hidden))]
              : []),
            ...projectSwitchItems(),
          ],
    [selecting, sidebarShown, projectSwitchItems],
  );
  useLayoutEffect(() => {
    navigation.setOptions(
      nativeHeaderOptions({
        title: detailOnly && selectedTicket ? selectedTicket.key : "",
        unstable_headerRightItems: () => headerItems,
        ...(layout === "list" || layout === "board"
          ? { headerBackVisible: !selecting, unstable_headerLeftItems: leftItems }
          : {}),
      }),
    );
  }, [navigation, headerItems, leftItems, layout, selecting, selectedTicket, detailOnly]);
  const entries = sectionEntries(sections, collapsed, !!query.trim());
  const open = (ticket: TicketListRow) => {
    if (selecting) toggle(ticket);
    else if (wide) {
      setSelectedTicketId(ticket.id);
      setSelectedCommentId(undefined);
      setSelectedRelocated(false);
      setSplitState((state) => ({ ...state, secondaryVisible: true }));
    } else navigation.navigate("Ticket", { projectId, ticketId: ticket.id });
  };
  const refresh = () =>
    planning ? Promise.all([backlog.refetch(), archived.refetch()]) : tickets.refetch();
  const collectionHeader = (
    <>
      {!detailOnly && (
        <TitleRow
          inset
          title={selecting ? t("ticket.selection.selected", { count: selection.size }) : title}
        />
      )}
      {!detailOnly && (narrowed > 0 || !!route.params.viewId) && (
        <ContextBar>
          <RemovableSummary
            label={t("shell.app.clearSearch")}
            value={query}
            onClear={() => changeQuery("")}
          />
          {(filterCount > 0 || route.params.viewId) && (
            <RemovableSummary
              icon="filter-outline"
              value={
                views.data?.find((view) => view.id === route.params.viewId)?.name ??
                t("ticket.list.sectionCount", {
                  n: filterCount,
                  section: t("ticket.filter.filters"),
                })
              }
              label={t("ticket.filter.clear")}
              onClear={clearFilters}
            />
          )}
        </ContextBar>
      )}
      {searching && <Loading />}
      <ErrorNotice
        error={ticketActionError ?? views.error ?? listError}
        background={!ticketActionError && (!!tickets.data || !!backlog.data)}
      />
    </>
  );
  const collectionView =
    layout === "calendar" || layout === "timeline" ? (
      <TicketSchedule
        projectId={projectId}
        layout={layout}
        anchor={anchor}
        range={range ?? scheduleWindow(layout, anchor, firstWeekday())}
        onAnchor={setAnchor}
        loading={pending}
        tickets={rows}
        header={collectionHeader}
        headerLeftItems={leftItems}
        onOpen={(ticket) => navigation.navigate("Ticket", { projectId, ticketId: ticket.id })}
      />
    ) : pending ? (
      <Scroll>
        {collectionHeader}
        <Loading />
      </Scroll>
    ) : listError && !rows.length ? (
      <Scroll>
        {collectionHeader}
        <View style={{ padding: 16 }}>
          <Button plain title={t("ticket.list.retry")} onPress={refresh} />
        </View>
      </Scroll>
    ) : !rows.length ? (
      <Scroll>
        {collectionHeader}
        <EmptyState
          title={t(
            filtered
              ? "ticket.list.emptyFiltered"
              : planning
                ? "ticket.list.emptyPlanning"
                : "ticket.list.emptyProject",
          )}
        >
          {query.trim() && (
            <Button plain title={t("shell.app.clearSearch")} onPress={() => changeQuery("")} />
          )}
          {filterCount > 0 && (
            <Button plain title={t("ticket.filter.clear")} onPress={clearFilters} />
          )}
          {!filtered && access.canWrite && (
            <Button
              plain
              title={t("ticket.list.createFirst")}
              onPress={() => navigation.navigate("Edit", { projectId })}
            />
          )}
        </EmptyState>
      </Scroll>
    ) : layout === "board" ? (
      <View style={{ flex: 1 }}>
        {collectionHeader}
        <Scroll
          horizontal
          decelerationRate="fast"
          snapToInterval={Math.min(340, Math.max(260, width - 100)) + 12}
          contentContainerStyle={{ gap: 12, paddingHorizontal: 4, paddingVertical: 8 }}
        >
          {sections.map((state) => (
            <View
              key={state.id}
              style={{
                width: Math.min(340, Math.max(260, width - 100)),
                backgroundColor: color.surface,
                overflow: "hidden",
              }}
            >
              <View style={{ paddingHorizontal: 16 }}>
                <Heading
                  compact
                  leading={
                    <PropertyValue
                      projectId={projectId}
                      property="status"
                      value={state.category}
                      stateId={state.id}
                      iconOnly
                    />
                  }
                  count={state.tickets.length}
                >
                  {state.name}
                </Heading>
              </View>
              <List
                onRefresh={refresh}
                data={state.tickets}
                keyExtractor={(ticket) => ticket.id}
                renderItem={({ item: ticket }) => (
                  <TicketRow
                    ticket={ticket}
                    selected={selecting ? selection.has(ticket.id) : undefined}
                    selecting={selecting}
                    active={
                      split &&
                      !!activeTicketId &&
                      (activeTicketId === ticket.id || activeTicketId.toUpperCase() === ticket.key)
                    }
                    eligibilityFiltered={eligibilityFiltered}
                    onPress={() => open(ticket)}
                    onLongPress={() => setFocused(ticket)}
                  />
                )}
              />
            </View>
          ))}
        </Scroll>
      </View>
    ) : (
      <List
        data={entries}
        stickyHeaderIndices={sectionHeaderIndices(entries)}
        ListHeaderComponent={collectionHeader}
        {...(initial?.scrollOffset === undefined
          ? {}
          : { initialScrollOffset: initial.scrollOffset })}
        onScroll={(event) => {
          if (isFocused)
            contexts.save(projectId, { scrollOffset: event.nativeEvent.contentOffset.y });
        }}
        scrollEventThrottle={100}
        keyExtractor={(entry) => entry.id}
        onRefresh={refresh}
        renderItem={({ item }) =>
          "ticket" in item ? (
            <TicketRow
              ticket={item.ticket}
              selected={selecting ? selection.has(item.ticket.id) : undefined}
              selecting={selecting}
              active={
                split &&
                !!activeTicketId &&
                (activeTicketId === item.ticket.id ||
                  activeTicketId.toUpperCase() === item.ticket.key)
              }
              eligibilityFiltered={eligibilityFiltered}
              onPress={() => open(item.ticket)}
              onLongPress={() => setFocused(item.ticket)}
            />
          ) : (
            <StatusHeading
              projectId={projectId}
              status={sections.find((section) => section.id === item.sectionId)?.category ?? "todo"}
              stateId={item.sectionId}
              disclosure={{
                expanded: !collapsed.has(item.sectionId),
                count: item.count,
                label: t(
                  collapsed.has(item.sectionId)
                    ? "ticket.list.expandSection"
                    : "ticket.list.collapseSection",
                  { section: item.heading },
                ),
                onPress: () => {
                  const next = new Set(collapsed);
                  if (next.has(item.sectionId)) next.delete(item.sectionId);
                  else next.add(item.sectionId);
                  changeCollapsed(next);
                },
              }}
            >
              {item.heading}
            </StatusHeading>
          )
        }
        ListFooterComponent={
          listError ? (
            <Button plain title={t("ticket.list.retry")} onPress={refresh} />
          ) : loadingMore || incomplete ? (
            <Loading />
          ) : (
            <View style={{ padding: 20 }}>
              <Body muted small>
                {t("ticket.list.count", { count: rows.length })}
              </Body>
            </View>
          )
        }
      />
    );
  const primaryContent = collectionView;
  return (
    <ScreenTitle value={null}>
      <Screen
        scroll={false}
        scrollInsets={layout === "list" || layout === "timeline" || detailOnly}
        allowDivision={split || layout === "calendar"}
        background={project?.background ?? null}
      >
        <ErrorNotice error={error ?? bulk.error ?? remove.error ?? deleteView.error} />
        {split ? (
          <SplitView
            primary={primaryContent}
            primaryHeader={layout === "board" ? "frame" : "scroll"}
            secondaryHidden={layout === "board" && !selectedTicketId}
            secondaryActive={wide && !!selectedTicketId && splitState.secondaryVisible}
            primaryHidden={sidebarHidden}
            onChange={handleSplitChange}
            secondary={
              selectedTicketId ? (
                <TicketContent
                  key={`${selectedTicketId}:${selectedRelocated ? "1" : "0"}`}
                  projectId={projectId}
                  ticketId={selectedTicketId}
                  commentId={selectedCommentId}
                  relocated={selectedRelocated}
                  preview
                  onRelocated={(next) => {
                    if (next.projectId === projectId) {
                      setSelectedTicketId(next.ticketId);
                      setSelectedCommentId(next.commentId);
                      setSelectedRelocated(true);
                    } else {
                      openTicket(
                        {
                          projectId: next.projectId,
                          ticketId: next.ticketId,
                          ...(next.commentId ? { commentId: next.commentId } : {}),
                          relocated: true,
                        },
                        {
                          replace: true,
                          ...(next.projectName ? { projectName: next.projectName } : {}),
                        },
                      );
                    }
                  }}
                  onUnavailable={() => {
                    setSelectedTicketId(undefined);
                    setSelectedCommentId(undefined);
                    setSelectedRelocated(false);
                    setSplitState((state) => ({ ...state, secondaryVisible: false }));
                  }}
                />
              ) : (
                <Screen>
                  <EmptyState title={t("ticket.picker.placeholder")} />
                </Screen>
              )
            }
          />
        ) : (
          primaryContent
        )}
        <Sheet
          title={t("ticket.filter.filters")}
          open={filtering}
          onClose={() => setFiltering(false)}
        >
          <Field
            variant="search"
            label={t("native.tickets.searchPlaceholder")}
            value={query}
            onChangeText={changeQuery}
            onSubmitEditing={delay.flush}
          />
          <TicketFilters projectId={projectId} value={filters} onChange={changeFilters} />
          <Section title={t("ticket.list.views")}>
            {(views.data ?? []).map((view) => (
              <Row
                key={view.id}
                dense
                interaction="choice"
                title={view.name}
                selected={route.params.viewId === view.id}
                onPress={() => {
                  setFilters(view.filters);
                  changeQuery(view.filters.q ?? "");
                  navigation.setParams({ viewId: view.id });
                  setFiltering(false);
                }}
                trailing={
                  <Button
                    compact
                    plain
                    danger
                    title=""
                    accessibilityLabel={t("ticket.list.deleteView", { name: view.name })}
                    leading={<TicketGlyph name="trash-2" color={color.danger} />}
                    onPress={() =>
                      Alert.alert(
                        t("common.action.delete"),
                        t("ticket.list.deleteViewConfirm", { name: view.name }),
                        [
                          { text: t("common.action.cancel"), style: "cancel" },
                          {
                            text: t("common.action.delete"),
                            style: "destructive",
                            onPress: () => {
                              void removeView({ projectId, viewId: view.id })
                                .then(() => {
                                  if (route.params.viewId === view.id)
                                    navigation.setParams({ viewId: "" });
                                })
                                .catch(setError);
                            },
                          },
                        ],
                      )
                    }
                  />
                }
              />
            ))}
            <Field
              label={t("ticket.list.viewName")}
              labelHidden
              placeholder={t("ticket.list.viewName")}
              value={name}
              onChangeText={setName}
            />
            <ErrorNotice error={save.error} />
            <Button
              title={t("ticket.list.saveCurrentView")}
              disabled={!name.trim() || save.isPending}
              onPress={() => {
                void save
                  .mutateAsync({ projectId, name, filters: { ...filters, q: query } })
                  .then((view) => {
                    setName("");
                    navigation.setParams({ viewId: view.id });
                  })
                  .catch(() => {});
              }}
            />
          </Section>
        </Sheet>
        <Sheet
          title={focused?.key ?? t("ticket.selection.more")}
          open={!!focused}
          onClose={() => setFocused(undefined)}
        >
          {focused && (
            <TicketActions
              ticket={focused}
              showOpen={!(selectedTicketId === focused.id && wide)}
              onClose={() => setFocused(undefined)}
              onSelect={() => {
                toggle(focused);
                setSplitState((state) => ({ ...state, secondaryVisible: false }));
              }}
              {...(filters.sort === "manual" ? { order: rows } : {})}
            />
          )}
        </Sheet>
        <RelocationSheet ticket={relocating} onClose={() => setRelocating(undefined)} />
        <Sheet
          title={t("ticket.selection.fields")}
          open={bulkOpen}
          onClose={() => {
            if (!bulk.isPending) setBulkOpen(false);
          }}
        >
          <BulkProperties projectId={projectId} tickets={selectedTickets} onChange={apply} />
        </Sheet>
      </Screen>
    </ScreenTitle>
  );
}

function TicketFilters({
  projectId,
  value,
  onChange,
}: {
  projectId: string;
  value: z.output<typeof ticketFilter>;
  onChange: (value: z.output<typeof ticketFilter>) => void;
}) {
  const { api } = useConnection(),
    color = usePalette();
  const members = useQuery(api.query("list_members", { projectId })),
    labels = useQuery(api.query("list_project_labels", { projectId })),
    fields = useQuery(api.query("list_custom_fields", { projectId }));
  const [added, setAdded] = useState<Partial<Record<FilterField, "any" | "none">>>({});
  const [error, setError] = useState<unknown>();
  function change(next: unknown) {
    const parsed = ticketFilter.safeParse(next);
    setError(parsed.success ? undefined : parsed.error);
    if (parsed.success) onChange(parsed.data);
  }
  const choices: Record<FilterField, { value: string; label: string }[]> = {
    ...fixedFilterChoices(),
    label: labelOptions(labels.data ?? []),
    assigneeId: [
      { value: "none", label: t("common.state.unassigned") },
      ...(members.data ?? []).map((member) => ({ value: member.userId, label: member.name })),
    ],
    customField: (fields.data ?? []).flatMap((field) => {
      const empty = {
        value: `${field.id}:none`,
        label: t("native.labelValue", { label: field.name, value: t("ticket.field.noValue") }),
      };
      const options =
        field.type === "checkbox"
          ? [
              {
                value: `${field.id}:true`,
                label: t("native.labelValue", {
                  label: field.name,
                  value: t("common.customField.checked"),
                }),
              },
            ]
          : field.options.map((option) => ({
              value: `${field.id}:${option.id}`,
              label: t("native.labelValue", { label: field.name, value: option.name }),
            }));
      return [empty, ...options];
    }),
  };
  return (
    <>
      <ErrorNotice error={error ?? members.error ?? labels.error ?? fields.error} />
      {filterFieldNames.flatMap((field) =>
        (["any", "none"] as const)
          .filter(
            (operator) =>
              filterList(value[filterKey(field, operator)]).length > 0 || added[field] === operator,
          )
          .map((operator) => {
            const key = filterKey(field, operator),
              selected = filterList(value[key]);
            return (
              <View
                key={`${field}:${operator}`}
                style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}
              >
                <Body small>{filterFieldLabels[field]}</Body>
                <Choice
                  compact
                  label={t("ticket.filter.match", { label: filterFieldLabels[field] })}
                  value={operator}
                  options={[
                    { value: "any", label: t("ticket.filter.is") },
                    { value: "none", label: t("ticket.filter.isNot") },
                  ]}
                  onChange={(next) => {
                    if (next === operator) return;
                    setAdded((previous) => ({
                      ...previous,
                      [field]: next === "none" ? "none" : "any",
                    }));
                    const other = filterKey(field, next === "none" ? "none" : "any"),
                      moved = [...new Set([...filterList(value[other]), ...selected])];
                    change({
                      ...value,
                      [key]: undefined,
                      [other]: moved.length ? moved : undefined,
                    });
                  }}
                />
                <Choice
                  compact
                  label={filterFieldLabels[field]}
                  value=""
                  selected={selected}
                  emptyLabel={t("ticket.list.all")}
                  options={choices[field]}
                  onChange={() => {}}
                  onToggle={(next) => {
                    const values = selected.includes(next)
                      ? selected.filter((item) => item !== next)
                      : [...selected, next];
                    const otherKey = filterKey(field, operator === "any" ? "none" : "any"),
                      excluded = filterList(value[otherKey]).filter((item) => item !== next);
                    change({
                      ...value,
                      [key]: values.length ? values : undefined,
                      [otherKey]: excluded.length ? excluded : undefined,
                    });
                  }}
                />
                <Button
                  compact
                  plain
                  title=""
                  accessibilityLabel={t("ticket.filter.clear")}
                  leading={<TicketGlyph name="x" color={color.muted} />}
                  onPress={() => {
                    change({ ...value, [key]: undefined });
                    setAdded((previous) => {
                      const next = { ...previous };
                      delete next[field];
                      return next;
                    });
                  }}
                />
              </View>
            );
          }),
      )}
      <Choice
        compact
        label={t("ticket.filter.add")}
        value=""
        emptyLabel={t("ticket.filter.add")}
        options={filterFieldNames
          .filter((field) => !added[field] && !filterList(value[filterKey(field, "any")]).length)
          .map((field) => ({ value: field, label: filterFieldLabels[field] }))}
        onChange={(next) => {
          const field = filterFieldNames.find((item) => item === next);
          if (field) setAdded((previous) => ({ ...previous, [field]: "any" }));
        }}
      />
      <Choice
        label={t("ticket.filter.due")}
        value={value.due ?? ""}
        options={[
          { value: "", label: t("ticket.filter.anyDue") },
          ...ticketFilter.shape.due
            .unwrap()
            .options.map((due) => ({ value: due, label: dueFilterLabels[due] })),
        ]}
        onChange={(due) => onChange(ticketFilter.parse({ ...value, due: due || undefined }))}
      />
      <Choice
        label={t("ticket.filter.archived")}
        value={value.archived}
        options={[
          { value: "exclude", label: t("ticket.filter.hideArchived") },
          { value: "include", label: t("ticket.filter.includeArchived") },
          { value: "only", label: t("ticket.filter.archivedOnly") },
        ]}
        onChange={(archived) => onChange(ticketFilter.parse({ ...value, archived }))}
      />
      <Button
        title={t("ticket.filter.reset")}
        onPress={() => {
          setAdded({});
          onChange(ticketFilter.parse({}));
        }}
      />
    </>
  );
}
