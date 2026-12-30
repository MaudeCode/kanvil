import { Link } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { queryOptions, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bug,
  CalendarDays,
  Hash,
  ListChecks,
  Square,
  SquareCheck,
  CircleChevronDown,
  Type,
  ChartNoAxesColumnIncreasing,
  Check,
  Minus,
  CircleDot,
  CircleUserRound,
  Flag,
  Layers,
  ExternalLink,
  Shapes,
  Tag,
  UserRound,
} from "lucide-react";
import {
  difficulties,
  difficultyLabels,
  formatCustomFieldValue,
  kindLabels,
  kinds,
  priorities,
  priorityLabels,
  stateLabels,
  states,
  type CustomField,
  type CustomFieldType,
  type CustomFieldValue as StoredValue,
  type Epic,
  type Ticket,
  type Output,
  type TicketListRow,
  type WorkflowState,
  presentWorkflow,
} from "@kanvil/contracts";
import { format, parseISO } from "date-fns";
import { formatList, labelTable, t } from "@kanvil/contracts/i18n";
import {
  api,
  useIdentity,
  useOperation,
  usePerson,
  useProject,
  useProjectAccess,
  useProjects,
  useWorkspaces,
} from "../data.tsx";
import { ticketSymbols, difficultySegments, ticketPropertyOrder } from "@kanvil/contracts/icons";
import { Input, IconButton, TicketIndicator, ticketGlyphs, reportError } from "../ui.tsx";
import { UserAvatar } from "./user-avatar.tsx";
import { TicketTag } from "./ticket-tags.tsx";
import { TagInput } from "./tag-input.tsx";
import { ProjectIcon } from "./project-icon.tsx";
import { DatePicker } from "./date-picker.tsx";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { cn } from "@/lib/utils";

// A status value: a canonical category alone, for filters and drafts without a state, or with the
// workflow state it names, so the category still renders before the project's workflow loads.
export type StatusValue = Ticket["status"] | `${Ticket["status"]}:${string}`;
export const statusValue = (ticket: Pick<Ticket, "status" | "stateId">): StatusValue =>
  ticket.stateId ? `${ticket.status}:${ticket.stateId}` : ticket.status;
export const stateValue = (state: Pick<WorkflowState, "category" | "id">) =>
  statusValue({ status: state.category, stateId: state.id });
export function parseStatus(value: StatusValue) {
  const [category, stateId] = value.split(":");
  return { status: states.find((state) => state === category) ?? "todo", stateId: stateId ?? null };
}
// The project's workflow states in display order.
export const useWorkflow = (projectId: string, enabled = true) =>
  useQuery({
    ...api.query("list_workflow_states", { projectId }),
    select: presentWorkflow,
    enabled: enabled && !!projectId,
  });
export type PropertyValues = {
  status: StatusValue;
  priority: Ticket["priority"];
  kind: Ticket["kind"];
  difficulty: Ticket["difficulty"];
  assignee: string | null;
  epic: string[];
};
export type PropertyName = keyof PropertyValues;
// Properties that hold one value; a ticket's Epics are a set with an editor of their own.
export type ChoiceName = Exclude<PropertyName, "epic">;
// The order every property toolbar and menu lists them in.
export const propertyOrder = ticketPropertyOrder;
export const propertyLabels = labelTable<PropertyName>([...propertyOrder, "epic"], (property) =>
  t(`ticket.property.${property}`),
);
export const propertyIcons: Record<PropertyName, typeof Bug> = {
  status: CircleDot,
  priority: Flag,
  kind: Shapes,
  difficulty: ChartNoAxesColumnIncreasing,
  assignee: UserRound,
  epic: Layers,
};
const readers: { [P in PropertyName]: (ticket: TicketListRow) => PropertyValues[P] } = {
  status: statusValue,
  priority: (ticket) => ticket.priority,
  kind: (ticket) => ticket.kind,
  difficulty: (ticket) => ticket.difficulty,
  assignee: (ticket) => ticket.assigneeId,
  epic: (ticket) => ticket.epicIds,
};
export function propertyOf<P extends PropertyName>(ticket: TicketListRow, property: P) {
  return readers[property](ticket);
}
// A ticket edit as update_ticket takes it: a state is written by ID, never cleared.
// An edit as clients send it. Custom field changes name only some fields; null clears one.
export type TicketChange = Omit<Partial<Ticket>, "stateId" | "epicId" | "customFields"> & {
  stateId?: string;
  customFields?: Record<string, StoredValue | null>;
};
// The ticket change that sets a property.
const writers: {
  [P in PropertyName]: (value: PropertyValues[P]) => Omit<TicketChange, "customFields">;
} = {
  status: (value) => {
    const { status, stateId } = parseStatus(value);
    return stateId ? { status, stateId } : { status };
  },
  priority: (priority) => ({ priority }),
  kind: (kind) => ({ kind }),
  difficulty: (difficulty) => ({ difficulty }),
  assignee: (assigneeId) => ({ assigneeId }),
  epic: (epicIds) => ({ epicIds }),
};
export function propertyChange<P extends PropertyName>(property: P, value: PropertyValues[P]) {
  return writers[property](value);
}
// Three bars filled to the level read at a glance, like Linear's estimate bars.
function DifficultyBars({ level, className }: { level: Ticket["difficulty"]; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={cn("size-4 shrink-0", className)} aria-hidden="true">
      {difficultySegments(level).map((segment) => (
        <rect key={segment.x} {...segment} fill="currentColor" />
      ))}
    </svg>
  );
}

