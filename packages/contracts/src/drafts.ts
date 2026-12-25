import { z } from "zod";
import { t } from "./i18n/index.ts";
import {
  customFieldOptionLimit,
  customFieldValueSchema,
  dueDate,
  operations,
  states,
  epicLimit,
  ticketFields,
  type CustomField,
  type CustomFieldValue,
  type Ticket,
  type TicketListRow,
  type WorkflowState,
} from "./index.ts";

// Numeric text stays intact while typing (including '-' and a trailing decimal point).
// Only form submission converts it to the strict stored-value contract.
export function parseCustomFieldDraft(
  field: Pick<CustomField, "type" | "options">,
  value: CustomFieldValue | null,
) {
  const normalized =
    field.type === "number" && typeof value === "string"
      ? value.trim()
        ? Number(value)
        : null
      : value;
  return customFieldValueSchema(field).parse(normalized);
}
// A mixed selection must not present its first ticket's value as everyone's.
export function sharedTicketValue<T, Row extends TicketListRow = Ticket>(
  selected: Row[],
  read: (ticket: Row) => T,
) {
  const [first, ...rest] = selected.map(read),
    key = JSON.stringify(first);
  return { value: first!, mixed: rest.some((value) => JSON.stringify(value) !== key) };
}

export const ticketDefaults = z
  .object(operations.create_ticket.input.shape)
  .omit({ projectId: true, requestId: true, uploads: true, blockedBy: true, epicId: true })
  .extend({
    epicIds: ticketFields.shape.epicIds.default([]),
    title: z.string().default(""),
    status: z.enum(states).default("todo"),
    stateId: z.uuid().nullable().default(null),
  })
  .parse({});

export const ticketDraftFieldsSchema = ticketFields.extend({
  title: z.string().max(500),
  parentId: z.string().nullable(),
  // Drafts saved before Epics omit it; `savedFieldsSchema` reads those with a single Epic.
  epicIds: ticketFields.shape.epicIds.default([]),
  // Null until a state is chosen, and in drafts saved before workflows: `status` then decides.
  stateId: z.uuid().nullable().default(null),
  startAt: dueDate.nullable().default(null),
  dueAt: dueDate.nullable().default(null),
  // Drafts saved before custom fields omit them.
  customFields: ticketFields.shape.customFields.default({}),
});
export type TicketDraftFields = z.output<typeof ticketDraftFieldsSchema>;

// Drafts saved before a ticket could have several Epics hold one `epicId`.
const savedFieldsSchema = z.preprocess((value) => {
  if (typeof value !== "object" || value === null || !("epicId" in value)) return value;
  const { epicId, ...fields } = value;
  return { epicIds: epicId ? [epicId] : [], ...fields };
}, ticketDraftFieldsSchema);

export const ticketDraftSchema = z.object({
  fields: savedFieldsSchema,
  // Original server values when the draft was opened or last reconciled against `version`.
  // Legacy drafts saved before three-way merge omit `base`.
  base: savedFieldsSchema.optional(),
  version: z.number().int().positive().optional(),
  // The project a new ticket will be created in, when the author chose one other than where the
  // composer opened. The draft itself stays stored under the opening project.
  projectId: z.uuid().optional(),
  // Inline files staged for a new ticket; creating it claims the ones its text still embeds.
  uploads: z.array(z.uuid()).default([]),
});
export type TicketDraft = z.output<typeof ticketDraftSchema>;

export function createTicketDraft(ticket?: Ticket): TicketDraft {
  if (!ticket) return { fields: ticketDefaults, uploads: [] };
  const fields = ticketDraftFieldsSchema.strip().parse(ticket);
  return {
    fields,
    base: fields,
    version: ticket.version,
    uploads: [],
  };
}
// The fields a saved draft writes. Without a chosen state it writes its status alone, and the
// server picks that category's state.
export function draftFields(fields: unknown) {
  const { stateId, ...rest } = ticketFields
    .extend({ stateId: ticketFields.shape.stateId.nullable() })
    .parse(fields);
  return stateId ? { ...rest, stateId } : rest;
}
export type DraftSubmitFields = ReturnType<typeof draftFields>;

export const splitTags = (value: string) =>
  value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);

// Only staged files still embedded in a new ticket's text may be claimed on creation.
export function claimedDraftUploads(draft: Pick<TicketDraft, "fields" | "uploads">) {
  const { description, acceptanceCriteria } = draft.fields;
  return draft.uploads.filter((id) => description.includes(id) || acceptanceCriteria.includes(id));
}
export function pruneDraftUploads(draft: TicketDraft, removed: readonly string[]): TicketDraft {
  if (!removed.length || !draft.uploads.length) return draft;
  const drop = new Set(removed);
  return {
    ...draft,
    uploads: draft.uploads.filter((id) => !drop.has(id)),
  };
}

