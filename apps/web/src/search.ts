import { z } from "zod";
import {
  accountSections,
  adminSections,
  workspaceSections,
  projectSections,
  ticketLayouts,
} from "@kanvil/contracts/navigation";
export { accountSections, adminSections, workspaceSections, projectSections };
import {
  filterKey,
  filterList,
  notificationCategories,
  searchResultTypes,
  ticketFilter,
  ticketPredicates,
  type FilterField,
  type SavedView,
} from "@kanvil/contracts";
import { labelTable, t } from "@kanvil/contracts/i18n";
// The ticket open in a preview sheet, and its project on pages that span projects.
const previewFields = {
  peek: z.string().min(1).max(80).optional().catch(undefined),
  peekProject: z.string().min(1).max(80).optional().catch(undefined),
};
// Every page carries them, so a ticket reference anywhere opens the preview over it.
export const previewSearchSchema = z.object(previewFields);
// The day a calendar or timeline shows, as yyyy-MM-dd. Like the preview, it never changes which
// tickets a saved view matches.
const periodFields = {
  period: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .catch(undefined),
};
// The active saved view ID, or "all" for an explicit empty filter that overrides a personal default.
const viewFields = {
  view: z
    .union([z.literal("all"), z.uuid()])
    .optional()
    .catch(undefined),
};
export const searchSchema = ticketFilter.extend({
  offset: z.coerce.number().int().min(0).catch(0).default(0),
  ...previewFields,
  ...periodFields,
  ...viewFields,
});
export type TicketSearch = z.output<typeof searchSchema>;
// Route search schema for project lists: leaves defaults omitted from bare URLs so bare
// `/projects/$id` stays distinguishable from explicit filters (including explicit empty filters).
export const projectSearchSchema = z
  .object({
    ...ticketFilter.shape,
    archived: ticketFilter.shape.archived.unwrap().optional().catch(undefined),
    sort: ticketFilter.shape.sort.unwrap().optional().catch(undefined),
    offset: z.coerce.number().int().min(0).optional().catch(undefined),
    ...previewFields,
    ...periodFields,
    ...viewFields,
  })
  .strict();