type EpicOption = Pick<Epic, "id" | "title" | "archived"> & { workspaceName?: string };
// An Epic of another workspace leads with its workspace, which a long title would otherwise truncate.
const epicLabel = (epic: EpicOption | undefined) =>
  epic?.workspaceName
    ? t("detail.epic.inWorkspace", { title: epic.title, workspace: epic.workspaceName })
    : epic?.title;
// Every Epic of a project's workspace, archived ones included so a ticket's Epic keeps its title,
// then those of the caller's other workspaces that allow tickets from them, named with their
// workspace. Each workspace's Epics need membership of that workspace: a direct project member
// outside the project's workspace reads only the other workspaces' Epics.
function useEpics(projectId: string, enabled = true) {
  const workspaceId = useProject(projectId).data?.workspaceId ?? "",
    workspaces = useWorkspaces().data ?? [],
    member = !!workspaces.find((workspace) => workspace.id === workspaceId)?.role,
    others = workspaces.filter((workspace) => workspace.role && workspace.id !== workspaceId);
  const own = useWorkspaceEpics(workspaceId, enabled && member),
    foreign = useQueries({
      queries: others.map((workspace) => workspaceEpics(workspace.id, enabled && !!workspaceId)),
    });
  const visiting = others.flatMap((workspace, index) =>
    (foreign[index]?.data ?? [])
      .filter((epic) => epic.allowOtherWorkspaces)
      .map((epic) => ({ ...epic, workspaceName: workspace.name })),
  );
  const epics: (Output<"list_epics">["items"][number] & { workspaceName?: string })[] = [
    ...(own.data ?? []),
    ...visiting,
  ];
  return { readable: member || visiting.length > 0, epics };
}
export function useWorkspaceEpics(workspaceId: string, enabled = true) {
  return useQuery(workspaceEpics(workspaceId, enabled));
}
function workspaceEpics(workspaceId: string, enabled: boolean) {
  const { queryKey } = api.query("list_epics", { workspaceId, archived: "include" });
  return queryOptions({
    queryKey,
    enabled: enabled && !!workspaceId,
    queryFn: async ({ signal }) => {
      const items: Output<"list_epics">["items"] = [];
      for (let total = Infinity; items.length < total;) {
        const page = await api.call(
          "list_epics",
          { workspaceId, archived: "include", limit: 100, offset: items.length },
          signal,
        );
        items.push(...page.items);
        total = page.items.length ? page.total : items.length;
      }
      return items;
    },
  });
}
// Every Epic of a ticket. `stacked` gives each an equal share of the height, beside its link.
function EpicValue({
  projectId,
  value,
  iconOnly = false,
  stacked = false,
}: {
  projectId: string;
  value: readonly string[];
  iconOnly?: boolean;
  stacked?: boolean;
}) {
  const { epics } = useEpics(projectId, value.length > 0);
  const item = (id: string | null) => {
    const title = epicLabel(epics.find((epic) => epic.id === id));
    return (
      <span
        key={id}
        className={cn(
          "inline-flex max-w-full min-w-0 items-center gap-1.5",
          stacked && "min-h-7 flex-1",
          !id && "text-muted-foreground",
        )}
        title={title}
      >
        <Layers className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        {!iconOnly && (
          <span dir="auto" className="truncate">
            {id ? (title ?? t("ticket.property.epic")) : t("ticket.property.noEpic")}
          </span>
        )}
      </span>
    );
  };
  if (!value.length) return item(null);
  return (
    <span
      className={cn(
        "flex min-w-0",
        stacked ? "flex-col items-start self-stretch" : "flex-wrap items-center gap-x-2.5 gap-y-1",
      )}
    >
      {value.map(item)}
    </span>
  );
}
type PropertyProps = {
  [P in PropertyName]: { property: P; value: PropertyValues[P] };
}[PropertyName];
// One renderer for every ticket property value, so lists, menus, and details share icons and wording.
export function PropertyValue({
  projectId,
  workspaceId,
  iconOnly = false,
  ...props
}: PropertyProps & { projectId: string; workspaceId?: string | undefined; iconOnly?: boolean }) {
  const identity = useIdentity();
  const person = usePerson(
    projectId,
    props.property === "assignee" ? props.value : null,
    workspaceId,
  );
  const workflow =
    useWorkflow(projectId, props.property === "status" && props.value.includes(":")).data ?? [];
  switch (props.property) {
    case "epic":
      return <EpicValue projectId={projectId} value={props.value} iconOnly={iconOnly} />;
    case "status": {
      const { status, stateId } = parseStatus(props.value),
        state = stateId ? workflow.find((item) => item.id === stateId) : undefined;
      return (
        <TicketIndicator
          property="status"
          value={status}
          label={state?.name}
          color={state?.color}
          iconOnly={iconOnly}
        />
      );
    }
    case "priority":
      return <TicketIndicator property="priority" value={props.value} iconOnly={iconOnly} />;
    case "kind": {
      const Icon = ticketGlyphs[ticketSymbols.kind[props.value].icon];
      return (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          {!iconOnly && <span className="truncate">{kindLabels[props.value]}</span>}
        </span>
      );
    }
    case "difficulty": {
      const difficulty = props.value,
        label = difficulty ? difficultyLabels[difficulty] : t("common.difficulty.none");
      return (
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5",
            !difficulty && "text-muted-foreground",
          )}
          title={iconOnly ? undefined : label}
        >
          <DifficultyBars level={difficulty} className={cn(difficulty && "text-foreground")} />
          {!iconOnly && <span className="truncate">{label}</span>}
        </span>
      );
    }
    default: {
      const id = props.value;
      if (!id)
        return (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <CircleUserRound className="size-3.5" aria-hidden="true" />
            {!iconOnly && t("common.state.unassigned")}
          </span>
        );
      const { name, image } = person;
      return (
        <span className="inline-flex min-w-0 items-center gap-1.5" title={name}>
          <UserAvatar name={name} image={image} className="size-4 text-[8px]" />
          {!iconOnly && (
            <span className="truncate">
              {id === identity.id ? t("ticket.property.you", { name }) : name}
            </span>
          )}
        </span>
      );
    }
  }
}

