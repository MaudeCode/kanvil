import {
  commentAnchorOf,
  formatEvent,
  formatTimestamp,
  groupInboxEntries,
  infoSchema,
  notificationCategories,
  notificationCategoryLabels,
  reminderUnits,
  reminderUnitSchema,
  type InboxTicketGroup,
  type NotificationCategory,
  type NotificationDismissInput,
  type NotificationEntry,
  type NotificationReadInput,
  type NotificationScope,
} from "@kanvil/contracts";
import { notificationCategorySymbols } from "@kanvil/contracts/icons";
import {
  localeDetails,
  localePreference,
  locales,
  t,
  formatRelativeTime,
  formatNumber,
  type LocalePreference,
} from "@kanvil/contracts/i18n";
import { useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Alert } from "react-native";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigation, useRoute, type RouteProp } from "@react-navigation/native";
import {
  useConnection,
  useIdentity,
  useProjects,
  useWorkspace,
  useAllProjects,
  useProjectAccess,
} from "./data.tsx";
import {
  accountSections,
  adminSections,
  workspaceSections,
  settingsSectionLabel,
  settingsSectionSymbols,
  type SettingsSection,
} from "@kanvil/contracts/navigation";
import { startupDiagnosticsEnabled, shareStartupDiagnostics } from "./media.ts";
import { ProjectIcon } from "./project-icon.tsx";
import { UserAvatar } from "./ticket-values.tsx";
import {
  useProjectNavigation,
  projectSettingsSections,
  SettingsSidebarVisible,
  type Routes,
} from "./navigation.ts";
import { AppearanceSettings, CredentialsSettings, ProfileSettings } from "./account-settings.tsx";
import { createHeaderAction, createHeaderMenu } from "./navigation-actions.tsx";
import type {
  NativeStackHeaderItem,
  NativeStackNavigationProp,
} from "@react-navigation/native-stack";
import { DeliverySettings } from "./delivery-settings.tsx";
import type { ReactNode } from "react";
import {
  devicePushToken,
  disableDevicePush,
  enableDevicePush,
  forgetDevicePush,
  pushProjectId,
} from "./push.tsx";
import { savedLocalePreference, setLocalePreference } from "./locale.tsx";
import {
  nativeHeaderOptions,
  Body,
  List,
  Button,
  Check,
  Choice,
  ErrorNotice,
  Actions,
  EmptyState,
  Field,
  Loading,
  Row,
  Screen,
  Section,
  Sheet,
  TicketGlyph,
  usePalette,
  ManualScrollInsets,
} from "./ui.tsx";