export type ProjectRouteSearch = z.output<typeof projectSearchSchema>;
const filterKeys = new Set(Object.keys(ticketFilter.shape));
// Strips route-only fields (offset, preview, period, view, projectId) down to the saved filter contract.
export function ticketFilterOf(input: unknown) {
  const raw = z.record(z.string(), z.unknown()).parse(input);
  return ticketFilter.parse(
    Object.fromEntries(Object.entries(raw).filter(([key]) => filterKeys.has(key))),
  );
}
// Whether a raw URL query string explicitly specifies any filter, sort, or view choice.
// Bare project URLs (or ones carrying only preview/period/offset) let a personal default apply.
export function hasExplicitTicketFilter(searchStr: string) {
  const params = new URLSearchParams(searchStr);
  if (params.has("view")) return true;
  for (const key of params.keys()) if (filterKeys.has(key)) return true;
  return false;
}
// Two filters mean the same thing when their normalized predicates and options match, so a view
// saved with a single value still matches the same filter chosen as a one-item list.
export function filterIdentity(input: unknown) {
  const { q, parentId, archived, due, sort, order, ...values } = ticketFilterOf(input);
  // Values within a predicate are a set: order of selection does not change the filter.
  const predicates = ticketPredicates(values).map((predicate) => ({
    ...predicate,
    values: predicate.values.toSorted(),
  }));
  return JSON.stringify([predicates, q, parentId, archived, due, sort, order]);
}
// Resolves the active saved view by stable ID first (even after filters diverge), falling back to
// normalized filter matching for deep links without a `view` parameter.
export function resolveActiveView(views: readonly SavedView[] | undefined, search: TicketSearch) {
  if (!views?.length || search.view === "all") return { activeView: undefined, modified: false };
  const current = filterIdentity(search);
  if (search.view) {
    const byId = views.find((view) => view.id === search.view);
    if (byId) return { activeView: byId, modified: filterIdentity(byId.filters) !== current };
  }
  const byFilters = views.find((view) => filterIdentity(view.filters) === current);
  return { activeView: byFilters, modified: false };
}
// Whether a value passes one field's include and exclude lists.
export function matchesFilter(search: TicketSearch, field: FilterField, value: string) {
  const included: string[] = filterList(search[field]),
    excluded: string[] = filterList(search[filterKey(field, "none")]);
  return (!included.length || included.includes(value)) && !excluded.includes(value);
}
export const resultsSearchSchema = z.object({
  q: z.string().trim().max(200).optional().catch(undefined),
  type: z.enum(searchResultTypes).optional().catch(undefined),
  offset: z.coerce.number().int().min(0).max(1000).catch(0).default(0),
});
// My work spans projects, so search, project, and ordering apply; project-only filters are dropped.
export const workSearchSchema = projectSearchSchema
  .extend({
    projectId: z.uuid().optional().catch(undefined),
  })
  .transform(({ q, sort, order, peek, peekProject, projectId }): WorkRouteSearch => ({
    ...(q !== undefined ? { q } : {}),
    ...(sort !== undefined ? { sort } : {}),
    ...(order !== undefined ? { order } : {}),
    ...(peek !== undefined ? { peek } : {}),
    ...(peekProject !== undefined ? { peekProject } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  }));
export type WorkRouteSearch = ProjectRouteSearch & { projectId?: string | undefined };
export type WorkSearch = TicketSearch & { projectId?: string | undefined };
// Inbox: which entries show, active filters, and the ticket open in its preview sheet.
export const inboxSearchSchema = z.object({
  ...previewFields,
  view: z.enum(["unread", "mentions", "all"]).catch("unread").default("unread"),
  projectId: z.uuid().optional().catch(undefined),
  category: z.enum(notificationCategories).optional().catch(undefined),
});
export type InboxSearch = z.output<typeof inboxSearchSchema>;
// The Epics list keeps Epics with any chosen label and a ticket in any chosen project.
export const epicSearchSchema = previewSearchSchema.extend({
  label: ticketFilter.shape.label.catch(undefined),
  project: z
    .union([z.uuid(), z.array(z.uuid()).min(1)])
    .optional()
    .catch(undefined),
});
export type EpicSearch = z.output<typeof epicSearchSchema>;
export const ticketDensitySchema = z.enum(["compact", "comfortable"]);
export type TicketDensity = z.output<typeof ticketDensitySchema>;
export const ticketLabelDisplaySchema = z.enum(["compact", "all"]);
export type TicketLabelDisplay = z.output<typeof ticketLabelDisplaySchema>;
export const ticketGroupingSchema = z.enum(["status", "none"]);
// Project lists render as a table, a board of status lanes, a month calendar, or a timeline.
export const ticketLayoutSchema = z.enum(ticketLayouts);
export type TicketLayout = z.output<typeof ticketLayoutSchema>;
// My work spans projects, so it groups by due date or project instead of status.
export const workGroupingSchema = z.enum(["due", "project", "none"]);
export type TicketGrouping =
  | z.output<typeof ticketGroupingSchema>
  | z.output<typeof workGroupingSchema>;
// Ticket list columns a person can show or hide, in table order.
export const ticketColumnLabels = labelTable(
  [
    "key",
    "labels",
    "scopes",
    "status",
    "priority",
    "difficulty",
    "kind",
    "assigneeId",
    "epicIds",
    "startAt",
    "dueAt",
    "createdAt",
    "updatedAt",
  ] as const,
  (column) => t(`shell.column.${column}`),
);

// A custom field's list column; its visibility is kept with the built-in columns.
export const customFieldColumn = (fieldId: string) => `field:${fieldId}`;

export const authSearchSchema = z.object({
  error: z.string().optional().catch(undefined),
});
export const settingsSearchSchema = authSearchSchema.extend({
  section: z.enum(accountSections).catch("account").default("account"),
});
export const adminSearchSchema = z.object({
  section: z.enum(adminSections).catch("general").default("general"),
});

export const groupSettingsSearchSchema = z.object({
  section: z.enum(workspaceSections).catch("general").default("general"),
});
export const projectSettingsSearchSchema = groupSettingsSearchSchema.extend({
  section: z.enum(projectSections).catch("general").default("general"),
});