type Option<V> = { value: V; label: string; keywords?: string[] };
type Member = { userId: string; name: string; email: string };
const optionsFor: {
  [P in ChoiceName]: (
    members: Member[],
    workflow: Output<"list_workflow_states">,
  ) => Option<PropertyValues[P]>[];
} = {
  // A server without workflows offers the categories themselves.
  status: (_, workflow) =>
    workflow.length
      ? workflow.map((state) => ({
          value: stateValue(state),
          label: state.name,
          keywords: [stateLabels[state.category]],
        }))
      : states.map((status) => ({ value: status, label: stateLabels[status] })),
  priority: () =>
    priorities.map((priority) => ({ value: priority, label: priorityLabels[priority] })),
  kind: () => kinds.map((kind) => ({ value: kind, label: kindLabels[kind] })),
  difficulty: () => [
    { value: null, label: t("common.difficulty.none") },
    ...difficulties.map((difficulty) => ({
      value: difficulty,
      label: difficultyLabels[difficulty],
    })),
  ],
  assignee: (members) => [
    { value: null, label: t("common.state.unassigned") },
    ...members.map((member) => ({
      value: member.userId,
      label: member.name,
      keywords: [member.email],
    })),
  ],
};
export function usePropertyOptions<P extends ChoiceName>(
  property: P,
  projectId: string,
  enabled: boolean,
  workspaceId?: string,
): Option<PropertyValues[P]>[] {
  const members = useQuery({
    ...api.query("list_members", { projectId }),
    enabled: enabled && property === "assignee" && !workspaceId && !!projectId,
  });
  const workspaceMembers = useQuery({
    ...api.query("list_workspace_members", { workspaceId: workspaceId ?? "" }),
    enabled: enabled && property === "assignee" && !!workspaceId,
  });
  const workflow =
    useWorkflow(projectId, enabled && property === "status" && !workspaceId).data ?? [];
  return optionsFor[property](
    (workspaceId ? workspaceMembers.data?.filter((member) => !member.disabled) : members.data) ??
      [],
    workflow,
  );
}

