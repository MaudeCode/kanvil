import { createSearchDelay, previousSearch } from "@kanvil/client";
import { dueWindows, dueWindow, dueWindowLabel } from "@kanvil/contracts/schedule";
import { createHeaderMenu, filterHeaderItem } from "./navigation-actions.tsx";
import { sectionEntries, sectionHeaderIndices } from "./ticket-sections.ts";
import { ProjectIcon } from "./project-icon.tsx";
import { ProjectRow } from "./lists.tsx";
import { View } from "react-native";
import { useLayoutEffect, useState, useEffect, useMemo } from "react";
import { useNavigation } from "@react-navigation/native";
import { useInfiniteQuery } from "@tanstack/react-query";
import { searchResultTypes, type SearchResult } from "@kanvil/contracts";
import { t } from "@kanvil/contracts/i18n";
import { useHeaderSearch, useSectionDisclosure, useProjectNavigation } from "./navigation.ts";
import { useConnection, useWorkspace, useAllProjects, useFetchRemaining, useNow } from "./data.tsx";
import {
  Button,
  Markdown,
  Sheet,
  ErrorNotice,
  EmptyState,
  List,
  Loading,
  Row,
  Screen,
  RemovableSummary,
  ContextBar,
  Choice,
  Field,
  nativeHeaderOptions,
  Heading,
} from "./ui.tsx";
import { TicketRow } from "./ui.tsx";

// The account-owned context also retains workspace searches when their root remounts.
function useWorkspaceSearch(page: string) {
  const { contexts } = useProjectNavigation(),
    { active } = useWorkspace();
  const [query, setQuery] = useState(() => contexts.search(active?.id ?? "", page));
  useEffect(() => {
    if (active) contexts.saveSearch(active.id, page, query);
  }, [contexts, active, page, query]);
  return [query, setQuery] as const;
}