export type DraftFieldKey =
  | "title"
  | "description"
  | "acceptanceCriteria"
  | "status"
  | "priority"
  | "kind"
  | "difficulty"
  | "labels"
  | "scopes"
  | "assigneeId"
  | "parentId"
  | "epicIds"
  | "automationReady"
  | "holdReason"
  | "schedule"
  | "archived";

export type DraftConflictKey = DraftFieldKey | `customField:${string}`;
export type DraftChoice = "local" | "server";
export type DraftResolutions = Partial<Record<DraftConflictKey, DraftChoice>>;
export type DraftStatusValue = { status: TicketDraftFields["status"]; stateId: string | null };
export type DraftScheduleValue = { startAt: string | null; dueAt: string | null };
export type DraftConflictConstraint = "schedule" | "required" | "limit";

export interface DraftConflict<T = unknown> {
  key: DraftConflictKey;
  customFieldId?: string;
  missingBase: boolean;
  constraint?: DraftConflictConstraint;
  base?: T;
  local: T;
  server: T;
}

export interface DraftMergeResult {
  /** True when the draft's version differed from the server ticket's version. */
  diverged: boolean;
  /** True when the stored draft lacked a reliable base snapshot for three-way comparison. */
  missingBase: boolean;
  /** True when a legacy draft matched the server version and should store `base` going forward. */
  needsBaseUpgrade: boolean;
  /** Auto-merged fields; any unresolved conflicts keep their local values until resolved. */
  merged: TicketDraftFields;
  autoMergedServer: DraftConflictKey[];
  autoMergedLocal: DraftConflictKey[];
  removedCustomFields: string[];
  conflicts: DraftConflict[];
  server: TicketDraftFields;
  serverVersion: number;
}

export interface DraftValidationIssue {
  field: string;
  code: "schedule" | "workflow_state" | "required" | "invalid";
  message: string;
}
export type DraftValidationResult =
  | { ok: true; values: DraftSubmitFields }
  | { ok: false; issues: DraftValidationIssue[] };

const maxTags = 30;
const setLimits = [
  ["labels", maxTags],
  ["scopes", maxTags],
  ["epicIds", epicLimit],
] as const;

const normalizeOptionalText = (value: string | null) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};
const normalizeTagList = (values: readonly string[]) => [
  ...new Set(values.map((value) => value.trim()).filter(Boolean)),
];
function sameSet(a: readonly string[], b: readonly string[]) {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((item) => set.has(item));
}
function sameInstant(a: string | null, b: string | null) {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Date.parse(a) === Date.parse(b);
}
export function isValidSchedule(startAt: string | null, dueAt: string | null) {
  if (!startAt || !dueAt) return true;
  return Date.parse(startAt) <= Date.parse(dueAt);
}
function sameWorkflow(a: DraftStatusValue, b: DraftStatusValue) {
  if (a.status !== b.status) return false;
  if (a.stateId === null || b.stateId === null) return true;
  return a.stateId === b.stateId;
}
function normalizeCustomValue(
  value: CustomFieldValue | null | undefined,
  field?: Pick<CustomField, "type" | "options">,
): CustomFieldValue | null {
  if (value === undefined || value === null || value === false || value === "") return null;
  if (Array.isArray(value)) {
    const items = [...new Set(value.map((item) => item.trim()).filter(Boolean))];
    return items.length ? items : null;
  }
  if (field?.type === "text" && typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (field?.type === "number" && typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : value;
  }
  return value;
}
function sameCustomValue(
  a: CustomFieldValue | null | undefined,
  b: CustomFieldValue | null | undefined,
  field?: Pick<CustomField, "type" | "options">,
) {
  const left = normalizeCustomValue(a, field),
    right = normalizeCustomValue(b, field);
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) return sameSet(left, right);
  return false;
}
function mergeSet(
  base: readonly string[] | undefined,
  local: readonly string[],
  server: readonly string[],
  limit: number,
):
  | { kind: "same"; value: string[] }
  | { kind: "server"; value: string[] }
  | { kind: "local"; value: string[] }
  | { kind: "merged"; value: string[]; fromServer: boolean; fromLocal: boolean }
  | { kind: "conflict"; constraint?: "limit" } {
  const normLocal = normalizeTagList(local),
    normServer = normalizeTagList(server);
  if (sameSet(normLocal, normServer)) return { kind: "same", value: normServer };
  if (!base) return { kind: "conflict" };
  const normBase = normalizeTagList(base);
  if (sameSet(normLocal, normBase)) return { kind: "server", value: normServer };
  if (sameSet(normServer, normBase)) return { kind: "local", value: normLocal };
  const baseSet = new Set(normBase),
    localSet = new Set(normLocal),
    localRemoved = new Set(normBase.filter((item) => !localSet.has(item))),
    localAdded = normLocal.filter((item) => !baseSet.has(item)),
    combined = [
      ...new Set([...normServer.filter((item) => !localRemoved.has(item)), ...localAdded]),
    ];
  if (combined.length > limit) return { kind: "conflict", constraint: "limit" };
  return {
    kind: "merged",
    value: combined,
    fromServer: !sameSet(combined, normLocal),
    fromLocal: !sameSet(combined, normServer),
  };
}