// Pairs a generic property with its value as the discriminated union PropertyValue renders.
export function pair<P extends PropertyName>(property: P, value: PropertyValues[P]): PropertyProps {
  const pairs: { [K in PropertyName]: (next: PropertyValues[K]) => PropertyProps } = {
    status: (next) => ({ property: "status", value: next }),
    priority: (next) => ({ property: "priority", value: next }),
    kind: (next) => ({ property: "kind", value: next }),
    difficulty: (next) => ({ property: "difficulty", value: next }),
    assignee: (next) => ({ property: "assignee", value: next }),
    epic: (next) => ({ property: "epic", value: next }),
  };
  return pairs[property](value);
}
const triggerClass = {
  pill: "max-w-full min-w-0 justify-start font-normal h-7 border border-transparent px-2 hover:border-border",
  row: "max-w-full min-w-0 justify-start font-normal h-7 w-full px-2",
  cell: "max-w-full min-w-0 justify-start font-normal -mx-1.5 h-6 px-1.5",
};
// `top` keeps the label beside the first line of a value that takes several.
export function PropertyRow({
  label,
  top = false,
  children,
}: {
  label: string;
  top?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "grid grid-cols-[80px_minmax(0,1fr)] gap-2",
        top ? "items-start" : "items-center",
      )}
    >
      <span className={cn("text-xs text-muted-foreground", top && "leading-7 max-md:leading-11")}>
        {label}
      </span>
      {children}
    </div>
  );
}
type PropertyControl = {
  projectId?: string;
  disabled?: boolean;
  variant?: "pill" | "row" | "cell";
  align?: "start" | "end";
  // Names the trigger when several pickers for the same property share a page.
  ariaLabel?: string;
  className?: string;
  // Replaces the value on the trigger.
  children?: ReactNode;
};
// The trigger and popover every property picker opens from.
function PropertyPopover({
  label,
  shown,
  open,
  onOpenChange,
  top = false,
  disabled = false,
  variant = "pill",
  align = "start",
  ariaLabel = label,
  className,
  children,
}: Omit<PropertyControl, "projectId"> & {
  label: string;
  shown: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  top?: boolean;
}) {
  const trigger = (
    <PopoverTrigger
      disabled={disabled}
      render={
        <Button
          variant="ghost"
          size={variant === "cell" ? "xs" : "sm"}
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          className={cn(triggerClass[variant], className)}
        />
      }
    >
      {shown}
    </PopoverTrigger>
  );
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {variant === "row" ? (
        <PropertyRow label={label} top={top}>
          {trigger}
        </PropertyRow>
      ) : (
        trigger
      )}
      <PopoverContent align={align} className="w-60 p-0">
        {open && children}
      </PopoverContent>
    </Popover>
  );
}
// Linear-style property picker: a trigger showing the current value and a searchable command list.
export function TicketProperty<P extends ChoiceName>({
  property,
  value,
  onChange,
  projectId = "",
  workspaceId,
  iconOnly = false,
  mixed = false,
  children,
  ...control
}: PropertyControl & {
  property: P;
  value: PropertyValues[P];
  onChange: (value: PropertyValues[P]) => void;
  workspaceId?: string;
  iconOnly?: boolean;
  // The value differs across a selection: nothing is marked current and every choice applies.
  mixed?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <PropertyPopover
      {...control}
      label={propertyLabels[property]}
      open={open}
      onOpenChange={setOpen}
      shown={
        children ?? (
          <PropertyValue
            {...pair(property, value)}
            projectId={projectId}
            workspaceId={workspaceId}
            iconOnly={iconOnly}
          />
        )
      }
    >
      <PropertyChoices
        property={property}
        value={value}
        projectId={projectId}
        workspaceId={workspaceId}
        mixed={mixed}
        onPick={(next) => {
          setOpen(false);
          if (mixed || next !== value) onChange(next);
        }}
      />
    </PropertyPopover>
  );
}
// The Epics to join and leave. An edit names only what changed, so it keeps Epics that were added
// meanwhile and those that only some tickets of a selection hold.
export type EpicEdit = { add: string[]; remove: string[] };
export const editEpics = (epicIds: readonly string[], { add, remove }: EpicEdit) => [
  ...epicIds.filter((id) => !remove.includes(id)),
  ...add.filter((id) => !epicIds.includes(id)),
];
// A ticket's Epics, for those who can read its workspace's Epics or another workspace's that allow
// it. Choices toggle and apply together when the popover closes.
export function EpicProperty({
  projectId = "",
  value,
  some = [],
  onChange,
  children,
  ...control
}: PropertyControl & {
  value: readonly string[];
  // Epics that only part of a selection belongs to.
  some?: readonly string[];
  onChange: (edit: EpicEdit) => void;
}) {
  // Enabled even without a value: Epics of other workspaces decide whether a direct project member
  // outside this workspace sees the property at all.
  const { readable, epics } = useEpics(projectId),
    [open, setOpen] = useState(false),
    [draft, setDraft] = useState<ReadonlyMap<string, boolean>>(new Map());
  if (!readable) return null;
  const { variant = "pill" } = control,
    attached = [...value, ...some],
    label = propertyLabels.epic,
    noEpic = t("ticket.property.noEpic"),
    checked = (id: string): boolean | "mixed" =>
      draft.get(id) ?? (value.includes(id) || (some.includes(id) ? "mixed" : false));
  function toggle(next: boolean) {
    setOpen(next);
    if (next) return setDraft(new Map());
    const edit = {
      add: [...draft].flatMap(([id, on]) => (on && !value.includes(id) ? [id] : [])),
      remove: [...draft].flatMap(([id, on]) => (!on && attached.includes(id) ? [id] : [])),
    };
    if (edit.add.length || edit.remove.length) onChange(edit);
  }
  // An archived Epic takes no new tickets, but one that holds this ticket can still be left. So can
  // an Epic the reader cannot open, which has no title here.
  const choices = [
    ...epics.filter((epic) => !epic.archived || attached.includes(epic.id)),
    ...attached
      .filter((id) => !epics.some((epic) => epic.id === id))
      .map((id) => ({ id, title: label, archived: false })),
  ];
  return (
    <div className="flex min-w-0 gap-1">
      <div className="grid min-w-0 flex-1">
        <PropertyPopover
          {...control}
          label={label}
          open={open}
          onOpenChange={toggle}
          top={value.length > 1}
          className={cn(
            variant === "row" && "h-auto min-h-7 self-stretch py-0",
            variant === "cell" && "h-auto min-h-6",
            variant === "pill" && "h-auto min-h-7 max-w-96 py-1",
            control.className,
          )}
          shown={
            children ?? (
              <EpicValue projectId={projectId} value={value} stacked={variant === "row"} />
            )
          }
        >
          <ChoiceList
            placeholder={t("ticket.property.set", { label })}
            searchLabel={t("ticket.property.search", { label })}
            choices={[
              {
                value: "",
                label: noEpic,
                node: <EpicValue projectId={projectId} value={[]} />,
                checked: !attached.length && ![...draft.values()].includes(true),
              },
              ...choices.map((epic) => ({
                value: epic.id,
                label: epicLabel(epic) ?? epic.title,
                node: (
                  <>
                    <EpicValue projectId={projectId} value={[epic.id]} />
                    {epic.archived && (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {t("detail.page.archived")}
                      </span>
                    )}
                  </>
                ),
                checked: checked(epic.id),
              })),
            ]}
            onPick={(id) => {
              if (id) return setDraft(new Map(draft).set(id, checked(id) !== true));
              setOpen(false);
              if (attached.length) onChange({ add: [], remove: attached });
            }}
          />
        </PropertyPopover>
      </div>
      {variant === "row" && value.length > 0 && (
        <div className="flex flex-col">
          {value.map((id) => {
            const epic = epics.find((item) => item.id === id);
            return epic ? (
              <IconButton
                key={id}
                label={t("detail.epic.open", { title: epicLabel(epic) })}
                size="icon-sm"
                render={
                  // An Epic of another workspace opens there.
                  <Link
                    to="/workspaces/$workspaceId/epics/$epicId"
                    params={{ workspaceId: epic.workspaceId, epicId: id }}
                  />
                }
              >
                <ExternalLink />
              </IconButton>
            ) : (
              <span key={id} className="size-7 max-md:size-11" />
            );
          })}
        </div>
      )}
    </div>
  );
}
// Extends the picker content so closed controls do not subscribe to option queries.
function PropertyChoices<P extends ChoiceName>({
  property,
  value,
  projectId,
  workspaceId,
  mixed,
  onPick,
}: {
  property: P;
  value: PropertyValues[P];
  projectId: string;
  workspaceId?: string | undefined;
  mixed: boolean;
  onPick: (next: PropertyValues[P]) => void;
}) {
  const options = usePropertyOptions(property, projectId, true, workspaceId);
  const label = propertyLabels[property];
  return (
    <ChoiceList
      placeholder={
        property === "assignee"
          ? t("ticket.property.assignTo")
          : t("ticket.property.set", { label })
      }
      searchLabel={t("ticket.property.search", { label })}
      choices={options.map((option) => ({
        ...option,
        node: (
          <PropertyValue
            {...pair(property, option.value)}
            projectId={projectId}
            workspaceId={workspaceId}
          />
        ),
        checked: !mixed && option.value === value,
      }))}
      onPick={onPick}
    />
  );
}
// The searchable list inside every property popover. With nine choices or fewer, a digit picks one.
function ChoiceList<V>({
  choices,
  placeholder,
  searchLabel,
  onPick,
}: {
  // `mixed` marks a choice that only part of a selection holds.
  choices: (Option<V> & { node: ReactNode; checked: boolean | "mixed" })[];
  placeholder: string;
  searchLabel: string;
  onPick: (value: V) => void;
}) {
  const numbered = choices.length <= 9;
  return (
    <Command>
      <CommandInput
        placeholder={placeholder}
        aria-label={searchLabel}
        autoFocus
        onKeyDown={(event) => {
          const choice = /^[1-9]$/.test(event.key) ? choices[Number(event.key) - 1] : undefined;
          if (!choice || event.currentTarget.value || !numbered) return;
          event.preventDefault();
          onPick(choice.value);
        }}
      />
      <CommandList>
        {choices.map((choice, index) => {
          const CheckIcon = choice.checked === "mixed" ? Minus : Check;
          return (
            <CommandItem
              key={String(choice.value)}
              value={choice.label}
              keywords={choice.keywords ?? []}
              aria-checked={choice.checked}
              onSelect={() => onPick(choice.value)}
            >
              {choice.node}
              {numbered && (
                <kbd className="ml-auto text-[10px] text-muted-foreground" aria-hidden="true">
                  {index + 1}
                </kbd>
              )}
              {choice.checked && <CheckIcon className={numbered ? "" : "ml-auto"} />}
            </CommandItem>
          );
        })}
        <CommandEmpty>{t("ticket.property.noMatches")}</CommandEmpty>
      </CommandList>
    </Command>
  );
}