export function MyWork() {
  const { api } = useConnection(),
    workspace = useWorkspace(),
    navigation = useNavigation();
  const [query, setQuery] = useWorkspaceSearch("work"),
    [byProject, setByProject] = useState(false);
  const { collapsed, onQuery, changeCollapsed } = useSectionDisclosure(
    query,
    setQuery,
    undefined,
    `${workspace.active?.id}:${byProject ? "project" : "due"}`,
  );
  const projects = useAllProjects();
  const [delay] = useState(createSearchDelay);
  const changeQuery = delay.onChange(onQuery);
  const [filtering, setFiltering] = useState(false);
  useLayoutEffect(
    () =>
      navigation.setOptions(
        nativeHeaderOptions({
          unstable_headerRightItems: () => [
            filterHeaderItem(() => setFiltering(true), query.trim() ? 1 : 0),
          ],
        }),
      ),
    [navigation, query],
  );
  const request = api.ticketRows(
    "list_my_work",
    {
      workspaceId: workspace.active?.id,
      q: query,
      sort: "due",
      limit: 50,
    },
    delay,
  );
  const work = useInfiniteQuery({
    queryKey: [...request.queryKey, "pages"],
    placeholderData: previousSearch(request.queryKey[3]),
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => request.page(pageParam, signal),
    getNextPageParam: (last, pages) => {
      const count = pages.reduce((sum, page) => sum + page.items.length, 0);
      return count < last.total ? count : undefined;
    },
    enabled: !!workspace.active,
  });
  useFetchRemaining(work, !!workspace.active && !work.isPlaceholderData);
  const rows = useMemo(() => work.data?.pages.flatMap((page) => page.items) ?? [], [work.data]);
  const now = useNow();
  const sections = byProject
    ? [...new Set(rows.map((ticket) => ticket.projectId))].map((id) => ({
        id,
        name:
          projects.data?.find((project) => project.id === id)?.name ?? t("ticket.project.label"),
        tickets: rows.filter((ticket) => ticket.projectId === id),
      }))
    : [...dueWindows.map(([id]) => id), "none" as const]
        .map((id) => ({
          id,
          name: dueWindowLabel(id),
          tickets: rows.filter((ticket) => dueWindow(ticket, now) === id),
        }))
        .filter((group) => group.tickets.length);
  const entries = sectionEntries(sections, collapsed, !!query.trim());
  return (
    <Screen
      scroll={false}
      scrollInsets
      header={
        <>
          {!!query.trim() && (
            <ContextBar>
              <RemovableSummary
                label={t("shell.app.clearSearch")}
                value={query}
                onClear={() => changeQuery("")}
              />
            </ContextBar>
          )}
          {work.isPlaceholderData && <Loading />}
          <ErrorNotice error={work.error ?? workspace.error} background={!!work.data} />
        </>
      }
    >
      <List
        data={entries}
        stickyHeaderIndices={sectionHeaderIndices(entries)}
        keyExtractor={(item) => item.id}
        onRefresh={() => work.refetch()}
        onEndReached={() => {
          if (!work.isPlaceholderData && work.hasNextPage && !work.isFetchingNextPage)
            void work.fetchNextPage();
        }}
        ListEmptyComponent={
          work.isPlaceholderData ? null : work.isLoading ? (
            <Loading />
          ) : (
            <EmptyState
              icon="circle-check"
              title={t(query.trim() ? "ticket.list.emptyFiltered" : "shell.app.noAssigned")}
            />
          )
        }
        ListFooterComponent={work.hasNextPage ? <Loading /> : undefined}
        renderItem={({ item }) =>
          "ticket" in item ? (
            <TicketRow
              showProject
              ticket={item.ticket}
              onPress={() =>
                navigation.navigate("Ticket", {
                  projectId: item.ticket.projectId,
                  ticketId: item.ticket.id,
                })
              }
            />
          ) : (
            <Heading
              compact
              sticky
              disclosure={{
                expanded: !collapsed.has(item.sectionId),
                count: item.count,
                label: t(
                  collapsed.has(item.sectionId)
                    ? "ticket.list.expandSection"
                    : "ticket.list.collapseSection",
                  { section: item.heading },
                ),
                leading:
                  byProject && projects.data?.find((project) => project.id === item.sectionId) ? (
                    <ProjectIcon
                      project={
                        projects.data.find((project) => project.id === item.sectionId) ?? {
                          iconName: null,
                          iconColor: "default",
                          image: null,
                        }
                      }
                      size={16}
                    />
                  ) : undefined,
                onPress: () => {
                  const next = new Set(collapsed);
                  if (next.has(item.sectionId)) next.delete(item.sectionId);
                  else next.add(item.sectionId);
                  changeCollapsed(next);
                },
              }}
            >
              {item.heading}
            </Heading>
          )
        }
      />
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
        <Choice
          label={t("ticket.display.groupBy")}
          value={byProject ? "project" : "due"}
          options={[
            { value: "due", label: t("ticket.display.dueDate") },
            { value: "project", label: t("ticket.project.label") },
          ]}
          onChange={(value) => setByProject(value === "project")}
        />
      </Sheet>
    </Screen>
  );
}