export function Inbox() {
  const { api } = useConnection(),
    cache = useQueryClient(),
    navigation = useNavigation(),
    workspace = useWorkspace(),
    projects = useAllProjects(),
    color = usePalette();
  const [view, setView] = useState<"unread" | "mentions" | "all">("unread"),
    [projectId, setProjectId] = useState<string | undefined>(),
    [category, setCategory] = useState<NotificationCategory | undefined>(),
    [focused, setFocused] = useState<string>(),
    [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const workspaceId = workspace.active?.id;
  const workspaceProjects = useMemo(
    () => (projects.data ?? []).filter((project) => project.workspaceId === workspaceId),
    [projects.data, workspaceId],
  );
  // Drop a selected project filter once project access changes or the workspace switches.
  const activeProjectId =
    projectId && (!projects.data || workspaceProjects.some((project) => project.id === projectId))
      ? projectId
      : undefined;
  const items = useInfiniteQuery({
    ...api.notificationPages({
      ...(workspaceId ? { workspaceId } : {}),
      ...(activeProjectId ? { projectId: activeProjectId } : {}),
      ...(category ? { category } : {}),
      ...(view === "unread" ? { unread: true } : {}),
      ...(view === "mentions" ? { mention: true } : {}),
    }),
    enabled: !workspace.pending && !!workspaceId,
  });
  const firstPage = items.data?.pages[0];
  const counts = firstPage?.counts;
  const cutoff = firstPage?.cutoff;
  const entries = useMemo(() => {
    const unique: NotificationEntry[] = [];
    const seen = new Set<string>();
    for (const page of items.data?.pages ?? []) {
      for (const entry of page.items) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        unique.push(entry);
      }
    }
    return unique;
  }, [items.data?.pages]);
  const groups = useMemo(() => groupInboxEntries(entries), [entries]);
  const bulkScope = useMemo<NotificationScope>(
    () => ({
      ...(workspaceId ? { workspaceId } : {}),
      ...(activeProjectId ? { projectId: activeProjectId } : {}),
      ...(category ? { category } : {}),
      ...(view === "mentions" ? { mention: true } : {}),
    }),
    [workspaceId, activeProjectId, category, view],
  );
  const bulkUnread = view === "mentions" ? (counts?.unreadMentions ?? 0) : (counts?.unread ?? 0);
  const bulkRead =
    view === "mentions"
      ? counts
        ? counts.mentions - counts.unreadMentions
        : 0
      : (counts?.read ?? 0);
  const action = useMutation({
    mutationFn: async (
      request:
        | { kind: "read"; input: NotificationReadInput }
        | { kind: "dismiss"; input: NotificationDismissInput }
        | { kind: "batch"; ids: string[]; read?: boolean; dismiss?: boolean },
    ) => {
      if (request.kind === "read") return api.markNotifications(request.input);
      if (request.kind === "dismiss") return api.dismissNotifications(request.input);
      for (let offset = 0; offset < request.ids.length; offset += 100) {
        const batch = request.ids.slice(offset, offset + 100);
        if (request.dismiss) await api.dismissNotifications({ ids: batch });
        else
          await api.markNotifications({
            ids: batch,
            ...(request.read !== undefined ? { read: request.read } : {}),
          });
      }
      return undefined;
    },
    onSuccess: () => cache.invalidateQueries({ queryKey: api.notificationsKey() }),
  });
  const mutate = action.mutate;
  useLayoutEffect(() => {
    navigation.setOptions(
      nativeHeaderOptions({
        unstable_headerRightItems: (): NativeStackHeaderItem[] => [
          createHeaderAction(
            t("shell.inbox.markAllRead"),
            () => {
              if (!cutoff) return;
              mutate({ kind: "read", input: { scope: bulkScope, cutoff, read: true } });
            },
            { type: "sfSymbol", name: "checkmark.circle" },
            action.isPending || !cutoff || !bulkUnread,
            { identifier: "inbox-read-all" },
          ),
          createHeaderMenu(
            t("ticket.filter.filters"),
            { type: "sfSymbol", name: "line.3.horizontal.decrease" },
            [
              {
                type: "action",
                label: t("shell.settingsNav.section.notifications"),
                onPress: () => navigation.navigate("AccountSettings", { section: "notifications" }),
              },
              ...(["unread", "mentions", "all"] as const).map((value) => ({
                type: "action" as const,
                label: t(`shell.inbox.${value}`),
                state: value === view ? ("on" as const) : ("off" as const),
                onPress: () => setView(value),
              })),
              ...(workspaceProjects.length > 1 || !!activeProjectId
                ? [
                    {
                      type: "action" as const,
                      label: t("shell.inbox.allProjects"),
                      state: !activeProjectId ? ("on" as const) : ("off" as const),
                      onPress: () => setProjectId(undefined),
                    },
                    ...workspaceProjects.map((project) => ({
                      type: "action" as const,
                      label: project.name,
                      state: project.id === activeProjectId ? ("on" as const) : ("off" as const),
                      onPress: () => setProjectId(project.id),
                    })),
                  ]
                : []),
              {
                type: "action" as const,
                label: t("shell.inbox.allCategories"),
                state: !category ? ("on" as const) : ("off" as const),
                onPress: () => setCategory(undefined),
              },
              ...notificationCategories.map((value) => ({
                type: "action" as const,
                label: notificationCategoryLabels[value],
                state: value === category ? ("on" as const) : ("off" as const),
                onPress: () => setCategory(value),
              })),
              {
                type: "action",
                label: t("shell.inbox.clearRead"),
                onPress: () => {
                  if (!cutoff) return;
                  mutate({
                    kind: "dismiss",
                    input: { scope: { ...bulkScope, unread: false }, cutoff },
                  });
                },
                disabled: action.isPending || !cutoff || !bulkRead,
              },
            ],
            { identifier: "inbox-options" },
          ),
        ],
      }),
    );
  }, [
    navigation,
    view,
    activeProjectId,
    category,
    workspaceProjects,
    mutate,
    action.isPending,
    bulkScope,
    cutoff,
    bulkUnread,
    bulkRead,
  ]);
  const target = entries.find((item) => item.id === focused);
  type MobileInboxRow = {
    kind: "single" | "group" | "child";
    id: string;
    entry: NotificationEntry;
    group: InboxTicketGroup;
  };
  const rows = useMemo<MobileInboxRow[]>(
    () =>
      groups.flatMap((group): MobileInboxRow[] =>
        group.entries.length === 1
          ? [{ kind: "single", id: group.entries[0]!.id, entry: group.entries[0]!, group }]
          : [
              { kind: "group", id: group.key, entry: group.primary, group },
              ...(expanded.has(group.key)
                ? group.entries.map((entry): MobileInboxRow => ({
                    kind: "child",
                    id: entry.id,
                    entry,
                    group,
                  }))
                : []),
            ],
      ),
    [groups, expanded],
  );
  const openWithUnread = (
    targetProjectId: string,
    targetTicketId: string,
    anchor: string | undefined,
    markRead: () => void,
    hasUnread: boolean,
  ) => {
    const commentId = anchor?.startsWith("comment-") ? anchor.slice("comment-".length) : undefined;
    if (hasUnread) {
      const resolve = commentId
        ? cache.fetchQuery({
            ...api.query("list_comments", {
              projectId: targetProjectId,
              ticketId: targetTicketId,
              aroundCommentId: commentId,
            }),
            staleTime: 0,
          })
        : cache
            .fetchQuery({
              ...api.query("list_comments", {
                projectId: targetProjectId,
                ticketId: targetTicketId,
                aroundUnread: true,
              }),
              staleTime: 0,
            })
            .then((data) => {
              cache.setQueryData(
                api.query("list_comments", {
                  projectId: targetProjectId,
                  ticketId: targetTicketId,
                  offset: data.offset,
                }).queryKey,
                data,
                { updatedAt: Date.now() },
              );
              return data;
            });
      void resolve.catch(() => undefined).finally(markRead);
    }
    navigation.navigate("Ticket", {
      projectId: targetProjectId,
      ticketId: targetTicketId,
      ...(commentId ? { commentId } : {}),
    });
  };
  return (
    <Screen
      scroll={false}
      scrollInsets
      header={
        <>
          <ErrorNotice error={items.error} background={!!items.data} />
        </>
      }
    >
      <ErrorNotice error={action.error} />
      <List
        data={rows}
        keyExtractor={(row) => row.id}
        onRefresh={() => items.refetch()}
        onEndReached={() => {
          if (items.hasNextPage && !items.isFetchingNextPage) void items.fetchNextPage();
        }}
        ListEmptyComponent={
          items.isPending || projects.isPending ? (
            <Loading />
          ) : (
            <EmptyState
              icon="inbox"
              title={
                view === "unread"
                  ? t("shell.inbox.noUnread")
                  : view === "mentions"
                    ? t("shell.inbox.noMentions")
                    : t("shell.inbox.noNotifications")
              }
            />
          )
        }
        renderItem={({ item: row }) => {
          const entry = row.entry;
          const isGroup = row.kind === "group";
          const unread = isGroup ? row.group.unreadCount > 0 : !entry.readAt;
          const isExpanded = isGroup && expanded.has(row.group.key);
          return (
            <Row
              title={
                row.kind === "child"
                  ? formatEvent(entry.event)
                  : typeof entry.event.data.title === "string"
                    ? entry.event.data.title
                    : formatEvent(entry.event)
              }
              {...(row.kind !== "child" && typeof entry.event.data.key === "string"
                ? { overline: entry.event.data.key }
                : {})}
              {...(isGroup ? { value: formatNumber(row.group.entries.length) } : {})}
              emphasized={unread}
              interaction="action"
              leading={
                <TicketGlyph
                  name={notificationCategorySymbols[entry.category]}
                  color={unread ? color.accent : color.muted}
                />
              }
              accessibilityLabel={t("native.labelValue", {
                label: t(unread ? "shell.inbox.unread" : "native.inbox.read"),
                value: [
                  formatEvent(entry.event, true),
                  ...(isGroup
                    ? [
                        t(isExpanded ? "shell.inbox.hideEvents" : "shell.inbox.showEvents", {
                          count: row.group.entries.length,
                        }),
                      ]
                    : []),
                  formatTimestamp(entry.event.createdAt),
                ].join(" · "),
              })}
              caption={[
                row.kind !== "child" && typeof entry.event.data.title === "string"
                  ? formatEvent(entry.event)
                  : "",
                formatRelativeTime(entry.event.createdAt),
              ]
                .filter(Boolean)
                .join(" · ")}
              onLongPress={() => {
                if (isGroup) {
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (next.has(row.group.key)) next.delete(row.group.key);
                    else next.add(row.group.key);
                    return next;
                  });
                } else {
                  setFocused(entry.id);
                }
              }}
              onPress={() => {
                if (isGroup) {
                  if (row.group.ticketId)
                    openWithUnread(
                      row.group.projectId,
                      row.group.ticketId,
                      commentAnchorOf(row.group.primary.event),
                      () => mutate({ kind: "batch", ids: row.group.unreadIds, read: true }),
                      row.group.unreadIds.length > 0,
                    );
                  else {
                    if (row.group.unreadIds.length)
                      mutate({ kind: "batch", ids: row.group.unreadIds, read: true });
                    setExpanded((current) => {
                      const next = new Set(current);
                      if (next.has(row.group.key)) next.delete(row.group.key);
                      else next.add(row.group.key);
                      return next;
                    });
                  }
                  return;
                }
                if (!row.group.deleted && entry.event.ticketId)
                  openWithUnread(
                    entry.event.projectId,
                    entry.event.ticketId,
                    commentAnchorOf(entry.event),
                    () => mutate({ kind: "read", input: { ids: [entry.id], read: true } }),
                    !entry.readAt,
                  );
                else {
                  if (!entry.readAt)
                    mutate({ kind: "read", input: { ids: [entry.id], read: true } });
                  setFocused(entry.id);
                }
              }}
            />
          );
        }}
      />
      <Sheet title={t("shell.page.inbox")} open={!!target} onClose={() => setFocused(undefined)}>
        {target && (
          <Actions>
            <Button
              title={target.readAt ? t("shell.inbox.markUnread") : t("shell.inbox.markRead")}
              disabled={action.isPending}
              onPress={() => {
                mutate({ kind: "read", input: { ids: [target.id], read: !target.readAt } });
                setFocused(undefined);
              }}
            />
            <Button
              title={t("shell.inbox.dismiss")}
              danger
              disabled={action.isPending}
              onPress={() => {
                mutate({ kind: "dismiss", input: { ids: [target.id] } });
                setFocused(undefined);
              }}
            />
          </Actions>
        )}
      </Sheet>
    </Screen>
  );
}
function NotificationPreferences({ pushAvailable }: { pushAvailable: boolean }) {
  const [reminderOpen, setReminderOpen] = useState(false);
  const color = usePalette();
  const connection = useConnection(),
    { api } = connection,
    identity = useIdentity(),
    cache = useQueryClient(),
    options = api.notificationPreferences();
  const preferences = useQuery(options);
  const update = useMutation({
    mutationFn: api.setNotificationPreferences,
    networkMode: "always",
    retry: false,
    onSuccess: (value) => cache.setQueryData(options.queryKey, value),
  });
  const device = useQuery({
    queryKey: ["device-push", identity.id],
    queryFn: () => devicePushToken(connection, identity.id),
  });
  const registration = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (enabled) {
        await enableDevicePush(connection, identity.id);
        await api.setNotificationPreferences({
          inApp: preferences.data?.inApp ?? true,
          push: true,
        });
      } else await disableDevicePush(connection, identity.id);
    },
    onSuccess: async () => {
      await device.refetch();
      await preferences.refetch();
    },
  });
  return (
    <>
      <ErrorNotice
        error={preferences.error ?? update.error ?? registration.error ?? device.error}
      />
      {preferences.isPending && <Loading />}
      <Section>
        {preferences.data && (
          <Check
            label={t("native.notifications.inApp")}
            checked={update.isPending ? update.variables.inApp : preferences.data.inApp}
            disabled={update.isPending || registration.isPending}
            onChange={(inApp) => {
              if (!update.isPending) update.mutate({ ...preferences.data, inApp });
            }}
          />
        )}
        {pushAvailable && preferences.data && (
          <>
            <Check
              label={t("native.notifications.push")}
              checked={
                update.isPending
                  ? (update.variables.push ?? preferences.data.push)
                  : preferences.data.push
              }
              disabled={update.isPending || registration.isPending}
              onChange={(push) => update.mutate({ inApp: preferences.data?.inApp ?? true, push })}
            />
            {typeof pushProjectId === "string" ? (
              <Button
                title={
                  device.data
                    ? t("native.notifications.disableDevice")
                    : t("native.notifications.enableDevice")
                }
                disabled={registration.isPending || update.isPending || device.isPending}
                onPress={() => registration.mutate(!device.data)}
              />
            ) : (
              <Body muted>{t("native.notifications.unconfigured")}</Body>
            )}
          </>
        )}
      </Section>
      {preferences.data && (
        <>
          <Section title={t("settings.notifications.categories")}>
            {notificationCategories.map((category) => (
              <Check
                key={category}
                label={notificationCategoryLabels[category]}
                accessibilityLabel={t("settings.notifications.categorySwitch", {
                  label: notificationCategoryLabels[category],
                })}
                leading={
                  <TicketGlyph
                    name={notificationCategorySymbols[category]}
                    color={color.muted}
                    size={20}
                  />
                }
                checked={
                  update.isPending
                    ? (update.variables.categories?.[category] ??
                      preferences.data.categories[category])
                    : preferences.data.categories[category]
                }
                disabled={update.isPending}
                onChange={(enabled) =>
                  update.mutate({
                    inApp: preferences.data?.inApp ?? true,
                    categories: { [category]: enabled },
                  })
                }
              />
            ))}
          </Section>
          <Section>
            <Row
              title={t("settings.notifications.reminder")}
              leading={<TicketGlyph name="clock" color={color.muted} size={20} />}
              caption={formatNumber(preferences.data.reminderLead.amount, {
                style: "unit",
                unit: preferences.data.reminderLead.unit.slice(0, -1),
                unitDisplay: "long",
              })}
              onPress={() => setReminderOpen(true)}
            />
          </Section>
          <Sheet
            title={t("settings.notifications.reminder")}
            open={reminderOpen}
            onClose={() => {
              if (!update.isPending) setReminderOpen(false);
            }}
          >
            <ReminderPreference
              initial={preferences.data.reminderLead}
              onSave={async (reminderLead) => {
                await update.mutateAsync({ inApp: preferences.data?.inApp ?? true, reminderLead });
                setReminderOpen(false);
              }}
            />
          </Sheet>
        </>
      )}
    </>
  );
}
function ReminderPreference({
  initial,
  onSave,
}: {
  initial: { amount: number; unit: (typeof reminderUnits)[number] };
  onSave: (value: { amount: number; unit: (typeof reminderUnits)[number] }) => Promise<void>;
}) {
  const [amount, setAmount] = useState(String(initial.amount)),
    [unit, setUnit] = useState(initial.unit),
    [pending, setPending] = useState(false),
    [error, setError] = useState<unknown>();
  return (
    <>
      <Section>
        <Field
          label={t("settings.notifications.reminderAmount")}
          value={amount}
          onChangeText={setAmount}
          keyboardType="number-pad"
        />
        <Choice
          label={t("settings.notifications.reminderUnit")}
          value={unit}
          options={reminderUnits.map((value) => ({
            value,
            label: t(`settings.notifications.unit.${value}`),
          }))}
          onChange={(value) => setUnit(reminderUnitSchema.parse(value))}
        />
      </Section>
      <ErrorNotice error={error} />
      <Button
        title={t("common.action.save")}
        primary
        disabled={!/^\d+$/.test(amount) || Number(amount) < 1 || Number(amount) > 999 || pending}
        onPress={() => {
          setPending(true);
          void onSave({ amount: Number(amount), unit })
            .catch(setError)
            .finally(() => setPending(false));
        }}
      />
    </>
  );
}
// The directory and adaptive Settings sidebar render the same destinations.
export function SettingsNavigation({ sidebar = false }: { sidebar?: boolean }) {
  const identity = useIdentity(),
    workspace = useWorkspace(),
    projects = useProjects(),
    color = usePalette(),
    navigation = useNavigation<NativeStackNavigationProp<Routes>>(),
    route = useRoute<RouteProp<Routes>>();
  const { currentProjectId } = useProjectNavigation();
  const [projectChoice, setProjectChoice] = useState<string>();
  const selectedProjectId = projects.data?.find(
    (project) => project.id === (projectChoice ?? currentProjectId),
  )?.id;
  const params = route.params;
  const section = params && "section" in params ? params.section : undefined;
  const projectId = params && "projectId" in params ? params.projectId : selectedProjectId;
  const workspaceId = params && "workspaceId" in params ? params.workspaceId : undefined;
  const access = useProjectAccess(projectId ?? currentProjectId ?? "");
  const projectOptions = projectSettingsSections(access);
  function sections(
    values: readonly SettingsSection[],
    active: string | undefined,
    onSelect: (value: SettingsSection) => void,
    parent?: string,
  ) {
    return values.map((value) => (
      <Row
        key={value}
        title={settingsSectionLabel(value)}
        {...(parent
          ? {
              accessibilityLabel: t("settings.layout.nested", {
                parent,
                child: settingsSectionLabel(value),
              }),
            }
          : {})}
        leading={<TicketGlyph name={settingsSectionSymbols[value]} color={color.muted} />}
        active={value === active}
        sidebar={sidebar}
        interaction={sidebar ? "action" : "navigate"}
        onPress={() => onSelect(value)}
      />
    ));
  }
  const accountNavigation = (
    <>
      <Section>
        <Row
          title={identity.name}
          leading={
            <UserAvatar name={identity.name} image={identity.image} size={sidebar ? 44 : 36} />
          }
          caption={identity.email}
          active={route.name === "AccountSettings" && section === "account"}
          sidebar={sidebar}
          emphasized
          onPress={() => navigation.navigate("AccountSettings", { section: "account" })}
        />
      </Section>
      <Section title={t("shell.settingsNav.account")}>
        {sections(
          accountSections.filter((value) => value !== "account"),
          route.name === "AccountSettings" ? section : undefined,
          (value) => navigation.navigate("AccountSettings", { section: value }),
        )}
      </Section>
    </>
  );
  const workspaceNavigation = (
    <>
      {workspace.active && (
        <Section
          title={
            workspaceId
              ? (workspace.workspaces.find((space) => space.id === workspaceId)?.name ??
                t("shell.workspace.settings"))
              : workspace.active.name
          }
        >
          {sections(
            workspaceSections,
            route.name === "WorkspaceSettings" ? (section ?? workspaceSections[0]) : undefined,
            (value) =>
              navigation.navigate("WorkspaceSettings", {
                workspaceId: workspaceId ?? workspace.active?.id ?? "",
                section: value,
              }),
            t("shell.workspace.settings"),
          )}
        </Section>
      )}
    </>
  );
  const projectNavigation = (
    <>
      <Section title={t("shell.page.projects")}>
        <Choice
          label={t("shell.settingsNav.projectSettings")}
          value={
            projects.data?.some((project) => project.id === (projectId ?? currentProjectId))
              ? (projectId ?? currentProjectId ?? "")
              : ""
          }
          emptyLabel={t("ticket.tagInput.choose", { label: t("ticket.project.label") })}
          options={(projects.data ?? []).map((project) => ({
            value: project.id,
            label: project.name,
            leading: <ProjectIcon project={project} size={20} />,
          }))}
          onChange={(chosenProjectId) => {
            setProjectChoice(chosenProjectId);
            if (sidebar) navigation.navigate("ProjectSettings", { projectId: chosenProjectId });
          }}
        />
        {projectId &&
          sections(
            projectOptions,
            route.name === "ProjectSettings" ? (section ?? projectOptions[0]) : undefined,
            (value) =>
              navigation.navigate("ProjectSettings", {
                projectId,
                section: value,
              }),
            t("shell.settingsNav.projectSettings"),
          )}
      </Section>
    </>
  );
  const adminNavigation = (
    <>
      {identity.admin && (
        <Section title={t("shell.settingsNav.administration")}>
          {sections(
            adminSections,
            route.name === "Administration" ? (section ?? adminSections[0]) : undefined,
            (value) => navigation.navigate("Administration", { section: value }),
            t("shell.settingsNav.administration"),
          )}
        </Section>
      )}
    </>
  );
  return (
    <>
      {accountNavigation}
      {workspaceNavigation}
      {projectNavigation}
      {adminNavigation}
    </>
  );
}