// Applies an edit to a cached ticket.
export function applyPatch<T extends TicketListRow>(
  row: T,
  { customFields, ...rest }: TicketChange,
): T {
  // The server derives the first Epic; the cached row shows the same until it answers.
  if (rest.epicIds) row = { ...row, epicId: rest.epicIds[0] ?? null };
  if (!customFields) return { ...row, ...rest };
  const values = { ...row.customFields };
  for (const [id, value] of Object.entries(customFields))
    if (value === null) delete values[id];
    else values[id] = value;
  return { ...row, ...rest, customFields: values };
}
// Shared mutation wrapper so every inline edit reports failures the same way.
// `target` edits another ticket than the hook's own, e.g. the one dropped on a board lane.
export function useTicketChange(ticket?: Pick<Ticket, "id" | "projectId" | "version">) {
  const update = useOperation("update_ticket");
  const cache = useQueryClient();
  return {
    pending: update.isPending,
    change: (
      changes: Partial<PropertyValues> & Omit<TicketChange, "status">,
      target: Pick<Ticket, "id" | "projectId" | "version"> | undefined = ticket,
    ) => {
      if (!target) return Promise.resolve();
      const { assignee, epic, status, ...rest } = changes;
      const patch = {
        ...rest,
        ...(status === undefined ? {} : writers.status(status)),
        ...(assignee === undefined ? {} : { assigneeId: assignee }),
        ...(epic === undefined ? {} : writers.epic(epic)),
      };
      // Long text belongs only to the detail cache, even during optimistic checklist edits.
      const { description: _description, acceptanceCriteria: _criteria, ...rowPatch } = patch;
      // Show the edit at once in project lists and My work; the success invalidation or the
      // failure refetch settles it.
      for (const queryKey of [
        api.query("list_tickets", { projectId: target.projectId }).queryKey.slice(0, 3),
        api.query("list_my_work", {}).queryKey.slice(0, 3),
      ])
        cache.setQueriesData<{ items: TicketListRow[] }>(
          { queryKey },
          (page) =>
            page && {
              ...page,
              items: page.items.map((row) =>
                row.id === target.id ? applyPatch(row, rowPatch) : row,
              ),
            },
        );
      cache.setQueriesData<Output<"get_ticket">>(
        {
          queryKey: api.query("get_ticket", { projectId: target.projectId, ticketId: target.id })
            .queryKey,
        },
        (data) => data && { ...data, ticket: applyPatch(data.ticket, patch) },
      );
      return update
        .mutateAsync({
          projectId: target.projectId,
          ticketId: target.id,
          expectedVersion: target.version,
          changes: patch,
        })
        .catch((error: unknown) => {
          reportError(error);
        });
    },
  };
}

