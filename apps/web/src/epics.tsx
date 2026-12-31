import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useNavigate, useRouterState } from "@tanstack/react-router";
import { Archive, ArrowLeft, Layers, Pencil, Plus } from "lucide-react";
import {
  filterFieldLabels,
  filterList,
  type Epic,
  type Input,
  type TicketListRow,
} from "@kanvil/contracts";
import { formatList, formatNumber, t } from "@kanvil/contracts/i18n";
import { api, useOperation, useWorkspaceAccess } from "./data.tsx";
import { Discussion } from "./discussion.tsx";
import { submitOnModEnter } from "./forms.ts";
import { MarkdownField } from "./components/markdown-field.tsx";
import { usePreviewCollection, useTicketPreview } from "./components/ticket-preview.tsx";
import { TicketLink } from "./components/ticket-link.tsx";
import {
  FilterChip,
  FilterChips,
  FilterPicker,
  FilterPopover,
} from "./components/filter-controls.tsx";
import { ProjectLabelProvider } from "./components/project-label-provider.tsx";
import { TagInput } from "./components/tag-input.tsx";
import { TicketTag, TicketTags } from "./components/ticket-tags.tsx";
import type { EpicSearch } from "./search.ts";
import {
  PropertyValue,
  TagsProperty,
  TicketProperty,
  parseStatus,
  statusValue,
  useWorkspaceEpics,
} from "./components/ticket-property.tsx";
import {
  EmptyState,
  ErrorNotice,
  FormActions,
  IconButton,
  Input as TextInput,
  Loading,
  Markdown,
  Modal,
  PageHeader,
  SectionHeading,
  TicketUnreadBadge,
  reportError,
} from "./ui.tsx";
import { Switch } from "@/components/ui/switch";

// TicketDetail owns project workflows and claims. Epics use workspace authorization and reuse
// its property, Markdown, discussion and ticket-reference components instead of fabricating a ticket.
// An Epic takes only its workspace's labels, so its pages read their colors and choices from there.
const useWorkspaceLabels = (workspaceId: string) =>
  useQuery({ ...api.query("list_workspace_labels", { workspaceId }), enabled: !!workspaceId });
