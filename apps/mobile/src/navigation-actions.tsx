import type {
  NativeStackHeaderItemButton,
  NativeStackHeaderItemMenu,
  NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import { Button, type ColorValue } from "react-native";
import { useCallback, useMemo } from "react";
import { useAllProjects, useWorkspace } from "./data.tsx";
import { useProjectNavigation } from "./navigation.ts";
import { t } from "@kanvil/contracts/i18n";

export type HeaderAction = Pick<NativeStackHeaderItemButton, "onPress" | "disabled"> & {
  title: string;
};
export function HeaderButton({
  action,
  color,
}: {
  action: HeaderAction | undefined;
  color: ColorValue;
}) {
  return action ? (
    <Button
      title={action.title}
      onPress={action.onPress}
      disabled={action.disabled}
      color={color}
    />
  ) : null;
}
export function createHeaderFallback(action: HeaderAction | undefined, color: ColorValue) {
  return function HeaderFallback() {
    return <HeaderButton action={action} color={color} />;
  };
}

// System bar items can move into Duo's rail; custom React header views cannot.
export function createHeaderAction(
  title: string,
  onPress: () => void,
  icon: NativeStackHeaderItemButton["icon"],
  disabled = false,
  policy: Pick<NativeStackHeaderItemButton, "identifier" | "variant" | "sharesBackground"> = {},
): NativeStackHeaderItemButton {
  return {
    type: "button",
    label: title,
    accessibilityLabel: title,
    ...(icon ? { icon } : {}),
    onPress,
    disabled,
    identifier: `action:${icon?.type === "sfSymbol" ? icon.name : title}`,
    visibilityPriority: "high",
    sharesBackground: false,
    ...policy,
  };
}

export function sidebarHeaderItem(onPress: () => void) {
  return createHeaderAction(
    t("shell.action.sidebar"),
    onPress,
    { type: "sfSymbol", name: "sidebar.left" },
    false,
    { identifier: "sidebar-toggle" },
  );
}

export function paneNavigationOptions(
  minimize: boolean,
  allowBack = false,
): Pick<NativeStackNavigationOptions, "headerMinimizationEnabled" | "gestureEnabled"> {
  return { headerMinimizationEnabled: minimize, gestureEnabled: allowBack };
}

// Every rail item is high priority: UIKit then never moves one into an overflow of its own, so a
// screen shows the same rail each time and the tab bar is what gives way on an open iPhone Duo.
export function createHeaderMenu(
  title: string,
  icon: NonNullable<NativeStackHeaderItemMenu["icon"]>,
  items: NativeStackHeaderItemMenu["menu"]["items"],
  policy: Pick<NativeStackHeaderItemMenu, "identifier" | "badge"> = {},
): NativeStackHeaderItemMenu {
  return {
    type: "menu",
    label: title,
    accessibilityLabel: title,
    identifier: `menu:${icon.type === "sfSymbol" ? icon.name : title}`,
    icon,
    menu: { items },
    sharesBackground: true,
    visibilityPriority: "high",
    ...policy,
  };
}

// A screen's remaining actions sit behind one ellipsis, the last item of its rail.
export function moreHeaderMenu(
  title: string,
  items: NativeStackHeaderItemMenu["menu"]["items"],
  identifier: string,
  // Beside a list's own ellipsis, a split ticket's menu takes the ticket symbol.
  symbol: "ellipsis" | "ticket" = "ellipsis",
) {
  return createHeaderMenu(title, { type: "sfSymbol", name: symbol }, items, { identifier });
}

// Route placeholders and loaded ticket panes use the same native item identities.
export function ticketHeaderItems(
  edit: HeaderAction | undefined,
  more: NativeStackHeaderItemMenu["menu"]["items"],
  split = false,
) {
  return [
    ...(edit
      ? [
          createHeaderAction(
            edit.title,
            edit.onPress,
            { type: "sfSymbol", name: "square.and.pencil" },
            edit.disabled,
            { identifier: "ticket-edit" },
          ),
        ]
      : []),
    moreHeaderMenu(
      t("ticket.selection.more"),
      more,
      "ticket-actions",
      split ? "ticket" : "ellipsis",
    ),
  ];
}

// Every list narrows through this one control: its popup holds the search and the pickers, and
// the badge counts what is narrowing the list.
export function filterHeaderItem(onPress: () => void, active = 0): NativeStackHeaderItemButton {
  return {
    ...createHeaderAction(
      t("ticket.filter.filters"),
      onPress,
      { type: "sfSymbol", name: "line.3.horizontal.decrease" },
      false,
      { identifier: "list-filter" },
    ),
    ...(active ? { badge: { value: active } } : {}),
  };
}

// A tab's first screen switches workspace from one menu. Only Projects, which lists what a
// workspace holds, also manages it and so shows the menu when there is a single workspace.
export function useWorkspaceHeaderItems(manage: boolean) {
  const { active, workspaces } = useWorkspace();
  const { selectWorkspace, workspaceSettings, createWorkspace } = useProjectNavigation();
  return useCallback(
    () =>
      !manage && workspaces.length < 2
        ? []
        : [
            createHeaderMenu(
              t("shell.workspace.switch"),
              { type: "sfSymbol", name: "building.2" },
              [
                {
                  type: "submenu",
                  label: "",
                  inline: true,
                  items: workspaces.map((space) => ({
                    type: "action" as const,
                    label: space.name,
                    state: space.id === active?.id ? ("on" as const) : ("off" as const),
                    onPress: () => selectWorkspace(space.id),
                  })),
                },
                ...(manage
                  ? [
                      ...(active
                        ? [
                            {
                              type: "action" as const,
                              label: t("shell.workspace.settings"),
                              icon: { type: "sfSymbol" as const, name: "gearshape" as const },
                              onPress: () => workspaceSettings(active.id),
                            },
                          ]
                        : []),
                      {
                        type: "action" as const,
                        label: t("shell.workspace.new"),
                        icon: { type: "sfSymbol" as const, name: "plus" as const },
                        onPress: createWorkspace,
                      },
                    ]
                  : []),
              ],
              { identifier: "workspace" },
            ),
          ],
    [manage, workspaces, active, selectWorkspace, workspaceSettings, createWorkspace],
  );
}

// The project tab stays on one project. This menu is the way to another: the workspace's
// projects, the full list, and the other workspaces.
export function useProjectSwitchItems() {
  const { active, workspaces } = useWorkspace(),
    all = useAllProjects().data;
  const { currentProjectId, selectProject, selectWorkspace, showProjects } = useProjectNavigation();
  const projects = useMemo(
    () =>
      (all ?? [])
        .filter((project) => project.workspaceId === active?.id && !project.archivedAt)
        .slice(0, 12),
    [all, active?.id],
  );
  return useCallback(
    () => [
      createHeaderMenu(
        t("native.navigation.switchProject"),
        { type: "sfSymbol", name: "square.stack.3d.up" },
        [
          {
            type: "submenu",
            label: "",
            inline: true,
            items: projects.map((project) => ({
              type: "action" as const,
              label: project.name,
              state: project.id === currentProjectId ? ("on" as const) : ("off" as const),
              onPress: () => selectProject(project.id),
            })),
          },
          {
            type: "action",
            label: t("shell.page.projects"),
            icon: { type: "sfSymbol", name: "folder" },
            onPress: showProjects,
          },
          ...(workspaces.length > 1
            ? [
                {
                  type: "submenu" as const,
                  label: t("shell.workspace.switch"),
                  icon: { type: "sfSymbol" as const, name: "building.2" as const },
                  items: workspaces.map((space) => ({
                    type: "action" as const,
                    label: space.name,
                    state: space.id === active?.id ? ("on" as const) : ("off" as const),
                    onPress: () => selectWorkspace(space.id),
                  })),
                },
              ]
            : []),
        ],
        { identifier: "project-switch" },
      ),
    ],
    [
      projects,
      workspaces,
      active?.id,
      currentProjectId,
      selectProject,
      selectWorkspace,
      showProjects,
    ],
  );
}