// Labels or scopes as a composer pill or a sidebar row: the tags show on the trigger, the editor
// opens in a popover. `replace` drafts the set and applies it once, for editing a selection.
export function TagsProperty({
  kind = "label",
  value,
  onChange,
  variant = "pill",
  replace = false,
  mixed = false,
  disabled = false,
  choicesOnly = false,
  className,
  textClassName,
}: {
  kind?: "label" | "scope";
  value: string[];
  onChange: (tags: string[]) => void;
  variant?: "pill" | "row";
  replace?: boolean;
  // The selection's tags differ: the trigger says so and the draft starts empty.
  mixed?: boolean;
  disabled?: boolean;
  // Only labels of the provided catalog, as an Epic takes.
  choicesOnly?: boolean;
  className?: string;
  // Styles the trigger's text, e.g. to leave only the icon on narrow toolbars.
  textClassName?: string;
}) {
  const [open, setOpen] = useState(false),
    [draft, setDraft] = useState<string[]>([]);
  const label = kind === "label" ? t("ticket.tags.labels") : t("ticket.tags.scopes"),
    current = mixed ? [] : value,
    shown = variant === "pill" ? current.slice(0, 3) : current,
    hidden = current.length - shown.length;
  const trigger = (
    <PopoverTrigger
      disabled={disabled}
      render={
        <Button
          variant="ghost"
          size="sm"
          className={cn(
            "max-w-full min-w-0 justify-start font-normal",
            variant === "pill" && "h-7 max-w-96 border border-transparent px-2 hover:border-border",
            variant === "row" && "h-auto min-h-7 w-full px-2 py-1",
            className,
          )}
          aria-label={
            mixed
              ? t("ticket.tags.editMixed", { label })
              : current.length
                ? t("ticket.tags.editValues", { label, tags: formatList(current) })
                : t("ticket.tags.edit", { label })
          }
        />
      }
    >
      {variant === "pill" && (
        <Tag className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      {current.length === 0 ? (
        <span className={cn("text-muted-foreground", textClassName)}>
          {mixed
            ? t("ticket.tags.mixed", { label })
            : variant === "pill"
              ? label
              : t("ticket.tags.none", { label })}
        </span>
      ) : (
        <span className={cn("flex min-w-0 flex-wrap items-center gap-1", textClassName)}>
          {shown.map((tag) => (
            <TicketTag key={tag} tag={tag} kind={kind} className="max-w-28">
              <span dir="auto" className="truncate">
                {tag}
              </span>
            </TicketTag>
          ))}
          {hidden > 0 && <span className="text-xs text-muted-foreground">+{hidden}</span>}
        </span>
      )}
    </PopoverTrigger>
  );
  function apply(tags: string[]) {
    setOpen(false);
    onChange(tags);
  }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(current);
        setOpen(next);
      }}
    >
      {variant === "row" ? (
        <PropertyRow label={label} top>
          {trigger}
        </PropertyRow>
      ) : (
        trigger
      )}
      <PopoverContent align="start" className="w-[min(24rem,calc(100vw-2rem))] p-3">
        {replace ? (
          <>
            {mixed && (
              <p className="mb-2 text-xs text-muted-foreground">
                {t("ticket.tags.mixedNote", { label })}
              </p>
            )}
            <TagInput label={label} kind={kind} value={draft} onChange={setDraft} />
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={!mixed && !value.length}
                onClick={() => apply([])}
              >
                {t("ticket.tags.clear", { label })}
              </Button>
              <Button
                size="sm"
                disabled={!draft.length || (!mixed && draft.join("\n") === value.join("\n"))}
                onClick={() => apply(draft)}
              >
                {t("ticket.tags.replace", { label })}
              </Button>
            </div>
          </>
        ) : (
          // A save in progress holds the next edit back, which would carry the old version.
          <fieldset disabled={disabled} className="contents">
            <TagInput
              label={label}
              kind={kind}
              value={value}
              onChange={onChange}
              choicesOnly={choicesOnly}
              emptyText={t("ticket.tags.none", { label })}
            />
          </fieldset>
        )}
      </PopoverContent>
    </Popover>
  );
}

