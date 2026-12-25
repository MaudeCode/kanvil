import {
  boundaryOffset,
  createSearchDelay,
  staleCollection,
  type CollectionPage,
} from "@kanvil/client";
import { dueWindows, dueWindow, dueWindowLabel } from "@kanvil/contracts/schedule";
import { toast } from "sonner";
import { createPageQueue, createQuerySnapshot, usePageBatch } from "./lib/query-snapshot.ts";
import { VirtualTicketRows } from "./components/virtual-ticket-rows.tsx";
import { TicketContextMenu } from "./components/object-context-menu.tsx";
import {
  useEffect,
  useMemo,
  memo,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
  Plus,
  ChevronDown,
  BookmarkPlus,
  Pencil,
  Pin,
  PinOff,
  Settings2,
  Star,
  StarOff,
  Trash2,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  NotebookTabs,
  RefreshCw,
} from "lucide-react";
import { format, isValid, parseISO, startOfToday } from "date-fns";
import {
  useTable,
  tableFeatures,
  columnSizingFeature,
  columnResizingFeature,
  rowSelectionFeature,
  columnVisibilityFeature,
  type ColumnDef,
  type Row as DataRow,
  type ReactTable,
} from "@tanstack/react-table";
import {
  capabilitiesOf,
  closedStates,
  defaultOrder,
  filterList,
  states,
  stateLabels,
  type CustomField,
  type Output,
  type SavedView,
  type TicketListRow,
  type Project,
} from "@kanvil/contracts";
import { activeLocale, formatList, t } from "@kanvil/contracts/i18n";
import { api, useIdentity, useProjectAccess, useProjects, useOperation } from "./data.tsx";
import { ProjectIcon } from "./components/project-icon.tsx";
import {
  Button,
  DueDate,
  EmptyState,
  Check,
  Confirm,
  ErrorNotice,
  Input,
  Loading,
  Modal,
  RelativeTime,
  TicketIndicator,
  TicketUnreadBadge,
  FormActions,
  IconButton,
  reportError,
} from "./ui.tsx";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table";
import { TicketTags } from "./components/ticket-tags.tsx";
import { TicketReadinessSummary, useClaimExpiryRefresh } from "./components/ticket-readiness.tsx";
import { TicketListControls } from "./components/ticket-list-controls.tsx";
import { TicketSelectionToolbar } from "./components/ticket-selection-toolbar.tsx";
import {
  CustomFieldProperty,
  FieldValue,
  PropertyValue,
  TicketProperty,
  pair,
  parseStatus,
  propertyChange,
  stateValue,
  statusValue,
  useCustomFields,
  useTicketChange,
  useWorkflow,
  type ChoiceName,
  EpicProperty,
  editEpics,
  type PropertyValues,
  type StatusValue,
} from "./components/ticket-property.tsx";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuGroup,
} from "@/components/ui/dropdown-menu";
import { TicketSchedule, scheduleWindow } from "./components/ticket-schedule.tsx";
import { TicketEditor } from "./ticket-editor.tsx";
import { usePreviewCollection, useTicketPreview } from "./components/ticket-preview.tsx";
import { neighborFor, placeNear, writeListOrder } from "./lib/list-order.ts";
import { moveCommandNames, type MoveCommand } from "./lib/actions.ts";
import { useShortcut } from "./hooks/use-shortcut.ts";
import { useReorderDrag } from "./hooks/use-reorder-drag.ts";
import { useClock } from "./hooks/use-clock.ts";
import { cn } from "@/lib/utils";
import { ArchivedNotice } from "./components/project-lifecycle.tsx";

import {
  searchSchema,
  filterIdentity,
  hasExplicitTicketFilter,
  matchesFilter,
  resolveActiveView,
  ticketColumnLabels,
  ticketFilterOf,
  customFieldColumn,
  type TicketGrouping,
  type TicketSearch,
  type WorkRouteSearch,
  type WorkSearch,
} from "./search.ts";
import {
  preferences,
  resetPreferences,
  ticketDisplayPreferences,
  usePreference,
  weekStarts,
} from "./hooks/use-preference.ts";
const features = tableFeatures({
  columnSizingFeature,
  columnResizingFeature,
  rowSelectionFeature,
  columnVisibilityFeature,
});
const emptyWorkflow: Output<"list_workflow_states"> = [];
const emptyPages: Record<string, number> = {};
const pageSize = 100;
const ticketRowId = (ticket: TicketListRow) => ticket.id;
// A collapsible group of rows: a status, a project, or a due-date window.
interface Section {
  id: string;
  label: string;
  heading: ReactNode;
  total: number;
  has: (ticket: TicketListRow) => boolean;
}
function TicketSectionHeader({
  section,
  collapsed,
  onToggle,
  selection,
}: {
  section: Section;
  collapsed: boolean;
  onToggle: () => void;
  // Selects every row of the section; lines up with the rows' selection column.
  selection?: Omit<ComponentProps<typeof Check>, "label"> | undefined;
}) {
  return (
    <div className="flex items-center">
      {selection && (
        <div className="flex w-11 shrink-0 justify-center pl-3 @max-[850px]:w-8 @max-[850px]:justify-start @max-[850px]:pl-0">
          <Check
            label={t("ticket.list.selectSection", { section: section.label })}
            className="sr-checkbox"
            {...selection}
          />
        </div>
      )}
      <Button
        variant="ghost"
        className="flex-1 justify-start gap-2 rounded-none px-3"
        aria-label={
          collapsed
            ? t("ticket.list.expandSection", { section: section.label })
            : t("ticket.list.collapseSection", { section: section.label })
        }
        aria-expanded={!collapsed}
        onClick={onToggle}
      >
        <ChevronDown
          className={cn("size-3 transition-transform duration-200", collapsed && "-rotate-90")}
        />
        {section.heading}
        <span className="text-xs tabular-nums text-muted-foreground">{section.total}</span>
      </Button>
    </div>
  );
}
// Inline property editing on a row; readers see the plain value.
const PropertyCell = memo(function TicketPropertyCell<P extends ChoiceName>({
  ticket,
  property,
  value,
  iconOnly = false,
}: {
  ticket: TicketListRow;
  property: P;
  value: PropertyValues[P];
  iconOnly?: boolean;
}) {
  const access = useProjectAccess(ticket.projectId),
    { change, pending } = useTicketChange(ticket);
  if (!access.canWrite)
    return (
      <PropertyValue {...pair(property, value)} projectId={ticket.projectId} iconOnly={iconOnly} />
    );
  return (
    <TicketProperty
      variant="cell"
      property={property}
      value={value}
      projectId={ticket.projectId}
      iconOnly={iconOnly}
      disabled={pending}
      onChange={(next) => void change({ [property]: next })}
    />
  );
});
function EpicCell({ ticket }: { ticket: TicketListRow }) {
  const access = useProjectAccess(ticket.projectId),
    { change, pending } = useTicketChange(ticket);
  return (
    <EpicProperty
      variant="cell"
      projectId={ticket.projectId}
      value={ticket.epicIds}
      disabled={!access.canWrite || pending}
      onChange={(edit) => void change({ epic: editEpics(ticket.epicIds, edit) })}
    />
  );
}
// Built at render, so headers and accessible names follow the interface language.
const ticketColumns = (
  locale: ReturnType<typeof activeLocale>,
  incomplete: boolean,
  eligibilityFiltered: boolean,
): ColumnDef<typeof features, TicketListRow>[] => [
  {
    id: "select",
    size: 44,
    enableResizing: false,
    enableHiding: false,
    header: ({ table }) => (
      <Check
        label={t("ticket.list.selectAll")}
        disabled={incomplete}
        className="sr-checkbox"
        checked={table.getIsAllRowsSelected()}
        indeterminate={table.getIsSomeRowsSelected() && !table.getIsAllRowsSelected()}
        onCheckedChange={(checked) => table.toggleAllRowsSelected(checked)}
      />
    ),
    cell: ({ row }) => (
      <Check
        label={t("ticket.list.selectTicket", { key: row.original.key })}
        className="sr-checkbox"
        checked={row.getIsSelected()}
        onCheckedChange={(checked) => row.toggleSelected(checked)}
      />
    ),
  },
  { accessorKey: "key", header: ticketColumnLabels.key, size: 100, minSize: 90 },
  {
    accessorKey: "title",
    header: t("ticket.list.title", { lng: locale }),
    size: 400,
    enableHiding: false,
    minSize: 200,
    cell: ({ row }) => (
      <div className="min-w-0">
        <div className="flex items-start gap-2">
          <Link
            dir="auto"
            className="ticket-title block min-w-0 flex-1 text-[13px] leading-5 font-normal whitespace-normal wrap-anywhere text-foreground hover:text-primary"
            to="/projects/$projectId/tickets/$ticketId"
            params={{ projectId: row.original.projectId, ticketId: row.original.id }}
          >
            {row.original.title}
          </Link>
          <TicketUnreadBadge count={row.original.unreadCommentCount} />
        </div>
        <TicketReadinessSummary ticket={row.original} eligibilityFiltered={eligibilityFiltered} />
      </div>
    ),
  },
  ...(["labels", "scopes"] as const).map(
    (key) =>
      ({
        accessorKey: key,
        header: ticketColumnLabels[key],
        size: 140,
        minSize: 120,
        cell: ({ row }) => (
          <TicketTags
            tags={row.original[key]}
            label={key === "labels" ? t("ticket.tags.labels") : t("ticket.tags.scopes")}
            variant={key === "labels" ? "secondary" : "outline"}
          />
        ),
      }) satisfies ColumnDef<typeof features, TicketListRow>,
  ),
  {
    accessorKey: "status",
    header: ticketColumnLabels.status,
    size: 115,
    minSize: 105,
    cell: ({ row }) => (
      <PropertyCell ticket={row.original} property="status" value={statusValue(row.original)} />
    ),
  },
  {
    accessorKey: "priority",
    header: ticketColumnLabels.priority,
    // Room for the heading and its sort arrow; longer names in other languages truncate.
    size: 96,
    minSize: 64,
    cell: ({ row }) => (
      <PropertyCell
        ticket={row.original}
        property="priority"
        value={row.original.priority}
        iconOnly
      />
    ),
  },
  {
    accessorKey: "difficulty",
    header: ticketColumnLabels.difficulty,
    size: 106,
    minSize: 85,
    cell: ({ row }) => (
      <PropertyCell ticket={row.original} property="difficulty" value={row.original.difficulty} />
    ),
  },
  {
    accessorKey: "kind",
    header: ticketColumnLabels.kind,
    size: 110,
    cell: ({ row }) => (
      <PropertyCell ticket={row.original} property="kind" value={row.original.kind} />
    ),
  },
  {
    accessorKey: "assigneeId",
    header: ticketColumnLabels.assigneeId,
    size: 160,
    cell: ({ row }) => (
      <PropertyCell ticket={row.original} property="assignee" value={row.original.assigneeId} />
    ),
  },
  {
    accessorKey: "epicIds",
    header: ticketColumnLabels.epicIds,
    size: 180,
    minSize: 120,
    cell: ({ row }) => <EpicCell ticket={row.original} />,
  },
  {
    accessorKey: "startAt",
    header: ticketColumnLabels.startAt,
    size: 100,
    minSize: 90,
    cell: ({ row }) => <DueDate value={row.original.startAt} open={false} />,
  },
  {
    accessorKey: "dueAt",
    header: ticketColumnLabels.dueAt,
    size: 100,
    minSize: 90,
    cell: ({ row }) => (
      <DueDate
        value={row.original.dueAt}
        open={!closedStates.some((closed) => closed === row.original.status)}
      />
    ),
  },
];
const timeColumns = () =>
  (["createdAt", "updatedAt"] as const).map(
    (key) =>
      ({
        accessorKey: key,
        header: ticketColumnLabels[key],
        size: 130,
        cell: ({ row }) => (
          <RelativeTime value={row.original[key]} className="text-muted-foreground" />
        ),
      }) satisfies ColumnDef<typeof features, TicketListRow>,
  );