export function Search() {
  const { selectProject, contexts } = useProjectNavigation();
  const projects = useAllProjects();
  const { api } = useConnection(),
    workspace = useWorkspace(),
    navigation = useNavigation();
  const [query, setQuery] = useWorkspaceSearch("search");
  const [type, setType] = useState<(typeof searchResultTypes)[number] | undefined>();
  const [preview, setPreview] = useState<SearchResult>();
  function openResult(item: SearchResult) {
    setPreview(undefined);
    if (item.ticket)
      navigation.navigate("Ticket", { projectId: item.project.id, ticketId: item.ticket.id });
    else selectProject(item.project.id);
  }
  const [delay] = useState(createSearchDelay);
  const { options: searchOptions } = useHeaderSearch(
    query,
    useMemo(() => delay.onChange(setQuery), [delay, setQuery]),
    t("shell.search.placeholder"),
    true,
    delay.flush,
  );
  useLayoutEffect(
    () =>
      navigation.setOptions(
        nativeHeaderOptions({
          headerSearchBarOptions: searchOptions,
          unstable_headerRightItems: () => [
            createHeaderMenu(
              t("ticket.filter.filters"),
              { type: "sfSymbol", name: "line.3.horizontal.decrease" },
              [
                {
                  type: "action",
                  label: t("shell.search.tab.all"),
                  state: type === undefined ? "on" : "off",
                  onPress: () => setType(undefined),
                },
                ...searchResultTypes.map((value) => ({
                  type: "action" as const,
                  label: t(`shell.search.tab.${value}`),
                  state: type === value ? ("on" as const) : ("off" as const),
                  onPress: () => setType(value),
                })),
              ],
              { identifier: "search-options", ...(type ? { badge: { value: 1 } } : {}) },
            ),
          ],
        }),
      ),
    [navigation, searchOptions, type],
  );
  const q = query.trim();
  const available = (projects.data ?? []).filter(
    (project) => project.workspaceId === workspace.active?.id && !project.archivedAt,
  );
  const recent = contexts
    .recent()
    .flatMap((id) => available.filter((project) => project.id === id));
  const suggestions = (recent.length ? recent : available).slice(0, 5);
  const input = { workspaceId: workspace.active?.id, q, type, limit: 50 };
  const results = useInfiniteQuery({
    queryKey: [...api.query("search_workspace", input).queryKey, "pages"],
    initialPageParam: 0,
    placeholderData: previousSearch(input),
    queryFn: ({ pageParam, signal }) =>
      api.query("search_workspace", { ...input, offset: pageParam }, delay).queryFn({ signal }),
    getNextPageParam: (last, pages) => {
      const count = pages.reduce((sum, page) => sum + page.items.length, 0);
      return count < last.total && count <= 1000 ? count : undefined;
    },
    enabled: !!q && !!workspace.active,
  });
  return (
    <Screen
      scroll={false}
      scrollInsets
      header={
        <>
          {results.isPlaceholderData && <Loading />}
          <ErrorNotice error={results.error} background={!!results.data} />
        </>
      }
    >
      <List
        dataKey={q}
        data={results.data?.pages.flatMap((page) => page.items) ?? []}
        ListHeaderComponent={
          !q && suggestions.length > 0 ? (
            <View style={{ paddingTop: 12 }}>
              <View style={{ paddingHorizontal: 16 }}>
                <Heading compact>
                  {t(recent.length ? "native.navigation.recentProjects" : "shell.page.projects")}
                </Heading>
              </View>
              {suggestions.map((project) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  onPress={() => selectProject(project.id)}
                />
              ))}
            </View>
          ) : undefined
        }
        keyExtractor={(item) => `${item.type}:${item.id}`}
        onEndReached={() => {
          if (!results.isPlaceholderData && results.hasNextPage && !results.isFetchingNextPage)
            void results.fetchNextPage();
        }}
        ListEmptyComponent={
          !q || results.isPlaceholderData ? null : results.isLoading ? (
            <Loading />
          ) : (
            <EmptyState icon="search" title={t("shell.search.noResults", { query: q })} />
          )
        }
        renderItem={({ item }) =>
          item.type === "ticket" && item.ticket ? (
            <TicketRow
              showProject
              ticket={{ ...item.ticket, projectId: item.project.id }}
              onPress={() => openResult(item)}
            />
          ) : (
            <Row
              title={item.title}
              overline={item.ticket?.key ?? t(`shell.search.tab.${item.type}`)}
              {...(item.type === "comment" ? { caption: item.excerpt, captionLines: 2 } : {})}
              onPress={() => (item.type === "comment" ? setPreview(item) : openResult(item))}
              onLongPress={() =>
                item.type === "project" ? selectProject(item.project.id, true) : setPreview(item)
              }
            />
          )
        }
      />
      <Sheet title={t("shell.page.search")} open={!!preview} onClose={() => setPreview(undefined)}>
        {preview && (
          <>
            <Heading>
              {preview.ticket
                ? t("native.labelValue", { label: preview.ticket.key, value: preview.title })
                : preview.title}
            </Heading>
            <Markdown>{preview.excerpt}</Markdown>
            <Button
              title={preview.ticket ? t("ticket.menu.open") : preview.project.name}
              onPress={() => openResult(preview)}
            />
          </>
        )}
      </Sheet>
    </Screen>
  );
}