const scalarKeys = [
  "title",
  "description",
  "acceptanceCriteria",
  "priority",
  "kind",
  "difficulty",
  "assigneeId",
  "parentId",
  "automationReady",
  "holdReason",
  "archived",
] as const;

const toStringArray = (value: CustomFieldValue | null | undefined) =>
  Array.isArray(value) ? value : [];

export function isDraftStatusValue(value: unknown): value is DraftStatusValue {
  return (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    typeof value.status === "string" &&
    "stateId" in value &&
    (value.stateId === null || typeof value.stateId === "string")
  );
}
export function isDraftScheduleValue(value: unknown): value is DraftScheduleValue {
  return (
    typeof value === "object" &&
    value !== null &&
    "startAt" in value &&
    "dueAt" in value &&
    (value.startAt === null || typeof value.startAt === "string") &&
    (value.dueAt === null || typeof value.dueAt === "string")
  );
}
export function isDraftCustomFieldValue(value: unknown): value is CustomFieldValue | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    (Array.isArray(value) && value.every((item) => typeof item === "string"))
  );
}

export function draftConflictKeysForChange(
  changes: Partial<TicketDraftFields>,
  customFieldId?: string,
): DraftConflictKey[] {
  if (customFieldId) return [`customField:${customFieldId}`];
  const keys: DraftConflictKey[] = [];
  if ("title" in changes) keys.push("title");
  if ("description" in changes) keys.push("description");
  if ("acceptanceCriteria" in changes) keys.push("acceptanceCriteria");
  if ("status" in changes || "stateId" in changes) keys.push("status");
  if ("priority" in changes) keys.push("priority");
  if ("kind" in changes) keys.push("kind");
  if ("difficulty" in changes) keys.push("difficulty");
  if ("labels" in changes) keys.push("labels");
  if ("scopes" in changes) keys.push("scopes");
  if ("assigneeId" in changes) keys.push("assigneeId");
  if ("parentId" in changes) keys.push("parentId");
  if ("epicIds" in changes) keys.push("epicIds");
  if ("automationReady" in changes) keys.push("automationReady");
  if ("holdReason" in changes) keys.push("holdReason");
  if ("startAt" in changes || "dueAt" in changes) keys.push("schedule");
  if ("archived" in changes) keys.push("archived");
  return keys;
}

function sameScalar(
  key: (typeof scalarKeys)[number],
  a: TicketDraftFields[(typeof scalarKeys)[number]],
  b: TicketDraftFields[(typeof scalarKeys)[number]],
) {
  if (key === "holdReason") {
    const left = typeof a === "string" ? a : null,
      right = typeof b === "string" ? b : null;
    return normalizeOptionalText(left) === normalizeOptionalText(right);
  }
  return Object.is(a, b);
}