// A project's custom field as a column; writers edit it inline like the built-in properties.
function CustomFieldCell({ ticket, field }: { ticket: TicketListRow; field: CustomField }) {
  const access = useProjectAccess(ticket.projectId),
    { change, pending } = useTicketChange(ticket),
    value = ticket.customFields[field.id];
  if (!access.canWrite)
    return value === undefined ? null : <FieldValue field={field} value={value} />;
  return (
    <CustomFieldProperty
      variant="cell"
      field={field}
      value={value}
      disabled={pending}
      onChange={(next) => void change({ customFields: { [field.id]: next } })}
    />
  );
}
const fieldColumn = (field: CustomField): ColumnDef<typeof features, TicketListRow> => ({
  id: customFieldColumn(field.id),
  header: () => (
    <span className="block truncate px-3 text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
      {field.name}
    </span>
  ),
  size: 140,
  minSize: 90,
  cell: ({ row }) => <CustomFieldCell ticket={row.original} field={field} />,
});
// Columns whose header sorts the list; the sort key is the server's, not the column's.
const sortBy: Partial<Record<string, TicketSearch["sort"]>> = {
  key: "number",
  title: "title",
  labels: "labels",
  status: "status",
  priority: "priority",
  difficulty: "difficulty",
  kind: "kind",
  assigneeId: "assignee",
  startAt: "start",
  dueAt: "due",
  createdAt: "created",
  updatedAt: "updated",
};
// Where a move puts a ticket: next to a neighbor as displayed, into a status or state, or both.
interface Placement {
  anchor?: string;
  below?: boolean;
  status?: StatusValue;
}
// A bare category leaves a ticket already in that category where it is, like a status-only write.
const sameStatus = (ticket: TicketListRow, value: StatusValue) =>
  value === (value.includes(":") ? statusValue(ticket) : ticket.status);
// One server query series: a status section, a planning group, or the whole list. `status`,
// `stateId`, and `archived` override the page's filters for that series.
interface Fetch extends Omit<Section, "total"> {
  status?: TicketListRow["status"];
  stateId?: string;
  archived?: TicketSearch["archived"];
}
const allTickets = (): Fetch => ({
  id: "all",
  label: t("ticket.list.all"),
  heading: null,
  has: () => true,
});
// Planning splits a project into work not yet scheduled and work put away.
const planningGroups = (): Fetch[] => [
  {
    id: "planned",
    label: t("ticket.list.planned"),
    heading: <span className="text-xs">{t("ticket.list.planned")}</span>,
    status: "backlog",
    archived: "exclude",
    has: (ticket) => !ticket.archived && ticket.status === "backlog",
  },
  {
    id: "archived",
    label: t("ticket.list.archived"),
    heading: <span className="text-xs">{t("ticket.list.archived")}</span>,
    archived: "only",
    has: (ticket) => ticket.archived,
  },
];
const interactive = "a, button, input, label, [role=checkbox], [role=combobox], [role=menu]";
// A ticket record in the table or on the board: realtime arrival, selection, and highlight.
const rowClass =
  "ticket-row cursor-pointer data-[fresh=true]:animate-row-in data-[selected=true]:bg-primary/5 data-[active=true]:bg-muted/60";
// Comfortable spacing also scales the text, badges, and icons so rows fill the extra room.
const densityClass =
  "data-[density=comfortable]:[&_[data-priority]_svg]:size-5! data-[density=comfortable]:[&_[data-slot=badge]]:h-6 data-[density=comfortable]:[&_[data-slot=badge]]:px-2 data-[density=comfortable]:[&_[data-slot=badge]]:text-xs data-[density=comfortable]:[&_.status]:text-sm data-[density=comfortable]:[&_[data-slot=checkbox]]:size-5 data-[density=comfortable]:[&_.ticket-title]:text-[15px] data-[density=comfortable]:[&_.ticket-title]:leading-6";
const tableClass = "min-w-full table-fixed @min-[1051px]:w-(--table-width)";
// Extends the existing table cell composition; highlight changes do not rerender its controls.
const TicketCells = memo(
  function Cells({
    row,
    render: Render,
  }: {
    row: DataRow<typeof features, TicketListRow>;
    render: ReactTable<typeof features, TicketListRow>["FlexRender"];
    selected: boolean;
    visibility: string;
    columns: ColumnDef<typeof features, TicketListRow>[];
  }) {
    return (
      <>
        {row.getVisibleCells().map((cell) => (
          <TableCell
            className={cn(
              "px-3 py-2 align-middle text-xs whitespace-normal in-data-[density=comfortable]:py-4",
              cell.column.id === "key" && "font-mono text-[11px] text-muted-foreground",
            )}
            key={cell.id}
            role="cell"
            data-column={cell.column.id}
            data-label={
              typeof cell.column.columnDef.header === "string"
                ? cell.column.columnDef.header
                : undefined
            }
          >
            <Render cell={cell} />
          </TableCell>
        ))}
      </>
    );
  },
  (previous, next) =>
    previous.row === next.row &&
    previous.render === next.render &&
    previous.selected === next.selected &&
    previous.visibility === next.visibility &&
    previous.columns === next.columns,
);