export const customFieldIcons: Record<CustomFieldType, typeof Bug> = {
  text: Type,
  number: Hash,
  date: CalendarDays,
  checkbox: SquareCheck,
  select: CircleChevronDown,
  multiselect: ListChecks,
};
// One read of a project's field definitions; every view of its tickets shares the cached query.
export function useCustomFields(projectId: string | undefined) {
  return useQuery({
    ...api.query("list_custom_fields", { projectId: projectId ?? "" }),
    enabled: !!projectId,
  });
}
// One renderer for a custom field value: choices as colored tags, a checked box, or the shared
// text from the contracts package.
export function FieldValue({ field, value }: { field: CustomField; value: StoredValue }) {
  if (field.type === "select" || field.type === "multiselect")
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-1">
        {(Array.isArray(value) ? value : [String(value)]).map((optionId) => {
          const option = field.options.find((choice) => choice.id === optionId),
            name = option?.name ?? t("common.customField.removedOption");
          return (
            <TicketTag
              key={optionId}
              tag={name}
              color={option?.color ?? "gray"}
              className="max-w-40"
            >
              <span dir="auto" className="truncate">
                {name}
              </span>
            </TicketTag>
          );
        })}
      </span>
    );
  if (field.type === "checkbox")
    return (
      <span className="inline-flex items-center gap-1.5">
        <SquareCheck className="size-3.5 text-primary" aria-hidden="true" />
        {t("common.customField.checked")}
      </span>
    );
  // Wraps rather than truncates, so a trigger sized to its content keeps the text.
  return <span className="break-words">{formatCustomFieldValue(field, value)}</span>;
}
// Calendar days are stored as YYYY-MM-DD and picked in the local calendar.
const toDay = (value: StoredValue | null | undefined) =>
  typeof value === "string" && value ? parseISO(value) : null;
// A custom field as a composer pill, a sidebar row, or a list cell. Choices pick from a searchable
// list (a multi-select applies when its popover closes), text and numbers edit in a popover, dates
// reuse the date picker, and a checkbox toggles in place. `mixed` marks a selection's differing values.
export function CustomFieldProperty({
  field,
  value,
  onChange,
  variant = "pill",
  disabled = false,
  mixed = false,
  align = "start",
}: {
  field: CustomField;
  value: StoredValue | null | undefined;
  onChange: (value: StoredValue | null) => void;
  variant?: "pill" | "row" | "cell";
  disabled?: boolean;
  mixed?: boolean;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false),
    [draft, setDraft] = useState<string[]>([]),
    [text, setText] = useState("");
  const Icon = customFieldIcons[field.type],
    current = mixed ? null : (value ?? null);
  // A pill names its field; a row has a label and a cell a column header. An empty list cell stays
  // out of sight until its row is hovered or the editor is focused, and narrow lists leave it out.
  const empty = current === null,
    quiet =
      variant === "cell" && empty && !mixed
        ? "opacity-0 focus-visible:opacity-100 data-[popup-open]:opacity-100 [.ticket-row:hover_&]:opacity-100 @max-[850px]:hidden"
        : "",
    checked = field.type === "checkbox" && current === true,
    ShownIcon = field.type === "checkbox" && !checked ? Square : Icon;
  const shown = (
    <span className={cn("inline-flex items-center gap-1.5", empty && "text-muted-foreground")}>
      {(variant !== "row" || field.type === "checkbox") && (
        <ShownIcon
          className={cn("size-3.5 shrink-0", checked ? "text-primary" : "text-muted-foreground")}
          aria-hidden="true"
        />
      )}
      {variant === "pill" && (
        <span dir="auto" className="truncate">
          {field.name}
        </span>
      )}
      {field.type === "checkbox" ? (
        variant === "row" &&
        (mixed
          ? t("ticket.field.mixed")
          : checked
            ? t("common.customField.checked")
            : t("ticket.field.unchecked"))
      ) : empty ? (
        variant === "row" && (mixed ? t("ticket.field.mixed") : t("ticket.field.noValue"))
      ) : (
        <FieldValue field={field} value={current} />
      )}
    </span>
  );
  const row = (control: ReactNode) =>
    variant === "row" ? <PropertyRow label={field.name}>{control}</PropertyRow> : control;
  if (field.type === "date")
    return (
      <DatePicker
        variant={variant === "row" ? "row" : "pill"}
        label={field.name}
        placeholder={
          variant === "row"
            ? mixed
              ? t("ticket.field.mixed")
              : t("ticket.field.noValue")
            : variant === "pill"
              ? field.name
              : ""
        }
        value={toDay(current)}
        mixed={mixed}
        disabled={disabled}
        className={variant === "cell" ? cn(triggerClass.cell, quiet) : undefined}
        onChange={(date) => onChange(date ? format(date, "yyyy-MM-dd") : null)}
      />
    );
  if (field.type === "checkbox")
    return row(
      <Button
        variant="ghost"
        size={variant === "cell" ? "xs" : "sm"}
        role="checkbox"
        aria-checked={mixed ? "mixed" : checked}
        aria-label={field.name}
        disabled={disabled}
        className={cn(triggerClass[variant], quiet)}
        onClick={() => onChange(mixed || !checked ? true : null)}
      >
        {shown}
      </Button>,
    );
  const choices = field.type === "select" || field.type === "multiselect";
  const selected = Array.isArray(current) ? current : [];
  function toggle(next: boolean) {
    if (next) {
      setDraft(mixed ? [] : selected);
      setText(current === null ? "" : String(current));
    } else if (
      field.type === "multiselect" &&
      (mixed ? draft.length > 0 : JSON.stringify(draft) !== JSON.stringify(selected))
    )
      onChange(draft.length ? draft : null);
    setOpen(next);
  }
  function save() {
    const trimmed = text.trim();
    toggle(false);
    if (!trimmed) return onChange(null);
    onChange(field.type === "number" ? Number(trimmed) : trimmed);
  }
  return (
    <Popover open={open} onOpenChange={toggle}>
      {row(
        <PopoverTrigger
          disabled={disabled}
          render={
            <Button
              variant="ghost"
              size={variant === "cell" ? "xs" : "sm"}
              {...(choices ? { role: "combobox", "aria-expanded": open } : {})}
              aria-label={field.name}
              className={cn(
                triggerClass[variant],
                variant === "row" && "h-auto min-h-7 py-1",
                quiet,
              )}
            />
          }
        >
          {shown}
        </PopoverTrigger>,
      )}
      <PopoverContent
        align={align}
        className={choices ? "w-60 p-0" : "w-[min(18rem,calc(100vw-2rem))] p-3"}
      >
        {choices ? (
          <ChoiceList
            placeholder={t("ticket.property.set", { label: field.name })}
            searchLabel={t("ticket.property.search", { label: field.name })}
            choices={[
              {
                value: "",
                label: t("ticket.field.noValue"),
                node: <span className="text-muted-foreground">{t("ticket.field.noValue")}</span>,
                checked: !mixed && current === null,
              },
              ...field.options.map((option) => ({
                value: option.id,
                label: option.name,
                node: <FieldValue field={field} value={option.id} />,
                checked:
                  field.type === "multiselect" ? draft.includes(option.id) : current === option.id,
              })),
            ]}
            onPick={(optionId) => {
              if (field.type === "multiselect" && optionId) {
                setDraft(
                  draft.includes(optionId)
                    ? draft.filter((item) => item !== optionId)
                    : [...draft, optionId],
                );
                return;
              }
              setOpen(false);
              if (mixed || (optionId || null) !== current) onChange(optionId || null);
            }}
          />
        ) : (
          <div className="flex flex-col gap-2">
            <Input
              label={field.name}
              labelHidden
              autoFocus
              type={field.type === "number" ? "number" : "text"}
              step={field.type === "number" ? "any" : undefined}
              maxLength={1000}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                // The popover renders outside the composer form, but React still bubbles to it.
                event.preventDefault();
                event.stopPropagation();
                save();
              }}
            />
            <div className="flex justify-end gap-2">
              {current !== null && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    toggle(false);
                    onChange(null);
                  }}
                >
                  {t("common.action.clear")}
                </Button>
              )}
              <Button size="sm" onClick={save}>
                {t("common.action.save")}
              </Button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
