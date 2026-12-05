import { createHeaderAction, filterHeaderItem } from "./navigation-actions.tsx";
import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { useLayoutEffect, useState } from "react";
import { useNavigation } from "@react-navigation/native";
import { capabilitiesOf, type Output } from "@kanvil/contracts";
import { useProjectNavigation } from "./navigation.ts";
import { ProjectIcon } from "./project-icon.tsx";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import { useProjects, useWorkspace, useOperation, useIdentity } from "./data.tsx";
import {
  nativeHeaderOptions,
  Body,
  Button,
  Check,
  Choice,
  ContextBar,
  Sheet,
  ErrorNotice,
  EmptyState,
  Field,
  Loading,
  List,
  Row,
  Screen,
  RemovableSummary,
} from "./ui.tsx";

export function Projects() {
  const projectNavigation = useProjectNavigation();
  const navigation = useNavigation();
  const [includeArchived, setIncludeArchived] = useState(false),
    [query, setQuery] = useState(""),
    [filtering, setFiltering] = useState(false);
  const projects = useProjects(includeArchived),
    workspace = useWorkspace();
  const [creating, setCreating] = useState<string>();
  const identity = useIdentity();
  const canCreate =
    !!workspace.active &&
    (identity.admin || capabilitiesOf(workspace.active).includes("ticket.write"));
  const narrowed = (query.trim() ? 1 : 0) + (includeArchived ? 1 : 0);
  useLayoutEffect(() => {
    navigation.setOptions(
      nativeHeaderOptions({
        unstable_headerRightItems: (): NativeStackHeaderItem[] => [
          ...(canCreate
            ? [
                createHeaderAction(
                  t("native.projects.new"),
                  () => setCreating(workspace.active?.id),
                  { type: "sfSymbol", name: "plus" },
                  false,
                  { identifier: "project-create" },
                ),
              ]
            : []),
          filterHeaderItem(() => setFiltering(true), narrowed),
        ],
      }),
    );
  }, [navigation, canCreate, workspace.active, narrowed]);
  const filtered = (projects.data ?? []).filter((project) =>
    `${project.name} ${project.key}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  return (
    <Screen
      scroll={false}
      scrollInsets
      header={
        <>
          {narrowed > 0 && (
            <ContextBar>
              <RemovableSummary
                label={t("shell.app.clearSearch")}
                value={query}
                onClear={() => setQuery("")}
              />
              {includeArchived && (
                <RemovableSummary
                  icon="archive-outline"
                  label={t("ticket.filter.clear")}
                  value={t("shell.app.archivedProjects")}
                  onClear={() => setIncludeArchived(false)}
                />
              )}
            </ContextBar>
          )}
          <ErrorNotice error={projects.error} background={!!projects.data} />
        </>
      }
    >
      <List
        data={filtered}
        keyExtractor={(project) => project.id}
        onRefresh={() => projects.refetch()}
        ListEmptyComponent={
          projects.isPending ? (
            <Loading />
          ) : (
            <EmptyState
              icon="folder-open"
              title={t(query.trim() ? "shell.app.noMatchingProjects" : "native.projects.empty")}
            />
          )
        }
        renderItem={({ item }) => (
          <ProjectRow project={item} onPress={() => projectNavigation.selectProject(item.id)} />
        )}
      />
      <Sheet
        title={t("ticket.filter.filters")}
        open={filtering}
        onClose={() => setFiltering(false)}
      >
        <Field
          variant="search"
          label={t("shell.app.searchProjects")}
          value={query}
          onChangeText={setQuery}
        />
        <Check
          label={t("shell.app.archivedProjects")}
          checked={includeArchived}
          onChange={setIncludeArchived}
        />
      </Sheet>
      {creating && (
        <ProjectAction
          workspaceId={creating}
          onClose={() => setCreating(undefined)}
          onCreated={projectNavigation.selectProject}
        />
      )}
    </Screen>
  );
}
// A project wherever it is listed: its icon and name, its key beneath, open tickets at the end.
export function ProjectRow({
  project,
  onPress,
}: {
  project: Output<"list_projects">[number];
  onPress: () => void;
}) {
  const scope = useProjectNavigation();
  return (
    <Row
      title={project.name}
      caption={project.archivedAt ? `${project.key} · ${t("shell.app.archived")}` : project.key}
      accessibilityLabel={`${project.name}, ${project.key}, ${t("ticket.list.count", { count: project.openTickets })}`}
      onLongPress={() => scope.selectProject(project.id, true)}
      leading={<ProjectIcon project={project} size={30} />}
      trailing={
        <Body muted small>
          {formatNumber(project.openTickets)}
        </Body>
      }
      onPress={onPress}
    />
  );
}
export { Tickets } from "./ticket-list.tsx";

function ProjectAction({
  workspaceId,
  onClose,
  onCreated,
}: {
  workspaceId: string;
  onClose: () => void;
  onCreated: (projectId: string) => void;
}) {
  const [name, setName] = useState(""),
    [key, setKey] = useState(""),
    [description, setDescription] = useState(""),
    [visibility, setVisibility] = useState<"private" | "workspace">("private");
  const create = useOperation("create_project");
  return (
    <>
      <Sheet title={t("native.projects.new")} open onClose={onClose}>
        <Field
          label={t("native.projects.name")}
          value={name}
          onChangeText={setName}
          maxLength={120}
        />
        <Field
          label={t("native.projects.prefix")}
          value={key}
          onChangeText={(value) => setKey(value.toUpperCase())}
          autoCapitalize="characters"
          autoCorrect={false}
          maxLength={10}
        />
        <Field
          label={t("native.projects.description")}
          value={description}
          onChangeText={setDescription}
          multiline
          maxLength={5000}
        />
        <ErrorNotice error={create.error} />
        <Choice
          label={t("settings.project.access")}
          value={visibility}
          options={(["private", "workspace"] as const).map((value) => ({
            value,
            label: t(`settings.project.visibility.${value}`),
          }))}
          onChange={(value) => setVisibility(value === "workspace" ? "workspace" : "private")}
        />
        <Button
          title={t("native.projects.create")}
          disabled={create.isPending || !name.trim() || key.length < 2}
          primary
          onPress={() => {
            void create
              .mutateAsync({ workspaceId, name, key, description, visibility })
              .then((project) => {
                onClose();
                setName("");
                setKey("");
                setDescription("");
                onCreated(project.id);
              })
              .catch(() => {});
          }}
        />
      </Sheet>
    </>
  );
}