// Every section table shares the header table's column widths.
function ColumnGroup({ leaves }: { leaves: { id: string; getSize: () => number }[] }) {
  return (
    <colgroup>
      {leaves.map((column) => (
        <col key={column.id} data-column={column.id} style={{ width: column.getSize() }} />
      ))}
    </colgroup>
  );
}
// A project's tickets, its planning view, or My work: the open tickets assigned to you across one
// workspace.
function renderViewOption(view: SavedView) {
  return (
    <DropdownMenuRadioItem
      key={view.id}
      value={view.id}
      aria-label={view.name}
      data-pinned={view.pinned || undefined}
      data-default={view.isDefault || undefined}
      closeOnClick
    >
      <span className="truncate">{view.name}</span>
      {(view.pinned || view.isDefault) && (
        <span aria-hidden="true" className="ml-auto flex shrink-0 items-center gap-1 text-primary">
          {view.pinned && <Pin className="size-3" />}
          {view.isDefault && <Star className="size-3 fill-current" />}
        </span>
      )}
    </DropdownMenuRadioItem>
  );
}
export type TicketListScope = { project: Project; planning?: boolean } | { workspaceId: string };
export function TicketList({
  scope,
  search: route,
  onSearch,
}: {
  scope: TicketListScope;
  search: WorkRouteSearch;
  // Filter changes replace the current history entry.
  onSearch: (next: WorkRouteSearch) => void;
}) {
  // The previewed ticket and the calendar or timeline period ride in the URL beside the filters;
  // neither is part of a saved view.
  const { peek, peekProject, period, projectId: routeProjectId, ...filters } = route;
  const filterRoute = JSON.stringify(filters);
  const [delay] = useState(createSearchDelay);
  const [loadPage] = useState(() => createPageQueue(6));
  const [combinePages] = useState(() =>
    createQuerySnapshot<{ items: TicketListRow[]; total: number }>(),
  );
  const search = useMemo(() => {
    const {
      peek: _peek,
      peekProject: _project,
      period: _period,
      ...parsed
    } = searchSchema.parse(JSON.parse(filterRoute));
    return parsed;
  }, [filterRoute]);
  const project = "project" in scope ? scope.project : undefined;
  const workProjectId = !project ? routeProjectId : undefined;
  const listSearch: WorkSearch = workProjectId ? { ...search, projectId: workProjectId } : search;
  const projectAccess = useProjectAccess(project?.id ?? "", !!project);
  // My work spans projects: rows edit inline through their own project's access, and
  // selection, bulk edits, saved views, and creation stay with a single project.
  const canWrite = !!project && projectAccess.canWrite;
  const projects = useProjects();
  const identity = useIdentity();
  const location = useLocation();
  const navigate = useNavigate();
  const [projectGrouping] = usePreference(preferences.grouping),
    [workGrouping] = usePreference(preferences.workGrouping),
    [layout] = usePreference(preferences.layout),
    [backgrounds] = usePreference(preferences.backgrounds);
  const planning = "project" in scope && !!scope.planning;
  // Saved views load alongside the workflow so a bare project URL can apply a personal default.
  const views = useQuery({
    ...api.query("list_views", { projectId: project?.id ?? "" }),
    enabled: !!project,
  });
  const explicitFilter = hasExplicitTicketFilter(location.searchStr);
  const defaultView = project && !planning ? views.data?.find((view) => view.isDefault) : undefined;
  const waitingForDefault =
    !!project &&
    !planning &&
    !explicitFilter &&
    (views.isPending || (views.isFetching && !views.isFetchedAfterMount));
  const applyingDefault = !waitingForDefault && !!defaultView && !explicitFilter;
  useEffect(() => {
    if (!applyingDefault || !defaultView) return;
    onSearch({
      ...searchSchema.parse(defaultView.filters),
      view: defaultView.id,
      offset: 0,
      period,
      peek,
      peekProject,
    });
  }, [applyingDefault, defaultView, onSearch, period, peek, peekProject]);
  // The board shows a project's active work in status lanes; planning and My work stay lists.
  const board = !!project && !planning && layout === "board";
  // A project's active work can show as a calendar or timeline of one ungrouped, date-bounded fetch.
  const schedule =
    !!project && !planning && (layout === "calendar" || layout === "timeline") ? layout : undefined;
  const [weekStart] = usePreference(preferences.weekStart);
  // A day that does not exist, such as 2026-02-31, falls back to today.
  const periodDay = period ? parseISO(period) : undefined,
    anchor = periodDay && isValid(periodDay) ? periodDay : startOfToday(),
    range = schedule ? scheduleWindow(schedule, anchor, weekStarts[weekStart]) : undefined;
  const grouping: TicketGrouping | "planning" = planning
    ? "planning"
    : board
      ? "status"
      : schedule
        ? "none"
        : project
          ? projectGrouping
          : workGrouping;
  const [labelDisplay] = usePreference(preferences.labelDisplay),
    [density] = usePreference(preferences.density),
    [visibility, setVisibility] = usePreference(preferences.columns);
  const queryFilters = useMemo(() => ticketFilterOf(search), [search]);
  const filterKey = JSON.stringify({
    ...queryFilters,
    projectId: workProjectId,
    offset: 0,
    grouping,
    range,
  });
  const [paging, setPaging] = useState<{ filterKey: string; pages: Record<string, number> }>({
    filterKey,
    pages: {},
  });
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  // A move in flight shows at once: the ticket in its new status, next to its new neighbor.
  const [placing, setPlacing] = useState<Placement & { id: string }>();
  const pages = paging.filterKey === filterKey ? paging.pages : emptyPages;
  // A project's status sections and board lanes follow its workflow states; My work, which spans
  // projects, groups by category.
  // Status steps walk the same states, so a project list always reads its workflow.
  const workflowQuery = useWorkflow(project?.id ?? ""),
    workflow = workflowQuery.data ?? emptyWorkflow,
    // Sections wait for the workflow rather than fetching by category first.
    workflowPending = !!project && grouping === "status" && workflowQuery.isPending;
  const deferFetch = workflowPending || waitingForDefault || applyingDefault;
  // Status sections and planning groups fetch one series of pages each; other lists fetch one
  // series and group it here.
  const fetches: Fetch[] = useMemo(
    () =>
      deferFetch
        ? []
        : grouping === "planning"
          ? planningGroups().filter(
              (entry) => !entry.status || matchesFilter(search, "status", entry.status),
            )
          : grouping === "status" && project && workflow.length
            ? workflow
                .filter((state) => matchesFilter(search, "status", state.category))
                .map((state) => ({
                  id: state.id,
                  label: state.name,
                  heading: (
                    <PropertyValue
                      property="status"
                      value={stateValue(state)}
                      projectId={project.id}
                    />
                  ),
                  status: state.category,
                  stateId: state.id,
                  has: (ticket: TicketListRow) => ticket.stateId === state.id,
                }))
            : grouping === "status"
              ? states
                  .filter((status) => matchesFilter(search, "status", status))
                  .map((status) => ({
                    id: status,
                    label: stateLabels[status],
                    heading: <TicketIndicator property="status" value={status} />,
                    status,
                    has: (ticket: TicketListRow) => ticket.status === status,
                  }))
              : [allTickets()],
    [deferFetch, grouping, search, project, workflow],
  );
  const pageQueries = useMemo(
    () =>
      fetches.flatMap((entry) =>
        Array.from({ length: pages[entry.id] ?? 1 }, (_, page) => ({
          entry,
          offset: page * pageSize,
        })),
      ),
    [fetches, pages],
  );
  const cache = useQueryClient();
  const queryState = useQueries({
    combine: combinePages,
    queries: pageQueries.map(({ entry, offset }) => {
      const query = project
        ? api.ticketRows("list_tickets", {
            projectId: project.id,
            ...queryFilters,
            ...(entry.status ? { status: entry.status, statusNot: undefined } : {}),
            ...(entry.stateId ? { stateId: entry.stateId } : {}),
            ...(range
              ? {
                  scheduledFrom: range.from.toISOString(),
                  scheduledTo: range.to.toISOString(),
                  sort: "start" as const,
                  order: "asc" as const,
                }
              : {}),
            archived: entry.archived ?? search.archived,
            offset,
            limit: pageSize,
          })
        : api.ticketRows("list_my_work", {
            workspaceId: "workspaceId" in scope ? scope.workspaceId : undefined,
            projectId: workProjectId,
            q: search.q,
            sort: search.sort,
            order: search.order,
            offset,
            limit: pageSize,
          });
      const deprioritize = !board && collapsed.has(entry.id);
      // Offsets keep row and retry identity. Each window supplies seek boundaries
      // to its siblings, including after invalidation. Wait outside the bounded page queue.
      const [namespace, base, name, input] = query.queryKey;
      const key = (at: number) =>
        [namespace, base, name, { ...input, offset: at }, "collection"] as const;
      return {
        queryKey: key(offset),
        retry: (count: number, error: unknown) => count < 1 && !staleCollection(error),
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          delay.run(signal, async () => {
            let position = query.initialPageParam;
            if (offset) {
              const first = cache.getQueryCache().find<CollectionPage>({
                queryKey: key(boundaryOffset(offset, pageSize)),
                exact: true,
              });
              const page =
                first?.state.fetchStatus === "fetching" ? await first.promise : first?.state.data;
              if (!page) throw first?.state.error ?? new Error(t("ticket.list.retry"));
              if (offset >= page.total) return { items: [], total: page.total };
              position = query.collectionPosition(offset, page);
            }
            return loadPage(
              () => query.page(position, signal),
              signal,
              deprioritize ? "collapsed" : offset ? "more" : "first",
            );
          }),
      };
    }),
  });
  const queries = queryState.states;
  const restarted = useRef(false);
  useEffect(() => {
    if (queries.some((query) => query.isFetching)) return;
    if (queries.some((query) => staleCollection(query.error))) {
      if (restarted.current) return;
      restarted.current = true;
      for (const query of queries) void query.refetch();
    } else restarted.current = false;
  }, [queries]);
  const pending = queries.some((query) => query.isPending);
  const failed = queries.some((query) => query.error);
  const totalsKnown = pageQueries.every(
    ({ offset }, index) => offset !== 0 || !!queryState.pages[index],
  );
  const pageData = usePageBatch(pageQueries, queryState.pages, totalsKnown && pending && !failed);
  const [seen, setSeen] = useState<{ filterKey: string; ids: string | null; fresh: Set<string> }>({
    filterKey,
    ids: null,
    fresh: new Set(),
  });
  const totals = useMemo(
    () =>
      new Map(
        fetches.map((entry) => [
          entry.id,
          pageData[pageQueries.findIndex((query) => query.entry.id === entry.id)]?.total ?? 0,
        ]),
      ),
    [fetches, pageQueries, pageData],
  );
  const requiredPages = Object.fromEntries(
    fetches.map((entry) => [
      entry.id,
      Math.max(1, Math.ceil((totals.get(entry.id) ?? 0) / pageSize)),
    ]),
  );
  const resize = fetches.some((entry) => (pages[entry.id] ?? 1) !== requiredPages[entry.id]);
  // Keep page indexes in server order even when the network completes them out of order.
  if (resize) setPaging({ filterKey, pages: requiredPages });
  const loading = deferFetch || resize || pending;
  const incomplete = loading || failed;
  const groups = useMemo(
    () =>
      fetches.map((entry) => ({
        entry,
        data: {
          items: pageQueries.flatMap((query, index) =>
            query.entry.id === entry.id ? (pageData[index]?.items ?? []) : [],
          ),
          total: totals.get(entry.id) ?? 0,
        },
      })),
    [fetches, pageQueries, pageData, totals],
  );
  const latest = useMemo(() => {
    const records = new Map<string, TicketListRow>();
    for (const group of groups)
      for (const ticket of group.data?.items ?? []) {
        const previous = records.get(ticket.id);
        if (!previous || ticket.version > previous.version) records.set(ticket.id, ticket);
      }
    const placed = placing && records.get(placing.id);
    if (placing?.status && placed)
      records.set(placed.id, { ...placed, ...propertyChange("status", placing.status) });
    return records;
  }, [groups, placing]);
  // Rows that arrive through realtime after the first load get a short highlight.
  const currentIds = useMemo(() => [...latest.keys()].join("\n"), [latest]);
  if (seen.filterKey !== filterKey) setSeen({ filterKey, ids: null, fresh: new Set() });
  else if (seen.ids === null) {
    if (!incomplete) setSeen({ filterKey, ids: currentIds, fresh: new Set() });
  } else if (seen.ids !== currentIds) {
    const known = new Set(seen.ids.split("\n"));
    setSeen({
      filterKey,
      ids: currentIds,
      fresh: new Set([...latest.keys()].filter((id) => !known.has(id))),
    });
  }
  const all = useMemo(
    () =>
      placing?.anchor
        ? placeNear([...latest.values()], placing.id, placing.anchor, !!placing.below)
        : [...latest.values()],
    [latest, placing],
  );
  const eligibilityFiltered =
    filterList(search.eligibility).length > 0 || filterList(search.eligibilityNot).length > 0;
  const watchExpiredFilter =
    filterList(search.eligibility).includes("expired_claim") ||
    filterList(search.eligibilityNot).includes("claimed");
  useClaimExpiryRefresh(project?.id, all, watchExpiredFilter);
  const total = groups.reduce((sum, group) => sum + (group.data?.total ?? 0), 0);
  // Due windows move with the clock, so a ticket passes into Overdue while the list stays open.
  // Whole minutes keep the sections from regrouping every tick.
  const now = useClock((current) => (grouping === "due" ? current - (current % 60_000) : 0));
  const sections: Section[] = useMemo(
    () =>
      grouping === "project"
        ? // Sections come from the tickets, so a project missing from the cached list never hides one.
          [...new Set(all.map((ticket) => ticket.projectId))]
            .map((id) => ({ id, owner: projects.data?.find((item) => item.id === id) }))
            .toSorted((a, b) => (a.owner?.name ?? "").localeCompare(b.owner?.name ?? ""))
            .map(({ id, owner }) => ({
              id,
              label: owner?.name ?? t("ticket.project.label"),
              heading: (
                <span className="flex min-w-0 items-center gap-2 text-xs">
                  {owner && <ProjectIcon project={owner} className="size-4" />}
                  <span dir={owner ? "auto" : undefined} className="truncate">
                    {owner?.name ?? t("ticket.project.label")}
                  </span>
                </span>
              ),
              total: all.filter((ticket) => ticket.projectId === id).length,
              has: (ticket: TicketListRow) => ticket.projectId === id,
            }))
        : grouping === "due"
          ? [...dueWindows.map(([id]) => id), "none" as const].flatMap((id) => {
              const count = all.filter((ticket) => dueWindow(ticket, now) === id).length,
                label = dueWindowLabel(id);
              return count
                ? [
                    {
                      id,
                      label,
                      heading: <span className="text-xs">{label}</span>,
                      total: count,
                      has: (ticket: TicketListRow) => dueWindow(ticket, now) === id,
                    },
                  ]
                : [];
            })
          : groups.flatMap(({ entry: { id, label, heading, has }, data }) =>
              data.total > 0 || board ? [{ id, label, heading, has, total: data.total }] : [],
            ),
    [grouping, all, projects.data, now, groups, board],
  );
  const grouped = grouping !== "none";
  // Board lanes never collapse; the list keeps its collapsed sections for when it returns.
  const hidden = (id: string) => grouped && !board && collapsed.has(id);
  const visibleTickets = useMemo(
    () =>
      all.filter(
        (ticket) =>
          !sections.some(
            (section) => grouped && !board && collapsed.has(section.id) && section.has(ticket),
          ),
      ),
    [all, sections, grouped, board, collapsed],
  );
  const tickets = {
    // Keep the same scroll owner mounted from the first successful page through retries.
    isPending: !all.length && incomplete,
    error: queries.find((query) => query.error)?.error,
    data: {
      items: visibleTickets,
      total,
    },
  };
  const saveView = useOperation("save_view"),
    updateView = useOperation("update_view"),
    deleteView = useOperation("delete_view");
  const [creating, setCreating] = useState(false);
  const [bulkActive, setBulkActive] = useState(false);
  const [viewModal, setViewModal] = useState<
    { mode: "create" } | { mode: "edit"; view: SavedView; canUpdateFilters: boolean } | null
  >(null);
  const [viewName, setViewName] = useState(""),
    [viewPinned, setViewPinned] = useState(false),
    [viewDefault, setViewDefault] = useState(false),
    [viewUpdateFilters, setViewUpdateFilters] = useState(false);
  const [managingViews, setManagingViews] = useState(false);
  const [deletingView, setDeletingView] = useState<SavedView | null>(null);
  const currentFilters = filterIdentity(search),
    isDefault = currentFilters === filterIdentity({});
  const { activeView, modified: viewModified } = resolveActiveView(views.data, search);
  const viewLabel =
    activeView?.name ?? (isDefault ? t("ticket.list.allTickets") : t("ticket.list.customView"));
  const pinnedViews = (views.data ?? []).filter((view) => view.pinned);
  const unpinnedViews = (views.data ?? []).filter((view) => !view.pinned);
  const openCreateView = () => {
    saveView.reset();
    setViewName("");
    setViewPinned(false);
    setViewDefault(false);
    setViewUpdateFilters(false);
    setViewModal({ mode: "create" });
  };
  const openEditView = (target: SavedView) => {
    updateView.reset();
    const canUpdateFilters = activeView?.id === target.id && viewModified;
    setViewName(target.name);
    setViewPinned(target.pinned);
    setViewDefault(target.isDefault);
    setViewUpdateFilters(canUpdateFilters);
    setViewModal({ mode: "edit", view: target, canUpdateFilters });
  };
  const mutateView = (target: SavedView, patch: { pinned?: boolean; isDefault?: boolean }) => {
    if (!project) return;
    void updateView
      .mutateAsync({
        projectId: project.id,
        viewId: target.id,
        expectedVersion: target.version,
        ...patch,
      })
      .then(() => {
        toast.success(t("ticket.list.viewUpdated"));
      })
      .catch(reportError);
  };
  const fields = useCustomFields(project?.id);
  const locale = activeLocale();
  const columns = useMemo(
    () => [
      ...ticketColumns(locale, incomplete, eligibilityFiltered),
      ...(fields.data ?? []).map(fieldColumn),
      ...timeColumns(),
    ],
    [fields.data, locale, incomplete, eligibilityFiltered],
  );
  const columnVisibility = useMemo(
    () => ({
      ...Object.fromEntries(
        (fields.data ?? []).map((field) => [customFieldColumn(field.id), false]),
      ),
      ...visibility,
      title: true,
      select: canWrite,
    }),
    [fields.data, visibility, canWrite],
  );
  const table = useTable({
    features,
    columns,
    data: tickets.data?.items ?? [],
    getRowId: ticketRowId,
    columnResizeMode: "onChange",
    enableRowSelection: canWrite,
    // Field columns start hidden, like the less common built-in ones.
    state: {
      columnVisibility,
    },
    onColumnVisibilityChange: (change) =>
      setVisibility(typeof change === "function" ? change(visibility) : change),
  });
  const selectedRows = table.getSelectedRowModel().rows;
  const selected = useMemo(() => selectedRows.map((row) => row.original), [selectedRows]);
  const modelRows = table.getRowModel().rows;
  const rowsBySection = useMemo(
    () =>
      new Map(
        sections.map((section) => [
          section.id,
          modelRows.filter((row) => section.has(row.original)),
        ]),
      ),
    [sections, modelRows],
  );
  const sectionRows = (section: Section) => rowsBySection.get(section.id) ?? [];
  // Rows in the order they render: sections top to bottom, skipping collapsed ones.
  const orderedIds = useMemo(
    () =>
      sections.flatMap((section) =>
        grouped && !board && collapsed.has(section.id)
          ? []
          : (rowsBySection.get(section.id) ?? []).map((row) => row.id),
      ),
    [sections, rowsBySection, grouped, board, collapsed],
  );
  const indexById = useMemo(
    () => new Map(orderedIds.map((id, index) => [id, index])),
    [orderedIds],
  );
  const orderKey = useMemo(() => orderedIds.join("\n"), [orderedIds]);
  const sectionIndices = useMemo(() => {
    const indices = new Map<string, number>();
    let next = 2;
    for (const section of sections) {
      indices.set(section.id, next);
      next +=
        (grouped ? 1 : 0) +
        (grouped && !board && collapsed.has(section.id)
          ? 0
          : (rowsBySection.get(section.id)?.length ?? 0));
    }
    return indices;
  }, [sections, rowsBySection, grouped, board, collapsed]);
  const selectionCounts = useMemo(() => {
    const ids = new Set(selectedRows.map((row) => row.id));
    return new Map(
      [...rowsBySection].map(([id, rows]) => [
        id,
        ids.size ? rows.reduce((count, row) => count + Number(ids.has(row.id)), 0) : 0,
      ]),
    );
  }, [selectedRows, rowsBySection]);
  const sectionSelection = (section: Section) => {
    const rows = sectionRows(section),
      count = selectionCounts.get(section.id) ?? 0;
    return {
      checked: count > 0 && count === rows.length,
      indeterminate: count > 0 && count < rows.length,
      disabled: incomplete || !rows.length,
      onCheckedChange: (checked: boolean) =>
        table.setRowSelection((previous) => {
          const next = { ...previous };
          for (const row of rows)
            if (checked) next[row.id] = true;
            else delete next[row.id];
          return next;
        }),
    };
  };
  // Names the selection for confirmations: the project, then how many come from each section.
  const selectedFrom = grouped
    ? formatList(
        sections.flatMap((section) => {
          const count = selected.filter(section.has).length;
          return count ? [t("ticket.list.sectionCount", { n: count, section: section.label })] : [];
        }),
      )
    : "";
  const source =
      project && (planning ? t("ticket.list.planning", { project: project.name }) : project.name),
    collection = source
      ? selectedFrom
        ? t("ticket.list.collection", { source, sections: selectedFrom })
        : source
      : "";
  useEffect(() => {
    if (project) writeListOrder(project.id, orderKey ? orderKey.split("\n") : []);
  }, [project, orderKey]);
  // Keyboard highlight: J/K or arrows move it, Enter opens, Space previews, X selects, S/P/A edit
  // a property.
  const [active, setActive] = useState<string | null>(peek ?? null);
  const [focused, setFocused] = useState<string | null>(null);
  // The highlight follows the previewed ticket as J and K step through it in the sheet; the last
  // one shown keeps its row for focus while the sheet closes.
  const [peeked, setPeeked] = useState(peek);
  if (peek && peek !== peeked) {
    setPeeked(peek);
    setActive(peek);
  }
  // The app's preview sheet steps through this list. My work spans projects, so its URL also
  // names the previewed ticket's project: an edit can drop the ticket from the list.
  const preview = useTicketPreview();
  const showPreview = (id: string) => {
    setActive(id);
    preview?.open({ ticketId: id, projectId: project?.id ?? latest.get(id)?.projectId });
  };
  // Focus returns to the row of the ticket last shown.
  usePreviewCollection(orderedIds, showPreview, () =>
    peeked
      ? document.querySelector<HTMLElement>(
          `.ticket-row[data-id="${CSS.escape(peeked)}"] .ticket-title`,
        )
      : null,
  );
  useEffect(() => {
    if (active)
      document
        .querySelector(`.ticket-row[data-id="${CSS.escape(active)}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const move = (delta: number) => {
    if (!orderedIds.length) return;
    const index = active ? (indexById.get(active) ?? -1) : -1;
    const next =
      index < 0
        ? delta > 0
          ? 0
          : orderedIds.length - 1
        : Math.min(orderedIds.length - 1, Math.max(0, index + delta));
    setActive(orderedIds[next] ?? null);
  };
  const rowKeys = { enabled: !creating && !peek && !schedule };
  // Enter and the arrows keep their default on focused links, buttons, and pickers, except
  // inside the highlighted row, where a closed picker still has focus after Escape.
  const navKeys = {
    ...rowKeys,
    guard: (event: KeyboardEvent) =>
      !(
        event.target instanceof Element &&
        event.target.closest(interactive) &&
        !event.target.closest(".ticket-row[data-active=true]")
      ),
  };
  useShortcut("j", () => move(1), rowKeys);
  useShortcut("ArrowDown", () => move(1), navKeys);
  useShortcut("k", () => move(-1), rowKeys);
  useShortcut("ArrowUp", () => move(-1), navKeys);
  useShortcut(
    "Enter",
    () => {
      const ticket = active ? latest.get(active) : undefined;
      if (ticket)
        void navigate({
          to: "/projects/$projectId/tickets/$ticketId",
          params: { projectId: ticket.projectId, ticketId: ticket.id },
        });
    },
    navKeys,
  );
  useShortcut(
    " ",
    () => {
      if (active && latest.has(active)) showPreview(active);
    },
    {
      ...rowKeys,
      // A focused control keeps Space, except the highlighted row's title link, where focus
      // returns after a preview closes.
      guard: (event: KeyboardEvent) => {
        const control = event.target instanceof Element && event.target.closest(interactive);
        return !control || control.matches(".ticket-row[data-active=true] .ticket-title");
      },
    },
  );
  useShortcut(
    "x",
    () => {
      if (active && canWrite) table.getRowModel().rowsById[active]?.toggleSelected();
    },
    rowKeys,
  );
  const openProperty = (column: string) => {
    if (active)
      document
        .querySelector<HTMLElement>(
          `.ticket-row[data-id="${CSS.escape(active)}"] [data-column="${column}"] [role=combobox]`,
        )
        ?.click();
  };
  useShortcut("s", () => openProperty("status"), rowKeys);
  useShortcut("p", () => openProperty("priority"), rowKeys);
  useShortcut("a", () => openProperty("assigneeId"), rowKeys);
  const toggleSection = (id: string) => {
    table.resetRowSelection();
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  // Filter changes keep the layout and its period.
  const changeSearch = (next: WorkSearch) => {
    table.resetRowSelection();
    setPaging({
      filterKey: JSON.stringify({
        ...ticketFilterOf(next),
        projectId: !project ? next.projectId : undefined,
        offset: 0,
        grouping,
        range,
      }),
      pages: {},
    });
    onSearch({ ...next, period });
  };
  const clearFilters = () =>
    changeSearch(
      searchSchema.parse({
        sort: search.sort,
        order: search.order,
        ...(defaultView ? { view: "all" } : {}),
      }),
    );
  useShortcut(
    "c",
    () => {
      if (canWrite) setCreating(true);
    },
    { enabled: !creating },
  );
  // Moves: the manual order (`sort: manual`) and status steps are one versioned write. Keys, the
  // ticket menu, and drag and drop all resolve to a placement and go through `place`.
  // A completed collection can gain a trailing page after a status move. Keep neighboring
  // moves available against the known rows while that page catches up.
  const orderReady = !failed && (!loading || (seen.filterKey === filterKey && seen.ids !== null));
  const manual = search.sort === "manual",
    reorderable = canWrite && manual && orderReady,
    descending = (search.order ?? defaultOrder[search.sort]) === "desc";
  const moveTicket = useOperation("move_ticket", (saved) => {
      savedVersions.current.set(saved.id, saved.version);
      const release = releaseWrite.current;
      releaseWrite.current = undefined;
      release?.();
    }),
    [announcement, setAnnouncement] = useState(""),
    followActive = useRef(false);
  // Moves made before the previous one is saved wait their turn and use the version it returned,
  // so quick repeated keys are neither dropped nor rejected as stale.
  const queue = useRef(Promise.resolve()),
    releaseWrite = useRef<(() => void) | undefined>(undefined),
    savedVersions = useRef(new Map<string, number>());
  const statusName = (value: StatusValue) => {
    const { status, stateId } = parseStatus(value);
    return workflow.find((state) => state.id === stateId)?.name ?? stateLabels[status];
  };
  const place = (
    ticket: TicketListRow,
    { anchor: neighborId, below = false, status }: Placement,
  ) => {
    if (!orderReady) return;
    const changed = status && !sameStatus(ticket, status) ? status : undefined,
      neighbor = neighborId ? latest.get(neighborId) : undefined;
    if (!neighbor && !changed) return;
    const shown = {
      id: ticket.id,
      below,
      ...(neighbor ? { anchor: neighbor.id } : {}),
      ...(changed ? { status: changed } : {}),
    };
    setPlacing(shown);
    const moved = {
      key: ticket.key,
      neighbor: neighbor?.key,
      status: changed && statusName(changed),
    };
    setAnnouncement(
      neighbor
        ? changed
          ? below
            ? t("ticket.list.movedToBelow", moved)
            : t("ticket.list.movedToAbove", moved)
          : below
            ? t("ticket.list.movedBelow", moved)
            : t("ticket.list.movedAbove", moved)
        : changed
          ? t("ticket.list.movedTo", moved)
          : t("ticket.list.moved", moved),
    );
    // A descending list shows the manual order reversed.
    const after = below !== descending;
    queue.current = queue.current.then(
      () =>
        new Promise<void>((resolve) => {
          releaseWrite.current = resolve;
          // Only the versioned server write blocks the next command. Its refresh still owns
          // optimistic placement until the canonical list has settled.
          void moveTicket
            .mutateAsync({
              projectId: ticket.projectId,
              ticketId: ticket.id,
              expectedVersion: Math.max(ticket.version, savedVersions.current.get(ticket.id) ?? 0),
              ...(neighbor ? (after ? { after: neighbor.id } : { before: neighbor.id }) : {}),
              ...(changed ? propertyChange("status", changed) : {}),
            })
            .catch((error: unknown) => {
              reportError(error);
            })
            .finally(() => {
              if (releaseWrite.current === resolve) releaseWrite.current = undefined;
              resolve();
              setPlacing((current) => (current === shown ? undefined : current));
            });
        }),
    );
  };
  const sectionOf = (ticket: TicketListRow) => sections.find((section) => section.has(ticket));
  // Status steps work in any order; in the manual order the ticket arrives on top of its new
  // section. Top, up, down, and bottom need the manual order.
  const targetFor = (ticket: TicketListRow, command: MoveCommand): Placement | undefined => {
    if (!orderReady) return undefined;
    if (command === "previous" || command === "next") {
      // A project steps through its workflow states; My work, across projects, through categories.
      const steps: StatusValue[] = workflow.length ? workflow.map(stateValue) : [...states],
        at = steps.indexOf(workflow.length ? statusValue(ticket) : ticket.status),
        status = steps[at + (command === "next" ? 1 : -1)];
      if (!status) return undefined;
      const lane = sectionOf({ ...ticket, ...propertyChange("status", status) }),
        first =
          manual && lane ? sectionRows(lane).find((row) => row.id !== ticket.id)?.id : undefined;
      return { status, ...(first ? { anchor: first } : {}) };
    }
    const section = sectionOf(ticket);
    return reorderable && section
      ? neighborFor(
          sectionRows(section).map((row) => row.id),
          ticket.id,
          command,
        )
      : undefined;
  };
  const runMove = (ticket: TicketListRow, placement: Placement) => {
    followActive.current = true;
    place(ticket, placement);
  };
  // My work spans projects, so status steps check each ticket's own project, like inline edits.
  const writable = (ticket: TicketListRow) =>
    project
      ? canWrite
      : capabilitiesOf(
          projects.data?.find((item) => item.id === ticket.projectId) ?? { role: null },
        ).includes("ticket.write");
  const moveActive = (command: MoveCommand) => {
    const ticket = active ? latest.get(active) : undefined,
      placement = ticket && writable(ticket) && targetFor(ticket, command);
    if (ticket && placement) runMove(ticket, placement);
  };
  // The ticket menu lists the moves this list offers, disabled where there is nowhere to go.
  const menuMoves = (ticket: TicketListRow) =>
    moveCommandNames
      .filter((command) => manual || command === "previous" || command === "next")
      .map((command) => {
        const placement = targetFor(ticket, command);
        return { command, run: placement && (() => runMove(ticket, placement)) };
      });
  useShortcut("ArrowUp", () => moveActive("up"), { ...rowKeys, alt: true, shift: false });
  useShortcut("ArrowDown", () => moveActive("down"), { ...rowKeys, alt: true, shift: false });
  useShortcut("ArrowUp", () => moveActive("top"), { ...rowKeys, alt: true, shift: true });
  useShortcut("ArrowDown", () => moveActive("bottom"), { ...rowKeys, alt: true, shift: true });
  useShortcut("[", () => moveActive("previous"), rowKeys);
  useShortcut("]", () => moveActive("next"), rowKeys);
  // A row moved from the keyboard stays in view.
  useEffect(() => {
    // Waits for the moved row to render in its new place.
    if (!followActive.current || !active || !orderKey.includes(active)) return;
    followActive.current = false;
    document
      .querySelector(`.ticket-row[data-id="${CSS.escape(active)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [orderKey, active]);
  // Dropping on a row places the ticket beside it, taking that row's status on a status grouping.
  const drag = useReorderDrag((id, neighborId, below) => {
    const ticket = latest.get(id),
      neighbor = latest.get(neighborId);
    if (ticket && neighbor)
      place(ticket, {
        anchor: neighborId,
        below,
        ...(grouping === "status" && { status: statusValue(neighbor) }),
      });
  });
  // Rows take drops in the manual order, except across planning groups.
  const accepts = (section: Section) => {
    const dragged = drag.dragging ? latest.get(drag.dragging) : undefined;
    return manual && (grouping === "status" || !dragged || section.has(dragged));
  };
  // Dropping on a board lane outside its cards sets the status, and in the manual order places the
  // ticket at the end of the lane.
  const [dropLane, setDropLane] = useState<string | null>(null);
  const dropOn = (section: Section) => {
    const ticket = drag.dragging ? latest.get(drag.dragging) : undefined,
      state = workflow.find((item) => item.id === section.id),
      status = state ? stateValue(state) : states.find((category) => category === section.id);
    drag.end();
    setDropLane(null);
    const last = manual
      ? sectionRows(section).findLast((row) => row.id !== ticket?.id)?.id
      : undefined;
    if (ticket && status) place(ticket, { status, ...(last ? { anchor: last, below: true } : {}) });
  };
  const openRow = (ticket: TicketListRow, event: MouseEvent<HTMLElement>) => {
    if (event.defaultPrevented) return;
    // Pickers render in a portal; their clicks bubble through React but are not in the row.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    if (event.target instanceof Element && event.target.closest(interactive)) return;
    if (window.getSelection()?.toString()) return;
    void navigate({
      to: "/projects/$projectId/tickets/$ticketId",
      params: { projectId: ticket.projectId, ticketId: ticket.id },
    });
  };
  const hasFilters = !isDefault || Boolean(search.q) || Boolean(workProjectId);
  const empty = !incomplete && tickets.data.total === 0 && (
    <EmptyState
      title={
        hasFilters
          ? t("ticket.list.emptyFiltered")
          : planning
            ? t("ticket.list.emptyPlanning")
            : project
              ? t("ticket.list.emptyProject")
              : t("ticket.list.emptyWork")
      }
    >
      {hasFilters ? (
        <Button onClick={clearFilters}>{t("ticket.filter.clear")}</Button>
      ) : (
        canWrite && (
          <Button variant="default" onClick={() => setCreating(true)}>
            <Plus />
            {t("ticket.list.createFirst")}
          </Button>
        )
      )}
    </EmptyState>
  );
  return (
    <>
      {project?.background && backgrounds === "show" && (
        <img
          src={project.background}
          alt=""
          aria-hidden="true"
          className="project-background pointer-events-none absolute inset-0 -z-10 size-full object-cover opacity-15 mask-[linear-gradient(to_bottom,black,transparent_90%)] dark:opacity-20"
        />
      )}
      {project && <ArchivedNotice project={project} />}
      <TicketListControls
        projectId={project?.id}
        projects={!project ? projects.data : undefined}
        archivedFilter={!!project && !planning}
        search={listSearch}
        onSearch={changeSearch}
        onClearFilters={clearFilters}
        delay={delay}
        view={
          !project ? null : planning ? (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              render={<Link to="/projects/$projectId" params={{ projectId: project.id }} />}
            >
              <ArrowLeft />
              {t("ticket.list.activeWork")}
            </Button>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    aria-label={t("ticket.list.views")}
                    title={viewLabel}
                    className="max-w-full min-w-0 justify-start"
                  />
                }
              >
                {activeView?.pinned && (
                  <Pin aria-hidden="true" className="size-3 shrink-0 text-primary" />
                )}
                <span className="truncate">{viewLabel}</span>
                {viewModified && (
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary" />
                )}
                <ChevronDown className="size-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-[70dvh] w-64 overflow-y-auto">
                <DropdownMenuGroup>
                  <DropdownMenuRadioGroup
                    value={activeView?.id ?? (isDefault ? "all" : "custom")}
                    onValueChange={(id) => {
                      const chosen = views.data?.find((view) => view.id === id);
                      if (id === "all")
                        changeSearch(searchSchema.parse(defaultView ? { view: "all" } : {}));
                      else if (chosen)
                        changeSearch({
                          ...searchSchema.parse(chosen.filters),
                          view: chosen.id,
                          offset: 0,
                        });
                    }}
                  >
                    <DropdownMenuRadioItem value="all" closeOnClick>
                      {t("ticket.list.allTickets")}
                    </DropdownMenuRadioItem>
                    {pinnedViews.length > 0 && (
                      <>
                        <DropdownMenuLabel>{t("ticket.list.pinnedViews")}</DropdownMenuLabel>
                        {pinnedViews.map(renderViewOption)}
                      </>
                    )}
                    {unpinnedViews.length > 0 && (
                      <>
                        {pinnedViews.length > 0 && (
                          <DropdownMenuLabel>{t("ticket.list.savedViews")}</DropdownMenuLabel>
                        )}
                        {unpinnedViews.map(renderViewOption)}
                      </>
                    )}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  {canWrite && !schedule && (
                    <DropdownMenuItem
                      disabled={incomplete}
                      onClick={() => table.toggleAllRowsSelected(!table.getIsAllRowsSelected())}
                    >
                      {table.getIsAllRowsSelected()
                        ? t("ticket.selection.clear")
                        : t("ticket.list.selectAll")}
                    </DropdownMenuItem>
                  )}
                  {activeView && (
                    <>
                      <DropdownMenuItem onClick={() => openEditView(activeView)}>
                        <Pencil />
                        {t("ticket.list.editView", { name: activeView.name })}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => mutateView(activeView, { pinned: !activeView.pinned })}
                      >
                        {activeView.pinned ? <PinOff /> : <Pin />}
                        {t(activeView.pinned ? "ticket.list.unpinView" : "ticket.list.pinView")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => mutateView(activeView, { isDefault: !activeView.isDefault })}
                      >
                        {activeView.isDefault ? <StarOff /> : <Star />}
                        {t(
                          activeView.isDefault
                            ? "ticket.list.clearDefaultView"
                            : "ticket.list.setDefaultView",
                        )}
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setDeletingView(activeView)}>
                        <Trash2 />
                        {t("ticket.list.deleteView", { name: activeView.name })}
                      </DropdownMenuItem>
                    </>
                  )}
                  <DropdownMenuItem onClick={openCreateView}>
                    <BookmarkPlus />
                    {t("ticket.list.saveCurrentView")}
                  </DropdownMenuItem>
                  {!!views.data?.length && (
                    <DropdownMenuItem onClick={() => setManagingViews(true)}>
                      <Settings2 />
                      {t("ticket.list.manageViews")}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )
        }
        actions={
          project && (
            <>
              {!planning && (
                <IconButton
                  label={t("ticket.list.planningLink")}
                  render={
                    <Link to="/projects/$projectId/planning" params={{ projectId: project.id }} />
                  }
                >
                  <NotebookTabs />
                </IconButton>
              )}
              <IconButton
                label={t("ticket.menu.newTicket")}
                title={t("ticket.list.newTicketShortcut", { shortcut: "C" })}
                variant="default"
                disabled={!canWrite}
                onClick={() => setCreating(true)}
              >
                <Plus />
              </IconButton>
            </>
          )
        }
        onReset={() => {
          resetPreferences(identity.id, ticketDisplayPreferences);
          changeSearch({ ...listSearch, sort: "priority", order: undefined, offset: 0 });
        }}
      />
      <Modal
        title={
          viewModal?.mode === "edit"
            ? t("ticket.list.editView", { name: viewModal.view.name })
            : t("ticket.list.saveView")
        }
        open={!!viewModal}
        onOpenChange={(open) => {
          if (!open) setViewModal(null);
        }}
        busy={saveView.isPending || updateView.isPending}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!project || !viewModal) return;
            if (viewModal.mode === "create") {
              void saveView
                .mutateAsync({
                  projectId: project.id,
                  name: viewName,
                  filters: ticketFilterOf(search),
                  pinned: viewPinned,
                  isDefault: viewDefault,
                })
                .then((saved) => {
                  setViewModal(null);
                  setViewName("");
                  changeSearch({
                    ...searchSchema.parse(saved.filters),
                    view: saved.id,
                    offset: 0,
                  });
                  toast.success(t("ticket.list.viewSaved"));
                })
                .catch(() => {});
            } else {
              void updateView
                .mutateAsync({
                  projectId: project.id,
                  viewId: viewModal.view.id,
                  expectedVersion: viewModal.view.version,
                  name: viewName,
                  ...(viewUpdateFilters ? { filters: ticketFilterOf(search) } : {}),
                  pinned: viewPinned,
                  isDefault: viewDefault,
                })
                .then((updated) => {
                  setViewModal(null);
                  if (
                    viewUpdateFilters &&
                    (activeView?.id === updated.id || route.view === updated.id)
                  )
                    changeSearch({
                      ...searchSchema.parse(updated.filters),
                      view: updated.id,
                      offset: 0,
                    });
                  toast.success(t("ticket.list.viewUpdated"));
                })
                .catch(() => {});
            }
          }}
        >
          <Input
            label={t("ticket.list.viewName")}
            required
            maxLength={80}
            value={viewName}
            onChange={(event) => setViewName(event.target.value)}
          />
          {viewModal?.mode === "edit" && viewModal.canUpdateFilters && (
            <Check
              label={t("ticket.list.updateViewFilters")}
              checked={viewUpdateFilters}
              onCheckedChange={setViewUpdateFilters}
            />
          )}
          <Check
            label={t("ticket.list.pinViewOption")}
            checked={viewPinned}
            onCheckedChange={setViewPinned}
          />
          <Check
            label={t("ticket.list.defaultViewOption")}
            checked={viewDefault}
            onCheckedChange={setViewDefault}
          />
          <FormActions
            error={viewModal?.mode === "edit" ? updateView.error : saveView.error}
            pending={viewModal?.mode === "edit" ? updateView.isPending : saveView.isPending}
            submitLabel={
              viewModal?.mode === "edit" ? t("ticket.list.updateView") : t("ticket.list.saveView")
            }
            onCancel={() => setViewModal(null)}
          />
        </form>
      </Modal>
      <Modal
        title={t("ticket.list.manageViews")}
        open={managingViews}
        onOpenChange={setManagingViews}
        busy={updateView.isPending || deleteView.isPending}
      >
        {views.data?.length ? (
          <ul className="m-0 list-none border-t p-0">
            {views.data.map((view) => (
              <li
                key={view.id}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b py-2 text-sm"
                data-view-id={view.id}
              >
                <Button
                  type="button"
                  variant="ghost"
                  className="min-w-32 flex-1 shrink justify-start gap-2 overflow-hidden px-1.5 text-left text-sm"
                  onClick={() => {
                    changeSearch({
                      ...searchSchema.parse(view.filters),
                      view: view.id,
                      offset: 0,
                    });
                    setManagingViews(false);
                  }}
                >
                  {view.pinned && (
                    <Pin aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                  )}
                  <span className="truncate">{view.name}</span>
                  {view.isDefault && (
                    <Badge variant="secondary" className="shrink-0 text-[10px]">
                      {t("ticket.list.defaultBadge")}
                    </Badge>
                  )}
                </Button>
                <div className="ml-auto flex shrink-0 items-center gap-0.5">
                  <IconButton
                    label={t(
                      view.pinned ? "ticket.list.unpinViewNamed" : "ticket.list.pinViewNamed",
                      { name: view.name },
                    )}
                    size="icon-sm"
                    className={cn(view.pinned && "text-primary")}
                    disabled={updateView.isPending}
                    onClick={() => mutateView(view, { pinned: !view.pinned })}
                  >
                    {view.pinned ? <PinOff /> : <Pin />}
                  </IconButton>
                  <IconButton
                    label={t(
                      view.isDefault
                        ? "ticket.list.clearDefaultViewNamed"
                        : "ticket.list.setDefaultViewNamed",
                      { name: view.name },
                    )}
                    size="icon-sm"
                    className={cn(view.isDefault && "text-primary")}
                    disabled={updateView.isPending}
                    onClick={() => mutateView(view, { isDefault: !view.isDefault })}
                  >
                    {view.isDefault ? <Star className="fill-current" /> : <Star />}
                  </IconButton>
                  <IconButton
                    label={t("ticket.list.editView", { name: view.name })}
                    size="icon-sm"
                    onClick={() => {
                      setManagingViews(false);
                      openEditView(view);
                    }}
                  >
                    <Pencil />
                  </IconButton>
                  <IconButton
                    label={t("ticket.list.deleteView", { name: view.name })}
                    size="icon-sm"
                    onClick={() => {
                      setManagingViews(false);
                      setDeletingView(view);
                    }}
                  >
                    <Trash2 />
                  </IconButton>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title={t("ticket.list.noSavedViews")} />
        )}
      </Modal>
      {deletingView && (
        <Confirm
          label={t("ticket.list.deleteView", { name: deletingView.name })}
          description={t("ticket.list.deleteViewConfirm", { name: deletingView.name })}
          trigger={false}
          open
          onOpenChange={(open) => {
            if (!open) setDeletingView(null);
          }}
          onConfirm={async () => {
            const removedId = deletingView.id;
            if (project)
              await deleteView.mutateAsync({
                projectId: project.id,
                viewId: removedId,
                expectedVersion: deletingView.version,
              });
            setDeletingView(null);
            if (route.view === removedId)
              changeSearch({
                ...listSearch,
                view: defaultView && defaultView.id !== removedId ? "all" : undefined,
                offset: 0,
              });
          }}
        />
      )}
      <ErrorNotice
        error={tickets.error ?? deleteView.error}
        action={
          tickets.error && (
            <IconButton
              label={t("ticket.list.retry")}
              disabled={queries.some((query) => query.error && query.isFetching)}
              onClick={() => {
                for (const query of queries) if (query.error) void query.refetch();
              }}
            >
              <RefreshCw />
            </IconButton>
          )
        }
      />
      {canWrite && project && ((selected.length > 0 && !incomplete) || bulkActive) && (
        <TicketSelectionToolbar
          projectId={project.id}
          selected={selected}
          total={orderedIds.length}
          collection={collection}
          incomplete={incomplete}
          onClear={() => table.resetRowSelection()}
          onDeselect={(ids) =>
            table.setRowSelection((previous) => {
              const next = { ...previous };
              for (const id of ids) delete next[id];
              return next;
            })
          }
          onActiveChange={setBulkActive}
        />
      )}
      {tickets.isPending ? (
        !tickets.error && <Loading />
      ) : board ? (
        <div
          role="region"
          aria-label={t("ticket.list.board")}
          aria-busy={incomplete}
          className={cn(
            "ticket-board relative min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain",
            densityClass,
          )}
          data-density={density}
          data-label-display={labelDisplay}
        >
          {/* With nothing to show, the empty state replaces the lanes. */}
          {empty || (
            <div className="flex min-h-full w-max gap-5 pb-4">
              {sections.map((section) => (
                <section
                  key={section.id}
                  aria-label={t("ticket.list.sectionTickets", { section: section.label })}
                  data-status={section.id}
                  data-drop={dropLane === section.id || undefined}
                  className="flex w-[min(19rem,calc(100vw-3.5rem))] shrink-0 flex-col transition-colors data-[drop=true]:bg-primary/5"
                  onDragOver={(event) => {
                    if (!drag.dragging) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    setDropLane(section.id);
                  }}
                  onDragLeave={(event) => {
                    if (
                      !(event.relatedTarget instanceof Node) ||
                      !event.currentTarget.contains(event.relatedTarget)
                    )
                      setDropLane((lane) => (lane === section.id ? null : lane));
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    dropOn(section);
                  }}
                >
                  <h2 className="sticky top-0 z-10 mb-0 flex h-9 items-center gap-2 border-b bg-background px-2 text-xs font-normal">
                    {canWrite && (
                      <Check
                        label={t("ticket.list.selectSection", { section: section.label })}
                        className="sr-checkbox"
                        {...sectionSelection(section)}
                      />
                    )}
                    {section.heading}
                    <span className="tabular-nums text-muted-foreground">{section.total}</span>
                  </h2>
                  <ul className="m-0 flex flex-1 list-none flex-col p-0">
                    <VirtualTicketRows
                      rows={sectionRows(section)}
                      board
                      pins={[active, peeked, drag.dragging, focused]}
                    >
                      {(row, index, virtualProps) => {
                        const cells = row.getVisibleCells(),
                          cell = (id: string) => cells.find((item) => item.column.id === id);
                        const select = cell("select"),
                          key = cell("key"),
                          title = cell("title");
                        return (
                          <TicketContextMenu
                            key={row.id}
                            ticket={row.original}
                            onPreview={() => showPreview(row.id)}
                            moves={
                              writable(row.original) ? () => menuMoves(row.original) : undefined
                            }
                          >
                            <li
                              {...virtualProps}
                              aria-setsize={section.total}
                              aria-posinset={index + 1}
                              onFocusCapture={() => setFocused(row.id)}
                              onContextMenu={() => setFocused(row.id)}
                              className={cn(
                                rowClass,
                                "flex flex-col gap-1.5 border-b px-2 py-2.5 transition-colors hover:bg-muted/40 data-[active=true]:shadow-[inset_2px_0_0_var(--primary)] data-[dragging=true]:opacity-50 data-[drop=after]:shadow-[inset_0_-2px_0_var(--primary)] data-[drop=before]:shadow-[inset_0_2px_0_var(--primary)] in-data-[density=comfortable]:gap-2.5 in-data-[density=comfortable]:py-4",
                              )}
                              data-id={row.id}
                              data-selected={row.getIsSelected()}
                              data-active={active === row.id || undefined}
                              data-fresh={seen.fresh.has(row.id) || undefined}
                              {...drag.item(row.id, {
                                draggable: canWrite && orderReady,
                                accepts: accepts(section),
                              })}
                              onDragEnd={() => {
                                drag.end();
                                setDropLane(null);
                              }}
                              onClick={(event) => openRow(row.original, event)}
                            >
                              <div className="flex min-h-6 items-center gap-2">
                                {select && <table.FlexRender cell={select} />}
                                {key && (
                                  <span
                                    data-column="key"
                                    className="font-mono text-[11px] text-muted-foreground"
                                  >
                                    <table.FlexRender cell={key} />
                                  </span>
                                )}
                                <span data-column="status" className="ml-auto">
                                  <PropertyCell
                                    ticket={row.original}
                                    property="status"
                                    value={statusValue(row.original)}
                                    iconOnly
                                  />
                                </span>
                              </div>
                              {title && <table.FlexRender cell={title} />}
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs empty:hidden">
                                {cells
                                  .filter(
                                    (item) =>
                                      !["select", "key", "title", "status"].includes(
                                        item.column.id,
                                      ),
                                  )
                                  .map((item) => (
                                    <span
                                      key={item.id}
                                      data-column={item.column.id}
                                      className="min-w-0 max-w-full empty:hidden"
                                    >
                                      <table.FlexRender cell={item} />
                                    </span>
                                  ))}
                              </div>
                            </li>
                          </TicketContextMenu>
                        );
                      }}
                    </VirtualTicketRows>
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>
      ) : schedule && range ? (
        <TicketSchedule
          layout={schedule}
          tickets={all}
          anchor={anchor}
          range={range}
          onAnchor={(next) =>
            onSearch({ ...route, period: next ? format(next, "yyyy-MM-dd") : undefined })
          }
        />
      ) : (
        <div className="table-scroll min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain [&_[data-slot=table-container]]:overflow-visible">
          {/* One table per section lets each sticky heading be pushed away by the next one; the
              wrapper is the single accessible table. */}
          <div
            role="table"
            aria-busy={incomplete}
            aria-rowcount={orderedIds.length + (grouped ? sections.length : 0) + 1}
            aria-label={t("ticket.list.tickets")}
            className={cn(
              "ticket-table",
              densityClass,
              "data-[density=comfortable]:[&_td]:text-sm data-[density=comfortable]:[&_td_svg]:size-4 data-[density=comfortable]:[&_td[data-column=key]]:text-xs",
            )}
            data-density={density}
            data-label-display={labelDisplay}
            style={{ "--table-width": `${table.getTotalSize()}px` }}
          >
            <div className="sticky top-0 z-20 bg-background">
              <Table role="presentation" className={tableClass}>
                <ColumnGroup leaves={table.getVisibleLeafColumns()} />
                <TableHeader role="rowgroup">
                  {table.getHeaderGroups().map((group) => (
                    <TableRow
                      key={group.id}
                      role="row"
                      aria-rowindex={1}
                      className="hover:bg-transparent"
                    >
                      {group.headers.map((header) => {
                        const sort = sortBy[header.column.id],
                          sorted = sort !== undefined && search.sort === sort,
                          direction = sorted ? (search.order ?? defaultOrder[sort]) : undefined;
                        return (
                          <TableHead
                            key={header.id}
                            role="columnheader"
                            scope="col"
                            data-column={header.column.id}
                            aria-sort={
                              direction === "asc"
                                ? "ascending"
                                : direction === "desc"
                                  ? "descending"
                                  : undefined
                            }
                            className={cn(
                              "relative h-8 overflow-hidden bg-transparent px-3 text-[10.5px] font-medium tracking-[0.08em] text-ellipsis text-muted-foreground uppercase",
                              sort && "p-0",
                            )}
                            style={{ width: header.getSize() }}
                          >
                            {sort ? (
                              <Button
                                variant="ghost"
                                title={
                                  typeof header.column.columnDef.header === "string"
                                    ? header.column.columnDef.header
                                    : undefined
                                }
                                className={cn(
                                  "h-8 w-full justify-start gap-1 rounded-none pr-2 pl-3 text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase hover:text-foreground",
                                  sorted && "text-foreground",
                                )}
                                onClick={() =>
                                  changeSearch({
                                    ...listSearch,
                                    sort,
                                    order: sorted
                                      ? direction === "asc"
                                        ? "desc"
                                        : "asc"
                                      : undefined,
                                    offset: 0,
                                  })
                                }
                              >
                                {/* Long column names, as in German, end in an ellipsis. */}
                                <span className="min-w-0 truncate">
                                  <table.FlexRender header={header} />
                                </span>
                                {direction === "asc" && <ArrowUp className="size-3 shrink-0" />}
                                {direction === "desc" && <ArrowDown className="size-3 shrink-0" />}
                              </Button>
                            ) : (
                              <table.FlexRender header={header} />
                            )}
                            {header.column.getCanResize() && (
                              <Button
                                variant="ghost"
                                className="resizer absolute top-2 right-0 bottom-2 h-auto w-2 min-w-0 cursor-col-resize touch-none rounded-none border-r bg-transparent p-0 hover:border-primary hover:bg-transparent"
                                aria-label={t("ticket.list.resizeColumn", {
                                  column:
                                    fields.data?.find(
                                      (field) => customFieldColumn(field.id) === header.id,
                                    )?.name ?? header.id,
                                })}
                                onMouseDown={header.getResizeHandler()}
                                onTouchStart={header.getResizeHandler()}
                                onKeyDown={(event) => {
                                  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                                    event.preventDefault();
                                    table.setColumnSizing((previous) => ({
                                      ...previous,
                                      [header.column.id]: Math.max(
                                        header.column.columnDef.minSize ?? 60,
                                        header.column.getSize() +
                                          (event.key === "ArrowRight" ? 20 : -20),
                                      ),
                                    }));
                                  }
                                }}
                              />
                            )}
                          </TableHead>
                        );
                      })}
                    </TableRow>
                  ))}
                </TableHeader>
              </Table>
            </div>
            {sections.map((section) => (
              <Table key={section.id} role="presentation" className={tableClass}>
                <ColumnGroup leaves={table.getVisibleLeafColumns()} />
                <TableBody
                  role="rowgroup"
                  aria-label={
                    grouped
                      ? t("ticket.list.sectionTickets", { section: section.label })
                      : t("ticket.list.tickets")
                  }
                >
                  {grouped && (
                    <TableRow
                      aria-rowindex={sectionIndices.get(section.id)}
                      className="ticket-status-heading hover:bg-transparent"
                      data-status={grouping === "status" ? section.id : undefined}
                    >
                      <TableHead
                        scope="rowgroup"
                        className="sticky top-8 z-10 border-b bg-[color-mix(in_oklab,var(--muted)_50%,var(--background))] p-0"
                        colSpan={
                          table.getAllLeafColumns().filter((column) => column.getIsVisible()).length
                        }
                      >
                        <TicketSectionHeader
                          section={section}
                          collapsed={collapsed.has(section.id)}
                          onToggle={() => toggleSection(section.id)}
                          selection={canWrite ? sectionSelection(section) : undefined}
                        />
                      </TableHead>
                    </TableRow>
                  )}
                  {!hidden(section.id) && (
                    <VirtualTicketRows
                      rows={sectionRows(section)}
                      columns={table.getVisibleLeafColumns().length}
                      pins={[active, peeked, drag.dragging, focused]}
                    >
                      {(row, index, virtualProps) => (
                        <TicketContextMenu
                          key={row.id}
                          ticket={row.original}
                          onPreview={() => showPreview(row.id)}
                          moves={writable(row.original) ? () => menuMoves(row.original) : undefined}
                        >
                          <TableRow
                            {...virtualProps}
                            aria-rowindex={
                              (sectionIndices.get(section.id) ?? 2) + (grouped ? 1 : 0) + index
                            }
                            onFocusCapture={() => setFocused(row.id)}
                            onContextMenu={() => setFocused(row.id)}
                            className={cn(
                              rowClass,
                              "data-[active=true]:[&>td:first-child]:shadow-[inset_2px_0_0_var(--primary)] data-[dragging=true]:opacity-50 data-[drop=after]:[&>td]:shadow-[inset_0_-2px_0_var(--primary)] data-[drop=before]:[&>td]:shadow-[inset_0_2px_0_var(--primary)]",
                            )}
                            role="row"
                            data-id={row.id}
                            data-selected={row.getIsSelected()}
                            data-active={active === row.id || undefined}
                            data-fresh={seen.fresh.has(row.id) || undefined}
                            {...drag.item(row.id, {
                              draggable: reorderable,
                              accepts: accepts(section),
                            })}
                            onClick={(event) => openRow(row.original, event)}
                          >
                            <TicketCells
                              row={row}
                              render={table.FlexRender}
                              columns={columns}
                              selected={row.getIsSelected()}
                              visibility={table
                                .getVisibleLeafColumns()
                                .map((column) => column.id)
                                .join("\n")}
                            />
                          </TableRow>
                        </TicketContextMenu>
                      )}
                    </VirtualTicketRows>
                  )}
                </TableBody>
              </Table>
            ))}
          </div>
          {empty}
        </div>
      )}
      {!tickets.isPending && (
        <footer className="shrink-0 py-2 text-xs text-muted-foreground">
          {incomplete ? (
            <span role="status" className="inline-flex items-center gap-2">
              {loading && <span>{t("common.state.loading")}</span>}
              {totalsKnown
                ? t("detail.page.position", { position: all.length, total })
                : t("ticket.list.count", { count: all.length })}
            </span>
          ) : schedule ? (
            t("ticket.list.scheduledCount", { count: tickets.data.total })
          ) : (
            t("ticket.list.count", { count: tickets.data.total })
          )}
        </footer>
      )}
      <span role="status" className="sr-only">
        {announcement}
      </span>
      <Modal
        size="composer"
        title={t("ticket.menu.newTicket")}
        open={creating}
        onOpenChange={setCreating}
      >
        {creating && project && (
          <TicketEditor projectId={project.id} onSaved={() => setCreating(false)} />
        )}
      </Modal>
    </>
  );
}