// A ticket's custom fields as composer pills or sidebar rows. A new ticket shows each field's
// default until the author sets or clears it; an existing ticket shows only stored values.
export function CustomFieldProperties({
  projectId,
  values,
  isNew = false,
  onChange,
  variant,
  disabled = false,
}: {
  projectId: string;
  values: Record<string, StoredValue | null>;
  isNew?: boolean;
  onChange: (fieldId: string, value: StoredValue | null) => void;
  variant: "pill" | "row";
  disabled?: boolean;
}) {
  const fields = useCustomFields(projectId);
  return fields.data?.map((field) => (
    <CustomFieldProperty
      key={field.id}
      field={field}
      variant={variant}
      disabled={disabled}
      value={isNew && !Object.hasOwn(values, field.id) ? field.defaultValue : values[field.id]}
      onChange={(value) => onChange(field.id, value)}
    />
  ));
}

// Target project of a new ticket, chosen from the active workspace's projects the user can write
// to. Kept apart from TicketProperty because a project is not an editable ticket field: its values
// feed update_ticket patches through useTicketChange and the selection toolbar.
export function ProjectProperty({
  value,
  onChange,
  variant = "pill",
  disabled = false,
  exclude,
  placeholder = t("ticket.project.placeholder"),
}: {
  value: string;
  onChange: (projectId: string) => void;
  variant?: "pill" | "row";
  disabled?: boolean;
  // A project left out of the choices, such as the one a ticket is moving from.
  exclude?: string;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const projects = useProjects(),
    project = projects.data?.find((item) => item.id === value);
  const trigger = (
    <PopoverTrigger
      disabled={disabled}
      render={
        <Button
          variant="ghost"
          size="sm"
          role="combobox"
          aria-label={t("ticket.project.label")}
          aria-expanded={open}
          className={triggerClass[variant]}
        />
      }
    >
      {project && <ProjectIcon project={project} className="size-4 rounded" />}
      <span className="truncate">{project?.name ?? t("ticket.project.label")}</span>
    </PopoverTrigger>
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {variant === "row" ? (
        <PropertyRow label={t("ticket.project.label")}>{trigger}</PropertyRow>
      ) : (
        trigger
      )}
      <PopoverContent align="start" className="w-64 p-0">
        <Command>
          <CommandInput
            placeholder={placeholder}
            aria-label={t("ticket.project.search")}
            autoFocus
          />
          <CommandList>
            {projects.data
              ?.filter((item) => item.id !== exclude)
              .map((item) => (
                <WritableProject
                  key={item.id}
                  project={item}
                  selected={item.id === value}
                  onSelect={() => {
                    setOpen(false);
                    if (item.id !== value) onChange(item.id);
                  }}
                />
              ))}
            <CommandEmpty>{t("ticket.property.noMatches")}</CommandEmpty>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
function WritableProject({
  project,
  selected,
  onSelect,
}: {
  project: Output<"list_projects">[number];
  selected: boolean;
  onSelect: () => void;
}) {
  if (!useProjectAccess(project.id).canWrite) return null;
  return (
    <CommandItem value={`${project.name} ${project.key}`} onSelect={onSelect}>
      <ProjectIcon project={project} className="size-4 rounded" />
      <span dir="auto" className="truncate">
        {project.name}
      </span>
      {selected && <Check className="ml-auto" />}
    </CommandItem>
  );
}