// Reconciles a local editor draft against the latest authorized server ticket.
// Disjoint and identical changes merge automatically; true conflicts and legacy drafts without
// a reliable baseline return explicit per-field conflicts for review.
export function mergeTicketDraft(
  draft: TicketDraft,
  serverTicket: Ticket,
  options?: { customFields?: readonly CustomField[] | undefined },
): DraftMergeResult {
  const server = ticketDraftFieldsSchema.strip().parse(serverTicket);
  const diverged = draft.version !== serverTicket.version;
  const needsBaseUpgrade = draft.base === undefined && !diverged;
  const base = draft.base ?? (needsBaseUpgrade ? server : undefined);
  const missingBase = base === undefined;
  const local: TicketDraftFields =
    needsBaseUpgrade && draft.fields.stateId === null && draft.fields.status === server.status
      ? { ...draft.fields, stateId: server.stateId }
      : draft.fields;
  const merged: TicketDraftFields = {
    ...server,
    customFields: {},
  };
  const autoMergedServer: DraftConflictKey[] = [],
    autoMergedLocal: DraftConflictKey[] = [],
    conflicts: DraftConflict[] = [],
    removedCustomFields: string[] = [];

  function assignScalar(key: (typeof scalarKeys)[number]) {
    const localVal = local[key],
      serverVal = server[key];
    if (sameScalar(key, localVal, serverVal)) {
      Reflect.set(merged, key, localVal);
      return;
    }
    if (!base) {
      Reflect.set(merged, key, localVal);
      conflicts.push({ key, missingBase: true, local: localVal, server: serverVal });
      return;
    }
    const baseVal = base[key];
    if (sameScalar(key, localVal, baseVal)) {
      Reflect.set(merged, key, serverVal);
      autoMergedServer.push(key);
    } else if (sameScalar(key, serverVal, baseVal)) {
      Reflect.set(merged, key, localVal);
      autoMergedLocal.push(key);
    } else {
      Reflect.set(merged, key, localVal);
      conflicts.push({
        key,
        missingBase: false,
        base: baseVal,
        local: localVal,
        server: serverVal,
      });
    }
  }
  for (const key of scalarKeys) assignScalar(key);

  // Linked workflow status: category and workflow state ID stay paired.
  const localStatus: DraftStatusValue = { status: local.status, stateId: local.stateId },
    serverStatus: DraftStatusValue = { status: server.status, stateId: server.stateId };
  if (sameWorkflow(localStatus, serverStatus)) {
    merged.status = serverStatus.status;
    merged.stateId = serverStatus.stateId;
  } else if (!base) {
    merged.status = localStatus.status;
    merged.stateId = localStatus.stateId;
    conflicts.push({
      key: "status",
      missingBase: true,
      local: localStatus,
      server: serverStatus,
    });
  } else {
    const baseStatus: DraftStatusValue = { status: base.status, stateId: base.stateId };
    if (sameWorkflow(localStatus, baseStatus)) {
      merged.status = serverStatus.status;
      merged.stateId = serverStatus.stateId;
      autoMergedServer.push("status");
    } else if (sameWorkflow(serverStatus, baseStatus)) {
      merged.status = localStatus.status;
      merged.stateId = localStatus.stateId;
      autoMergedLocal.push("status");
    } else {
      merged.status = localStatus.status;
      merged.stateId = localStatus.stateId;
      conflicts.push({
        key: "status",
        missingBase: false,
        base: baseStatus,
        local: localStatus,
        server: serverStatus,
      });
    }
  }

  // Linked schedule dates: startAt and dueAt merge disjointly only when startAt <= dueAt holds.
  const localSchedule: DraftScheduleValue = { startAt: local.startAt, dueAt: local.dueAt },
    serverSchedule: DraftScheduleValue = { startAt: server.startAt, dueAt: server.dueAt };
  if (
    sameInstant(localSchedule.startAt, serverSchedule.startAt) &&
    sameInstant(localSchedule.dueAt, serverSchedule.dueAt)
  ) {
    merged.startAt = serverSchedule.startAt;
    merged.dueAt = serverSchedule.dueAt;
  } else if (!base) {
    merged.startAt = localSchedule.startAt;
    merged.dueAt = localSchedule.dueAt;
    conflicts.push({
      key: "schedule",
      missingBase: true,
      local: localSchedule,
      server: serverSchedule,
    });
  } else {
    const baseSchedule: DraftScheduleValue = { startAt: base.startAt, dueAt: base.dueAt };
    const startLocal = !sameInstant(localSchedule.startAt, baseSchedule.startAt),
      startServer = !sameInstant(serverSchedule.startAt, baseSchedule.startAt),
      dueLocal = !sameInstant(localSchedule.dueAt, baseSchedule.dueAt),
      dueServer = !sameInstant(serverSchedule.dueAt, baseSchedule.dueAt);
    const startConflict =
        startLocal && startServer && !sameInstant(localSchedule.startAt, serverSchedule.startAt),
      dueConflict =
        dueLocal && dueServer && !sameInstant(localSchedule.dueAt, serverSchedule.dueAt);
    if (!startConflict && !dueConflict) {
      const mergedStart = startLocal ? localSchedule.startAt : serverSchedule.startAt,
        mergedDue = dueLocal ? localSchedule.dueAt : serverSchedule.dueAt;
      if (isValidSchedule(mergedStart, mergedDue)) {
        merged.startAt = mergedStart;
        merged.dueAt = mergedDue;
        if (startServer || dueServer) autoMergedServer.push("schedule");
        if (startLocal || dueLocal) autoMergedLocal.push("schedule");
      } else {
        merged.startAt = localSchedule.startAt;
        merged.dueAt = localSchedule.dueAt;
        conflicts.push({
          key: "schedule",
          missingBase: false,
          constraint: "schedule",
          base: baseSchedule,
          local: localSchedule,
          server: serverSchedule,
        });
      }
    } else {
      merged.startAt = localSchedule.startAt;
      merged.dueAt = localSchedule.dueAt;
      conflicts.push({
        key: "schedule",
        missingBase: false,
        base: baseSchedule,
        local: localSchedule,
        server: serverSchedule,
      });
    }
  }

  // Sets: disjoint additions and removals merge automatically unless they exceed the field's limit.
  for (const [key, limit] of setLimits) {
    const result = mergeSet(base?.[key], local[key], server[key], limit);
    if (result.kind === "same") merged[key] = result.value;
    else if (result.kind === "server") {
      merged[key] = result.value;
      autoMergedServer.push(key);
    } else if (result.kind === "local") {
      merged[key] = result.value;
      autoMergedLocal.push(key);
    } else if (result.kind === "merged") {
      merged[key] = result.value;
      if (result.fromServer) autoMergedServer.push(key);
      if (result.fromLocal) autoMergedLocal.push(key);
    } else {
      merged[key] = normalizeTagList(local[key]);
      conflicts.push({
        key,
        missingBase,
        ...(result.constraint ? { constraint: result.constraint } : {}),
        ...(base ? { base: normalizeTagList(base[key]) } : {}),
        local: normalizeTagList(local[key]),
        server: normalizeTagList(server[key]),
      });
    }
  }

  // Custom fields: merge each field independently; drop fields deleted from the project.
  const definitions = options?.customFields;
  const fieldIds = new Set<string>([
    ...Object.keys(base?.customFields ?? {}),
    ...Object.keys(local.customFields),
    ...Object.keys(server.customFields),
  ]);
  for (const fieldId of fieldIds) {
    const definition = definitions?.find((item) => item.id === fieldId);
    if (definitions && !definition) {
      removedCustomFields.push(fieldId);
      continue;
    }
    const key: DraftConflictKey = `customField:${fieldId}`;
    const rawLocal = local.customFields[fieldId],
      rawServer = server.customFields[fieldId],
      rawBase = base?.customFields[fieldId];
    const localVal = normalizeCustomValue(rawLocal, definition),
      serverVal = normalizeCustomValue(rawServer, definition),
      baseVal = base ? normalizeCustomValue(rawBase, definition) : undefined;
    const isArrayField =
      definition?.type === "multiselect" ||
      Array.isArray(localVal) ||
      Array.isArray(serverVal) ||
      Array.isArray(baseVal);
    if (isArrayField) {
      const result = mergeSet(
        base ? toStringArray(baseVal) : undefined,
        toStringArray(localVal),
        toStringArray(serverVal),
        customFieldOptionLimit,
      );
      if (result.kind === "same") {
        if (result.value.length) merged.customFields[fieldId] = result.value;
      } else if (result.kind === "server") {
        if (result.value.length) merged.customFields[fieldId] = result.value;
        autoMergedServer.push(key);
      } else if (result.kind === "local") {
        if (result.value.length) merged.customFields[fieldId] = result.value;
        autoMergedLocal.push(key);
      } else if (result.kind === "merged") {
        if (!result.value.length && definition?.required) {
          if (localVal !== null) merged.customFields[fieldId] = localVal;
          conflicts.push({
            key,
            customFieldId: fieldId,
            missingBase: false,
            constraint: "required",
            base: baseVal,
            local: localVal,
            server: serverVal,
          });
        } else {
          if (result.value.length) merged.customFields[fieldId] = result.value;
          if (result.fromServer) autoMergedServer.push(key);
          if (result.fromLocal) autoMergedLocal.push(key);
        }
      } else {
        if (localVal !== null) merged.customFields[fieldId] = localVal;
        conflicts.push({
          key,
          customFieldId: fieldId,
          missingBase,
          ...(result.constraint ? { constraint: result.constraint } : {}),
          ...(base ? { base: baseVal } : {}),
          local: localVal,
          server: serverVal,
        });
      }
      continue;
    }
    if (sameCustomValue(localVal, serverVal, definition)) {
      if (rawLocal !== undefined && rawLocal !== null && localVal !== null)
        merged.customFields[fieldId] = rawLocal;
      else if (serverVal !== null) merged.customFields[fieldId] = serverVal;
      continue;
    }
    if (!base) {
      if (localVal !== null) merged.customFields[fieldId] = rawLocal ?? localVal;
      conflicts.push({
        key,
        customFieldId: fieldId,
        missingBase: true,
        local: localVal,
        server: serverVal,
      });
      continue;
    }
    if (sameCustomValue(localVal, baseVal, definition)) {
      if (serverVal !== null) merged.customFields[fieldId] = serverVal;
      autoMergedServer.push(key);
    } else if (sameCustomValue(serverVal, baseVal, definition)) {
      if (localVal !== null) merged.customFields[fieldId] = rawLocal ?? localVal;
      autoMergedLocal.push(key);
    } else {
      if (localVal !== null) merged.customFields[fieldId] = rawLocal ?? localVal;
      conflicts.push({
        key,
        customFieldId: fieldId,
        missingBase: false,
        base: baseVal,
        local: localVal,
        server: serverVal,
      });
    }
  }

  return {
    diverged,
    missingBase,
    needsBaseUpgrade,
    merged,
    autoMergedServer,
    autoMergedLocal,
    removedCustomFields,
    conflicts,
    server,
    serverVersion: serverTicket.version,
  };
}