// Only the detail stack owns native bars; the persistent sidebar is outside its controller.
export function SettingsLayout({ children }: { children: ReactNode }) {
  const navigation = useNavigation();
  const sidebar = useContext(SettingsSidebarVisible);
  useLayoutEffect(() => {
    navigation.setOptions({ headerBackVisible: !sidebar });
  }, [navigation, sidebar]);
  return <ManualScrollInsets value>{children}</ManualScrollInsets>;
}

export function Settings({
  onDisconnect,
  section,
}: {
  onDisconnect: () => Promise<void>;
  section?: string;
}) {
  const connection = useConnection(),
    { api, auth, baseUrl } = connection,
    identity = useIdentity(),
    navigation = useNavigation();
  const activeSection = accountSections.find((value) => value === section);
  const sidebar = useContext(SettingsSidebarVisible);
  useLayoutEffect(() => {
    navigation.setOptions({
      // The first settings screen names itself in its content, like every tab.
      title: activeSection ? settingsSectionLabel(activeSection) : "",
    });
  }, [navigation, activeSection]);
  const [current, setCurrent] = useState(""),
    [next, setNext] = useState(""),
    [confirm, setConfirm] = useState(""),
    [error, setError] = useState<unknown>(),
    [pending, setPending] = useState(false),
    [message, setMessage] = useState(""),
    [language, setLanguage] = useState<LocalePreference>("system");
  useEffect(() => {
    let mounted = true;
    void savedLocalePreference().then((value) => {
      if (mounted) setLanguage(value);
    });
    return () => {
      mounted = false;
    };
  }, []);
  const info = useQuery({
    queryKey: ["info", baseUrl],
    queryFn: () => api.request("/api/v1/info", infoSchema),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    enabled: activeSection === "account",
    queryFn: async () => {
      const result = await auth.listAccounts();
      if (result.error) throw new Error(result.error.message);
      return result.data;
    },
  });
  async function logout(disconnect = false) {
    setError(undefined);
    setPending(true);
    try {
      await identity.clearPrivateData();
      const result = await auth.signOut();
      if (result.error) throw new Error(result.error.message);
      await forgetDevicePush(connection, identity.id);
      if (disconnect) await onDisconnect();
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }
  async function changePassword() {
    setError(undefined);
    setPending(true);
    try {
      if (next !== confirm) throw new Error(t("settings.account.passwordMismatch"));
      const result = await auth.changePassword({
        currentPassword: current,
        newPassword: next,
        revokeOtherSessions: true,
      });
      if (result.error) throw new Error(result.error.message);
      setCurrent("");
      setNext("");
      setConfirm("");
      setMessage(t("native.settings.password.updated"));
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }
  if (!activeSection)
    return (
      <Screen>
        {sidebar ? (
          <EmptyState
            icon="settings-2"
            title={t("ticket.tagInput.choose", { label: t("settings.layout.section") })}
          />
        ) : (
          <SettingsNavigation />
        )}
        <Section title={baseUrl}>
          {startupDiagnosticsEnabled && (
            <Button
              title={t("native.detail.share")}
              onPress={() => {
                void shareStartupDiagnostics().catch(setError);
              }}
            />
          )}
          <Button
            title={t("native.settings.signOut.action")}
            disabled={pending}
            onPress={() =>
              Alert.alert(
                t("native.settings.signOut.title"),
                t("native.settings.signOut.message"),
                [
                  { text: t("common.action.cancel"), style: "cancel" },
                  {
                    text: t("native.settings.signOut.action"),
                    onPress: () => {
                      void logout();
                    },
                  },
                ],
              )
            }
          />
          <Button
            title={t("native.server.change")}
            disabled={pending}
            onPress={() =>
              Alert.alert(
                t("native.settings.changeServer.title"),
                t("native.settings.changeServer.message"),
                [
                  { text: t("common.action.cancel"), style: "cancel" },
                  {
                    text: t("native.server.change"),
                    onPress: () => {
                      void logout(true);
                    },
                  },
                ],
              )
            }
          />
          <ErrorNotice error={error} />
        </Section>
      </Screen>
    );
  return (
    <Screen form={activeSection === "account"}>
      <ErrorNotice error={error} />
      {message && <Body>{message}</Body>}
      {activeSection === "account" && (
        <>
          <ProfileSettings onDeleted={() => logout()} />
          <Section title={t("native.settings.password.title")}>
            <Field
              label={t("native.settings.password.current")}
              value={current}
              onChangeText={setCurrent}
              secureTextEntry
              autoComplete="current-password"
            />
            <Field
              label={t("native.settings.password.new")}
              value={next}
              onChangeText={setNext}
              secureTextEntry
              autoComplete="new-password"
            />
            <Field
              label={t("settings.account.confirmPassword")}
              value={confirm}
              onChangeText={setConfirm}
              secureTextEntry
              autoComplete="new-password"
            />
            <Button
              title={t("native.settings.password.change")}
              disabled={pending || !current || next.length < 12 || next !== confirm}
              onPress={() => {
                void changePassword();
              }}
            />
          </Section>
          {info.data?.providers.map((provider) => (
            <Section key={provider.id} title={provider.name}>
              {accounts.data?.some((account) => account.providerId === provider.id) ? (
                <Body>{t("native.settings.oidc.linked")}</Body>
              ) : (
                <Button
                  title={t("native.settings.oidc.link", { provider: provider.name })}
                  onPress={() => {
                    void auth
                      .linkSocial({ provider: provider.id, callbackURL: "kanvil://auth/callback" })
                      .then(async (result) => {
                        if (result.error) throw new Error(result.error.message);
                        await accounts.refetch();
                      })
                      .catch(setError);
                  }}
                />
              )}
              <ErrorNotice error={accounts.error} />
            </Section>
          ))}
        </>
      )}
      {activeSection === "appearance" && <AppearanceSettings />}
      {activeSection === "preferences" && (
        <Section>
          <Choice
            label={t("common.language.label")}
            value={language}
            options={[
              { value: "system", label: t("common.language.system") },
              ...locales.map((locale) => ({ value: locale, label: localeDetails[locale].name })),
            ]}
            onChange={(value) => {
              const choice = localePreference.parse(value);
              setLanguage(choice);
              setError(undefined);
              void setLocalePreference(choice).catch(setError);
            }}
          />
        </Section>
      )}
      {activeSection === "credentials" && <CredentialsSettings />}
      {activeSection === "notifications" && (
        <>
          <NotificationPreferences pushAvailable={info.data?.push ?? false} />
          <DeliverySettings />
        </>
      )}
    </Screen>
  );
}