function WorkspaceLabels({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  const labels = useWorkspaceLabels(workspaceId);
  return (
    <ProjectLabelProvider projectId={undefined} labels={labels.data ?? []}>
      {children}
    </ProjectLabelProvider>
  );
}
export function Epics({
  search,
  onSearch,
}: {
  search: EpicSearch;
  onSearch: (search: EpicSearch) => void;
}) {
  const { workspaceId = "" } = useParams({ strict: false });
  const epics = useWorkspaceEpics(workspaceId);
  const access = useWorkspaceAccess(workspaceId);
  const labels = useWorkspaceLabels(workspaceId);
  const [creating, setCreating] = useState(false),
    [filtersOpen, setFiltersOpen] = useState(false);
  const chosenLabels = filterList(search.label),
    chosenProjects = filterList(search.project),
    active = [chosenLabels, chosenProjects].filter((values) => values.length).length;
  const shown = (epics.data ?? []).filter(
    (epic) =>
      (!chosenLabels.length || epic.labels.some((label) => chosenLabels.includes(label))) &&
      (!chosenProjects.length || epic.projects.some(({ id }) => chosenProjects.includes(id))),
  );
  const projects = [
    ...new Map(
      (epics.data ?? []).flatMap((epic) =>
        epic.projects.map(({ id, name }) => [id, name] as const),
      ),
    ),
  ].map(([value, text]) => ({ value, text }));
  const setLabels = (values: string[]) =>
      onSearch({ ...search, label: values.length ? values : undefined }),
    setProjects = (values: string[]) =>
      onSearch({ ...search, project: values.length ? values : undefined }),
    clear = () => onSearch({ ...search, label: undefined, project: undefined });
  return (
    <WorkspaceLabels workspaceId={workspaceId}>
      <PageHeader title={t("settings.lifecycle.row.epics")}>
        <FilterPopover
          active={active}
          open={filtersOpen}
          onOpenChange={setFiltersOpen}
          onReset={clear}
        >
          <div className="grid grid-cols-1">
            <FilterPicker
              label={filterFieldLabels.label}
              anyText={t("ticket.filter.anyValue.label")}
              searchText={t("ticket.filter.searchValues.label")}
              included={chosenLabels}
              choices={(labels.data ?? []).map(({ name }) => ({
                value: name,
                text: name,
                node: <TicketTag tag={name} className="h-auto max-w-full" />,
              }))}
              onChange={(_operator, values) => setLabels(values)}
              loading={labels.isPending}
              error={labels.error}
            />
            <FilterPicker
              label={t("ticket.project.label")}
              anyText={t("shell.inbox.allProjects")}
              searchText={t("ticket.project.search")}
              included={chosenProjects}
              choices={projects}
              onChange={(_operator, values) => setProjects(values)}
              loading={epics.isPending}
            />
          </div>
        </FilterPopover>
        {access.canWrite && (
          <IconButton label={t("detail.epic.create")} onClick={() => setCreating(true)}>
            <Plus />
          </IconButton>
        )}
      </PageHeader>
      {active > 0 && (
        <FilterChips label={t("ticket.filter.filters")} onClear={clear}>
          {chosenLabels.length > 0 && (
            <FilterChip onRemove={() => setLabels([])}>
              {t("ticket.filter.chipAny", { field: filterFieldLabels.label })}{" "}
              {chosenLabels.map((label) => (
                <TicketTag key={label} tag={label} />
              ))}
            </FilterChip>
          )}
          {chosenProjects.length > 0 && (
            <FilterChip onRemove={() => setProjects([])}>
              {t("ticket.filter.projectChip", {
                name: formatList(
                  chosenProjects.map(
                    (id) =>
                      projects.find((project) => project.value === id)?.text ??
                      t("ticket.filter.unknownProject"),
                  ),
                ),
              })}
            </FilterChip>
          )}
        </FilterChips>
      )}
      <ErrorNotice error={epics.error} />
      {epics.isPending ? (
        <Loading />
      ) : shown.length ? (
        <ul className="m-0 list-none divide-y border-y p-0">
          {shown.map((epic) => (
            <li key={epic.id} className="flex items-start gap-3 py-3">
              <PropertyValue property="status" value={epic.status} projectId="" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-3">
                  <Link
                    to="/workspaces/$workspaceId/epics/$epicId"
                    params={{ workspaceId, epicId: epic.id }}
                    className="min-w-0 flex-1 font-medium wrap-anywhere hover:text-primary"
                  >
                    {epic.title}
                  </Link>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {t("detail.epic.progress", {
                      closed: epic.closedTickets,
                      total: epic.openTickets + epic.closedTickets,
                    })}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 not-empty:mt-1.5">
                  {epic.projects.length > 0 && (
                    <span
                      dir="auto"
                      className="min-w-0 text-xs wrap-anywhere text-muted-foreground"
                    >
                      {formatList(epic.projects.map((project) => project.name))}
                    </span>
                  )}
                  <TicketTags
                    tags={epic.labels}
                    label={t("ticket.tags.labels")}
                    variant="secondary"
                  />
                  {epic.archived && (
                    <span className="text-xs text-muted-foreground">
                      {t("detail.page.archived")}
                    </span>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        !epics.error && (
          <EmptyState
            title={active ? t("detail.epic.noMatches") : t("detail.epic.empty")}
            icon={Layers}
          />
        )
      )}
      {creating && <EpicEditor workspaceId={workspaceId} onClose={() => setCreating(false)} />}
    </WorkspaceLabels>
  );
}

export function EpicDetail() {
  const { workspaceId = "", epicId = "" } = useParams({ strict: false });
  const result = useQuery(api.query("get_epic", { workspaceId, epicId }));
  const access = useWorkspaceAccess(workspaceId),
    update = useOperation("update_epic");
  const [editing, setEditing] = useState(false);
  const collection = api.ticketRows("list_epic_tickets", { workspaceId, epicId, limit: 100 });
  const members = useQuery({
    ...collection,
    queryFn: async ({ signal }) => {
      const items: TicketListRow[] = [];
      let first = await collection.page(collection.initialPageParam, signal);
      items.push(...first.items);
      const { restrictedCount } = first;
      while (items.length < first.total) {
        const page = await collection.page(
          collection.collectionPosition(items.length, first),
          signal,
        );
        if (!page.items.length) break;
        if (page.continuations) first = page;
        items.push(...page.items);
      }
      return { items, restrictedCount };
    },
  });
  const preview = useTicketPreview();
  const anchor = useRouterState({
    select: (state) => (state.location.search.peek ? "" : state.location.hash),
  });
  usePreviewCollection(
    members.data?.items.map((ticket) => ticket.id) ?? [],
    (id) => {
      const ticket = members.data?.items.find((row) => row.id === id);
      if (ticket) preview?.open({ projectId: ticket.projectId, ticketId: ticket.id });
    },
    (id) => document.getElementById(`epic-ticket-${id}`)?.querySelector<HTMLElement>("a") ?? null,
  );
  // A realtime refresh can replace the refetch that the inline save awaited. Keep
  // the confirmed fields and version while the detail query catches up with the save.
  const epic =
    result.data && update.data?.id === result.data.id && update.data.version > result.data.version
      ? { ...result.data, ...update.data }
      : result.data;
  const change = (
    fields: Omit<Input<"update_epic">, "workspaceId" | "epicId" | "expectedVersion" | "requestId">,
  ) => {
    if (epic)
      void update
        .mutateAsync({ workspaceId, epicId, expectedVersion: epic.version, ...fields })
        .catch(reportError);
  };
  if (result.isPending) return <Loading />;
  if (!epic) return <ErrorNotice error={result.error} />;
  return (
    <WorkspaceLabels workspaceId={workspaceId}>
      <PageHeader title={epic.title}>
        <IconButton
          label={t("settings.lifecycle.row.epics")}
          render={<Link to="/workspaces/$workspaceId/epics" params={{ workspaceId }} />}
        >
          <ArrowLeft />
        </IconButton>
        {access.canWrite && (
          <>
            <IconButton
              label={t("detail.epic.edit")}
              disabled={update.isPending}
              onClick={() => setEditing(true)}
            >
              <Pencil />
            </IconButton>
            <IconButton
              label={epic.archived ? t("detail.epic.restore") : t("detail.epic.archive")}
              disabled={update.isPending}
              onClick={() => change({ archived: !epic.archived })}
            >
              <Archive />
            </IconButton>
          </>
        )}
      </PageHeader>
      <ErrorNotice error={result.error} />
      <div className="mb-7 flex flex-wrap items-center gap-2">
        <TicketProperty
          property="status"
          value={epic.status}
          workspaceId={workspaceId}
          disabled={!access.canWrite || update.isPending}
          onChange={(value) => change({ status: parseStatus(value).status })}
        />
        <TicketProperty
          property="priority"
          value={epic.priority}
          workspaceId={workspaceId}
          disabled={!access.canWrite || update.isPending}
          onChange={(priority) => change({ priority })}
        />
        <TicketProperty
          property="assignee"
          value={epic.assigneeId}
          workspaceId={workspaceId}
          disabled={!access.canWrite || update.isPending}
          onChange={(assigneeId) => change({ assigneeId })}
        />
        {access.canWrite ? (
          <TagsProperty
            choicesOnly
            value={epic.labels}
            disabled={update.isPending}
            onChange={(labels) => change({ labels })}
          />
        ) : (
          <TicketTags tags={epic.labels} label={t("ticket.tags.labels")} variant="secondary" />
        )}
        <label className="flex items-center gap-2 px-2 text-xs text-muted-foreground">
          <Switch
            size="sm"
            checked={epic.allowOtherWorkspaces}
            disabled={!access.canWrite || update.isPending}
            onCheckedChange={(allowOtherWorkspaces) => change({ allowOtherWorkspaces })}
          />
          {t("detail.epic.allowOtherWorkspaces")}
        </label>
        {epic.archived && (
          <span className="text-xs text-muted-foreground">{t("detail.page.archived")}</span>
        )}
        <span className="ml-auto text-xs text-muted-foreground">
          {t("detail.epic.progress", {
            closed: epic.closedTickets,
            total: epic.openTickets + epic.closedTickets,
          })}
        </span>
      </div>
      <div className="mx-auto max-w-4xl space-y-8">
        <section>
          <SectionHeading title={t("detail.field.description")} />
          <Markdown>{epic.description || t("detail.page.noDescription")}</Markdown>
        </section>
        <section>
          <SectionHeading title={t("detail.field.acceptanceCriteria")} />
          <Markdown>{epic.acceptanceCriteria || t("detail.page.noAcceptanceCriteria")}</Markdown>
        </section>
        <section>
          <SectionHeading title={t("detail.page.tickets")} />
          <ErrorNotice error={members.error} />
          {members.isPending ? (
            <Loading />
          ) : (
            members.data && (
              <>
                {members.data.restrictedCount > 0 && (
                  <p className="text-sm text-muted-foreground">
                    {t("detail.epic.restricted", {
                      total: formatNumber(members.data.restrictedCount),
                    })}
                  </p>
                )}
                {members.data.items.length ? (
                  <ul className="m-0 list-none divide-y border-y p-0">
                    {members.data.items.map((ticket) => (
                      <li
                        id={`epic-ticket-${ticket.id}`}
                        key={ticket.id}
                        className="flex items-start gap-3 py-3"
                      >
                        <PropertyValue
                          property="status"
                          value={statusValue(ticket)}
                          projectId={ticket.projectId}
                        />
                        <TicketLink
                          projectId={ticket.projectId}
                          ticketId={ticket.id}
                          ticket={ticket}
                          className="min-w-0 flex-1 break-words"
                        >
                          <span className="mr-2 text-xs text-muted-foreground">{ticket.key}</span>{" "}
                          {ticket.title}
                        </TicketLink>
                        <TicketUnreadBadge count={ticket.unreadCommentCount} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState title={t("detail.epic.noTickets")} />
                )}
              </>
            )
          )}
        </section>
        <section>
          <SectionHeading title={t("detail.section.discussion")} />
          <Discussion epic={epic} anchor={anchor} />
        </section>
      </div>
      {editing && (
        <EpicEditor workspaceId={workspaceId} epic={epic} onClose={() => setEditing(false)} />
      )}
    </WorkspaceLabels>
  );
}

function EpicEditor({
  workspaceId,
  epic,
  onClose,
}: {
  workspaceId: string;
  epic?: Epic;
  onClose: () => void;
}) {
  const [editingVersion] = useState(epic?.version ?? 1),
    [title, setTitle] = useState(epic?.title ?? ""),
    [description, setDescription] = useState(epic?.description ?? ""),
    [acceptanceCriteria, setAcceptanceCriteria] = useState(epic?.acceptanceCriteria ?? ""),
    [labels, setLabels] = useState(epic?.labels ?? []);
  const create = useOperation("create_epic"),
    update = useOperation("update_epic"),
    navigate = useNavigate();
  const operation = epic ? update : create;
  return (
    <Modal
      title={epic ? t("detail.epic.edit") : t("detail.epic.create")}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      busy={operation.isPending}
      size="composer"
    >
      <form
        className="flex min-h-0 flex-col"
        onKeyDown={submitOnModEnter}
        onSubmit={(event) => {
          event.preventDefault();
          const fields = { workspaceId, title, description, acceptanceCriteria, labels };
          const save = epic
            ? update.mutateAsync({ ...fields, epicId: epic.id, expectedVersion: editingVersion })
            : create.mutateAsync(fields);
          void save
            .then((saved) => {
              onClose();
              if (!epic)
                void navigate({
                  to: "/workspaces/$workspaceId/epics/$epicId",
                  params: { workspaceId, epicId: saved.id },
                });
            })
            .catch(() => {});
        }}
      >
        <div className="min-h-0 space-y-4 overflow-y-auto p-5">
          <TextInput
            label={t("detail.field.title")}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={200}
            required
            autoFocus
          />
          <TagInput
            choicesOnly
            label={t("ticket.tags.labels")}
            emptyText={t("ticket.tags.none", { label: t("ticket.tags.labels") })}
            value={labels}
            onChange={setLabels}
          />
          <MarkdownField
            label={t("detail.field.description")}
            value={description}
            onChange={setDescription}
            maxLength={100000}
            rows={4}
          />
          <MarkdownField
            label={t("detail.field.acceptanceCriteria")}
            value={acceptanceCriteria}
            onChange={setAcceptanceCriteria}
            maxLength={100000}
            rows={4}
          />
        </div>
        <div className="shrink-0 border-t px-5 pb-4">
          <FormActions
            error={operation.error}
            pending={operation.isPending}
            submitLabel={epic ? t("common.action.save") : t("detail.epic.create")}
            onCancel={onClose}
            submitDisabled={!title.trim()}
          />
        </div>
      </form>
    </Modal>
  );
}