export function resolveTicketDraft(merge: DraftMergeResult, resolutions: DraftResolutions) {
  const fields: TicketDraftFields = {
    ...merge.merged,
    customFields: { ...merge.merged.customFields },
  };
  const unresolved: DraftConflict[] = [];
  for (const conflict of merge.conflicts) {
    const choice = resolutions[conflict.key];
    if (choice !== "local" && choice !== "server") {
      unresolved.push(conflict);
      continue;
    }
    const chosen = choice === "server" ? conflict.server : conflict.local;
    if (conflict.key === "status" && isDraftStatusValue(chosen)) {
      fields.status = chosen.status;
      fields.stateId = chosen.stateId;
    } else if (conflict.key === "schedule" && isDraftScheduleValue(chosen)) {
      fields.startAt = chosen.startAt;
      fields.dueAt = chosen.dueAt;
    } else if (conflict.customFieldId && isDraftCustomFieldValue(chosen)) {
      if (chosen === null) delete fields.customFields[conflict.customFieldId];
      else fields.customFields[conflict.customFieldId] = chosen;
    } else {
      Reflect.set(fields, conflict.key, chosen);
    }
  }
  return {
    fields,
    unresolved,
    ready: unresolved.length === 0,
    draft: {
      fields,
      base: merge.server,
      version: merge.serverVersion,
      uploads: [],
    } satisfies TicketDraft,
  };
}

// Keeps prior choices only when the conflict still exists with the same local and server values.
// A newer server edit on that field drops its choice so the user reviews it again.
export function pruneResolutions(
  previous: readonly DraftConflict[],
  next: readonly DraftConflict[],
  resolutions: DraftResolutions,
): DraftResolutions {
  const prevByKey = new Map(previous.map((conflict) => [conflict.key, conflict]));
  const kept: DraftResolutions = {};
  for (const nextConflict of next) {
    const choice = resolutions[nextConflict.key];
    if (!choice) continue;
    const prevConflict = prevByKey.get(nextConflict.key);
    if (!prevConflict) continue;
    if (
      JSON.stringify(prevConflict.server) === JSON.stringify(nextConflict.server) &&
      JSON.stringify(prevConflict.local) === JSON.stringify(nextConflict.local)
    )
      kept[nextConflict.key] = choice;
  }
  return kept;
}

// Revalidates a merged or edited draft before submission, enforcing linked schedule dates,
// project workflow states, and custom field definitions while matching server create/update rules.
export function validateTicketDraft(
  fields: TicketDraftFields,
  options?: {
    serverTicket?: Ticket | undefined;
    customFields?: readonly CustomField[] | undefined;
    workflowStates?: readonly WorkflowState[] | undefined;
  },
): DraftValidationResult {
  const issues: DraftValidationIssue[] = [];
  const nextCustomFields: Record<string, CustomFieldValue | null> = {};
  if (options?.customFields) {
    const known = new Map(options.customFields.map((field) => [field.id, field]));
    const serverCustomFields = options.serverTicket?.customFields;
    for (const [id, raw] of Object.entries(fields.customFields)) {
      const definition = known.get(id);
      if (!definition) continue;
      try {
        const parsed = parseCustomFieldDraft(definition, raw ?? null);
        if (parsed !== null) {
          nextCustomFields[id] = parsed;
        } else if (definition.required) {
          const hadServerValue =
            serverCustomFields !== undefined &&
            normalizeCustomValue(serverCustomFields[id], definition) !== null;
          if (!options.serverTicket || hadServerValue)
            issues.push({
              field: `customField:${id}`,
              code: "required",
              message: t("detail.editor.validationRequired", { field: definition.name }),
            });
        } else if (!options.serverTicket) {
          // Preserve explicit clears on creation so the server does not re-apply the field's default.
          nextCustomFields[id] = null;
        }
      } catch {
        issues.push({
          field: `customField:${id}`,
          code: "invalid",
          message: t("detail.editor.validationInvalidField", { field: definition.name }),
        });
      }
    }
    for (const definition of options.customFields) {
      if (!definition.required || Object.hasOwn(nextCustomFields, definition.id)) continue;
      const alreadyReported = issues.some(
        (issue) => issue.field === `customField:${definition.id}`,
      );
      if (alreadyReported) continue;
      if (options.serverTicket) {
        // Existing tickets may omit a field made required later, but clearing a populated value is invalid.
        const hadServerValue =
          normalizeCustomValue(options.serverTicket.customFields[definition.id], definition) !==
          null;
        if (hadServerValue)
          issues.push({
            field: `customField:${definition.id}`,
            code: "required",
            message: t("detail.editor.validationRequired", { field: definition.name }),
          });
      } else if (
        Object.hasOwn(fields.customFields, definition.id) ||
        definition.defaultValue === null
      ) {
        // New tickets receive the field's default when omitted; require an explicit value only
        // when the author cleared it or the definition has no default.
        issues.push({
          field: `customField:${definition.id}`,
          code: "required",
          message: t("detail.editor.validationRequired", { field: definition.name }),
        });
      }
    }
  } else {
    for (const [id, value] of Object.entries(fields.customFields))
      if (value !== undefined && (value !== null || !options?.serverTicket))
        nextCustomFields[id] = value;
  }

  const parsed = ticketFields
    .extend({ stateId: ticketFields.shape.stateId.nullable() })
    .safeParse({ ...fields, customFields: nextCustomFields });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "fields");
      const label =
        key === "title"
          ? t("detail.field.title")
          : key === "description"
            ? t("detail.field.description")
            : key === "acceptanceCriteria"
              ? t("detail.field.acceptanceCriteria")
              : key === "labels"
                ? t("detail.field.labels")
                : key === "scopes"
                  ? t("detail.field.scopes")
                  : key === "holdReason"
                    ? t("detail.field.holdReason")
                    : key === "startAt"
                      ? t("ticket.date.start")
                      : key === "dueAt"
                        ? t("ticket.date.due")
                        : key === "parentId"
                          ? t("detail.field.parentTicket")
                          : key === "epicIds"
                            ? t("ticket.property.epic")
                            : t("common.error.input");
      issues.push({
        field: key,
        code: key === "title" && !fields.title.trim() ? "required" : "invalid",
        message:
          key === "title" && !fields.title.trim()
            ? t("detail.editor.validationRequired", { field: label })
            : t("detail.editor.validationInvalidField", { field: label }),
      });
    }
  } else {
    if (!isValidSchedule(parsed.data.startAt, parsed.data.dueAt)) {
      issues.push({
        field: "schedule",
        code: "schedule",
        message: t("detail.editor.scheduleConstraint"),
      });
    }
    if (options?.workflowStates?.length && parsed.data.stateId) {
      const state = options.workflowStates.find((item) => item.id === parsed.data.stateId);
      if (!state || state.category !== parsed.data.status) {
        issues.push({
          field: "status",
          code: "workflow_state",
          message: t("detail.editor.validationWorkflowState"),
        });
      }
    }
  }

  if (issues.length || !parsed.success) return { ok: false, issues };
  const { stateId, ...rest } = parsed.data;
  return { ok: true, values: stateId ? { ...rest, stateId } : rest };
}

// Computes the minimal patch against the latest server ticket so unchanged or deleted fields
// are never sent or overwritten.
export function ticketDraftChanges(
  serverTicket: Ticket,
  values: DraftSubmitFields,
  customFields?: readonly CustomField[],
): Partial<z.output<typeof ticketFields>> {
  const server = ticketDraftFieldsSchema.strip().parse(serverTicket);
  const changes: Partial<z.output<typeof ticketFields>> = {};
  for (const key of scalarKeys) {
    const nextVal = values[key],
      serverVal = server[key];
    if (!sameScalar(key, nextVal, serverVal)) Reflect.set(changes, key, nextVal);
  }
  const nextStatus: DraftStatusValue = {
      status: values.status,
      stateId: "stateId" in values ? (values.stateId ?? null) : null,
    },
    serverStatus: DraftStatusValue = { status: server.status, stateId: server.stateId };
  if (!sameWorkflow(nextStatus, serverStatus)) {
    changes.status = nextStatus.status;
    if (nextStatus.stateId) changes.stateId = nextStatus.stateId;
  }
  if (!sameInstant(values.startAt, server.startAt)) changes.startAt = values.startAt;
  if (!sameInstant(values.dueAt, server.dueAt)) changes.dueAt = values.dueAt;
  if (!sameSet(values.labels, server.labels)) changes.labels = values.labels;
  if (!sameSet(values.scopes, server.scopes)) changes.scopes = values.scopes;
  if (!sameSet(values.epicIds, server.epicIds)) changes.epicIds = values.epicIds;

  const known = customFields ? new Map(customFields.map((field) => [field.id, field])) : undefined;
  const fieldIds = new Set<string>([
    ...Object.keys(server.customFields),
    ...Object.keys(values.customFields),
  ]);
  const customDiff: Record<string, CustomFieldValue | null> = {};
  for (const id of fieldIds) {
    if (known && !known.has(id)) continue;
    const def = known?.get(id);
    const nextVal = normalizeCustomValue(values.customFields[id], def),
      serverVal = normalizeCustomValue(server.customFields[id], def);
    if (!sameCustomValue(nextVal, serverVal, def)) customDiff[id] = nextVal;
  }
  if (Object.keys(customDiff).length) changes.customFields = customDiff;
  return changes;
}

export function draftFieldLabel(
  key: DraftConflictKey,
  customFields?: readonly Pick<CustomField, "id" | "name">[],
): string {
  if (key.startsWith("customField:")) {
    const id = key.slice("customField:".length);
    return (
      customFields?.find((field) => field.id === id)?.name ?? t("common.filterField.customField")
    );
  }
  switch (key) {
    case "title":
      return t("detail.field.title");
    case "description":
      return t("detail.field.description");
    case "acceptanceCriteria":
      return t("detail.field.acceptanceCriteria");
    case "status":
      return t("common.filterField.status");
    case "priority":
      return t("common.filterField.priority");
    case "kind":
      return t("common.filterField.kind");
    case "difficulty":
      return t("common.filterField.difficulty");
    case "labels":
      return t("detail.field.labels");
    case "scopes":
      return t("detail.field.scopes");
    case "assigneeId":
      return t("common.filterField.assigneeId");
    case "parentId":
      return t("detail.field.parentTicket");
    case "epicIds":
      return t("ticket.property.epic");
    case "automationReady":
      return t("detail.editor.readyForAgents");
    case "holdReason":
      return t("detail.field.holdReason");
    case "schedule":
      return t("detail.editor.scheduleField");
    case "archived":
      return t("detail.page.archived");
    default:
      return t("common.filterField.customField");
  }
}

export function draftConstraintMessage(constraint?: DraftConflictConstraint): string | undefined {
  switch (constraint) {
    case "schedule":
      return t("detail.editor.scheduleConstraint");
    case "required":
      return t("detail.editor.requiredConstraint");
    case "limit":
      return t("detail.editor.limitConstraint");
    default:
      return undefined;
  }
}

export interface ReplyDraftScope {
  accountId: string;
  instance: string;
  kind: "ticket" | "epic";
  targetId: string;
}

// Scoped storage key for comment reply drafts. Starts with `kanvil:<accountId>:` so sign-out
// cleanup removes every reply draft for that account without touching other accounts.
export function replyDraftKey({ accountId, instance, kind, targetId }: ReplyDraftScope): string {
  return `kanvil:${accountId}:reply:${encodeURIComponent(instance)}:${kind}:${targetId}`;
}

// Clears the draft only when nothing changed while the reply was submitting.
export function resolveReplyAfterSubmit(current: string, submitted: string): string {
  return current === submitted ? "" : current;
}

// Formats a comment body as a Markdown blockquote and appends it while preserving any current draft.
export function appendQuotedReply(current: string, quotedBody: string, maxLength = 50_000): string {
  const normalized = quotedBody.replace(/\r\n?/g, "\n").trimEnd();
  const quote = normalized
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
  const prefix = current.trim().length > 0 ? `${current.trimEnd()}\n\n` : "";
  const combined = `${prefix}${quote}\n\n`;
  if (combined.length <= maxLength) return combined;
  if (prefix.length >= maxLength) return current.slice(0, maxLength);
  const suffix = "\n\n";
  const budget = maxLength - prefix.length - suffix.length;
  if (budget <= 0) return prefix.slice(0, maxLength);
  return `${prefix}${quote.slice(0, budget).trimEnd()}${suffix}`;
}
