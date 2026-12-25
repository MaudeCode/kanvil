import { afterEach, describe, expect, it } from "vite-plus/test";
import { applyLocale } from "./i18n/index.ts";
import type { CustomField, Ticket, WorkflowState } from "./index.ts";
import {
  appendQuotedReply,
  claimedDraftUploads,
  createTicketDraft,
  mergeTicketDraft,
  parseCustomFieldDraft,
  pruneDraftUploads,
  pruneResolutions,
  replyDraftKey,
  resolveReplyAfterSubmit,
  resolveTicketDraft,
  ticketDraftChanges,
  ticketDraftSchema,
  validateTicketDraft,
} from "./drafts.ts";

const projectId = "10000000-0000-4000-8000-000000000002";
const stateTodo = "10000000-0000-4000-8000-000000000010";
const stateTodoTriage = "10000000-0000-4000-8000-000000000011";
const stateProgress = "10000000-0000-4000-8000-000000000012";
const stateDone = "10000000-0000-4000-8000-000000000013";
const fieldTextId = "20000000-0000-4000-8000-000000000001";
const fieldNumberId = "20000000-0000-4000-8000-000000000002";
const fieldSelectId = "20000000-0000-4000-8000-000000000003";
const fieldMultiId = "20000000-0000-4000-8000-000000000004";
const fieldCheckId = "20000000-0000-4000-8000-000000000005";
const fieldDeletedId = "20000000-0000-4000-8000-000000000099";
const optA = "30000000-0000-4000-8000-000000000001";
const optB = "30000000-0000-4000-8000-000000000002";
const optC = "30000000-0000-4000-8000-000000000003";
const optRemoved = "30000000-0000-4000-8000-000000000099";
const epicId = "40000000-0000-4000-8000-000000000001";
const otherEpicId = "40000000-0000-4000-8000-000000000002";
const uploadA = "50000000-0000-4000-8000-000000000001";
const uploadB = "50000000-0000-4000-8000-000000000002";

const workflowStates: WorkflowState[] = [
  {
    id: stateTodo,
    projectId,
    slug: "todo",
    name: "To do",
    category: "todo",
    color: "gray",
    position: 0,
    version: 1,
  },
  {
    id: stateTodoTriage,
    projectId,
    slug: "triage",
    name: "Triage",
    category: "todo",
    color: "blue",
    position: 1,
    version: 1,
  },
  {
    id: stateProgress,
    projectId,
    slug: "in_progress",
    name: "In progress",
    category: "in_progress",
    color: "amber",
    position: 2,
    version: 1,
  },
  {
    id: stateDone,
    projectId,
    slug: "done",
    name: "Done",
    category: "done",
    color: "green",
    position: 3,
    version: 1,
  },
];

const customFieldDefs: CustomField[] = [
  {
    id: fieldTextId,
    projectId,
    name: "Customer",
    type: "text",
    required: false,
    options: [],
    defaultValue: null,
    version: 1,
  },
  {
    id: fieldNumberId,
    projectId,
    name: "Estimate",
    type: "number",
    required: false,
    options: [],
    defaultValue: null,
    version: 1,
  },
  {
    id: fieldSelectId,
    projectId,
    name: "Severity",
    type: "select",
    required: false,
    options: [
      { id: optA, name: "Low", color: "gray" },
      { id: optB, name: "High", color: "red" },
    ],
    defaultValue: null,
    version: 1,
  },
  {
    id: fieldMultiId,
    projectId,
    name: "Components",
    type: "multiselect",
    required: false,
    options: [
      { id: optA, name: "Web", color: "blue" },
      { id: optB, name: "Mobile", color: "green" },
      { id: optC, name: "Server", color: "amber" },
    ],
    defaultValue: null,
    version: 1,
  },
  {
    id: fieldCheckId,
    projectId,
    name: "Customer visible",
    type: "checkbox",
    required: false,
    options: [],
    defaultValue: null,
    version: 1,
  },
];

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "10000000-0000-4000-8000-000000000001",
    projectId,
    key: "KAN-1",
    number: 1,
    title: "Original title",
    description: "Original description",
    acceptanceCriteria: "- [ ] Original criterion",
    status: "todo",
    stateId: stateTodo,
    priority: "medium",
    kind: "feature",
    difficulty: "med",
    labels: ["web", "ux"],
    scopes: ["contracts"],
    assigneeId: "user-1",
    parentId: null,
    epicIds: [],
    epicId: null,
    automationReady: false,
    holdReason: null,
    startAt: "2026-05-01T00:00:00.000Z",
    dueAt: "2026-05-10T23:59:59.999Z",
    archived: false,
    claimRequired: false,
    customFields: {
      [fieldTextId]: "Acme",
      [fieldSelectId]: optA,
      [fieldMultiId]: [optA, optB],
      [fieldCheckId]: true,
    },
    version: 1,
    createdBy: "user-1",
    createdByAgent: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

it("accepts completed numeric drafts and refuses incomplete numbers without changing the value contract", () => {
  const field = { type: "number" as const, options: [] };
  expect(parseCustomFieldDraft(field, "-12.5")).toBe(-12.5);
  expect(parseCustomFieldDraft(field, "0")).toBe(0);
  expect(parseCustomFieldDraft(field, "")).toBeNull();
  expect(() => parseCustomFieldDraft(field, "-")).toThrow();
  expect(() => parseCustomFieldDraft(field, "1.2.3")).toThrow();
});

it("retains original ticket base values in saved drafts across serialization", () => {
  const baseTicket = makeTicket();
  const created = createTicketDraft(baseTicket);
  const restored = ticketDraftSchema.parse(JSON.parse(JSON.stringify(created)));
  expect(restored.base).toEqual(created.fields);
  expect(restored.version).toBe(1);
});

it("keeps the Epic of a draft saved when a ticket could hold only one", () => {
  const draft = createTicketDraft(makeTicket());
  const { epicIds: _epicIds, ...saved } = draft.fields;
  const restored = ticketDraftSchema.parse({
    ...draft,
    fields: { ...saved, epicId },
    base: { ...saved, epicId: null },
  });
  expect(restored.fields.epicIds).toEqual([epicId]);
  expect(restored.base?.epicIds).toEqual([]);
});

describe("three-way draft merge matrix", () => {
  it("merges disjoint and identical text and property edits automatically, and flags same-field text conflicts", () => {
    const v1 = makeTicket();
    const draft = createTicketDraft(v1);
    const localDraft = {
      ...draft,
      fields: {
        ...draft.fields,
        description: "Rewritten local description",
        title: "Local title rewrite",
        holdReason: "Waiting on design",
      },
    };
    // Disjoint server edits + identical holdReason edit + conflicting title edit
    const v2 = makeTicket({
      version: 2,
      priority: "urgent",
      title: "Remote title rewrite",
      holdReason: "Waiting on design",
      automationReady: true,
    });

    const result = mergeTicketDraft(localDraft, v2, { customFields: customFieldDefs });
    expect(result.diverged).toBe(true);
    expect(result.missingBase).toBe(false);
    expect(result.merged.description).toBe("Rewritten local description");
    expect(result.merged.priority).toBe("urgent");
    expect(result.merged.automationReady).toBe(true);
    expect(result.merged.holdReason).toBe("Waiting on design");
    expect(result.autoMergedLocal).toContain("description");
    expect(result.autoMergedServer).toEqual(
      expect.arrayContaining(["priority", "automationReady"]),
    );
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({
      key: "title",
      missingBase: false,
      base: "Original title",
      local: "Local title rewrite",
      server: "Remote title rewrite",
    });

    // Choosing server or local resolves the conflict and computes minimal server diff
    const resolvedLocal = resolveTicketDraft(result, { title: "local" });
    expect(resolvedLocal.ready).toBe(true);
    expect(resolvedLocal.draft.version).toBe(2);
    expect(resolvedLocal.draft.base).toEqual(result.server);
    const validated = validateTicketDraft(resolvedLocal.fields, {
      customFields: customFieldDefs,
      workflowStates,
    });
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(ticketDraftChanges(v2, validated.values, customFieldDefs)).toEqual({
        title: "Local title rewrite",
        description: "Rewritten local description",
      });
    }
  });

  it("merges tags and multiselect arrays across disjoint additions and removals, and flags limit or required conflicts", () => {
    const v1 = makeTicket();
    const draft = createTicketDraft(v1);
    const localDraft = {
      ...draft,
      fields: {
        ...draft.fields,
        // Removed "ux", added "mobile"
        labels: ["web", "mobile"],
        // Reordered identical scopes should not conflict
        scopes: ["contracts"],
        epicIds: [epicId],
        // Removed optB, added optC
        customFields: { ...draft.fields.customFields, [fieldMultiId]: [optA, optC] },
      },
    };
    const v2 = makeTicket({
      version: 2,
      // Server added "api" and kept "web", "ux"
      labels: ["web", "ux", "api"],
      // Server added "server" scope
      scopes: ["contracts", "server"],
      // Someone else added the ticket to another Epic
      epicIds: [otherEpicId],
      epicId: otherEpicId,
      // Server removed optA from multiselect
      customFields: { ...v1.customFields, [fieldMultiId]: [optB] },
    });

    const result = mergeTicketDraft(localDraft, v2, { customFields: customFieldDefs });
    expect(result.conflicts).toEqual([]);
    expect(result.merged.labels).toEqual(["web", "api", "mobile"]);
    expect(result.merged.scopes).toEqual(["contracts", "server"]);
    expect(result.merged.epicIds).toEqual([otherEpicId, epicId]);
    expect(result.merged.customFields[fieldMultiId]).toEqual([optC]);

    // Required multiselect emptied by concurrent removals escalates to a conflict
    const requiredDefs = customFieldDefs.map((field) =>
      field.id === fieldMultiId ? { ...field, required: true } : field,
    );
    const emptyMerge = mergeTicketDraft(
      {
        ...draft,
        fields: {
          ...draft.fields,
          customFields: { ...draft.fields.customFields, [fieldMultiId]: [optB] },
        },
      },
      makeTicket({
        version: 2,
        customFields: { ...v1.customFields, [fieldMultiId]: [optA] },
      }),
      { customFields: requiredDefs },
    );
    expect(emptyMerge.conflicts).toHaveLength(1);
    expect(emptyMerge.conflicts[0]).toMatchObject({
      key: `customField:${fieldMultiId}`,
      constraint: "required",
      local: [optB],
      server: [optA],
    });

    // Combined tags exceeding the 30-tag limit escalate to a conflict
    const manyLocal = Array.from({ length: 20 }, (_, i) => `local-${i}`);
    const manyServer = Array.from({ length: 20 }, (_, i) => `server-${i}`);
    const limitMerge = mergeTicketDraft(
      { ...draft, fields: { ...draft.fields, labels: manyLocal } },
      makeTicket({ version: 2, labels: manyServer }),
      { customFields: customFieldDefs },
    );
    expect(limitMerge.conflicts).toHaveLength(1);
    expect(limitMerge.conflicts[0]).toMatchObject({ key: "labels", constraint: "limit" });
  });

  it("handles linked workflow states and schedule dates consistently and revalidates the result", () => {
    const v1 = makeTicket();
    const draft = createTicketDraft(v1);

    // Disjoint valid schedule edits merge automatically
    const validSchedule = mergeTicketDraft(
      { ...draft, fields: { ...draft.fields, startAt: "2026-05-03T00:00:00.000Z" } },
      makeTicket({ version: 2, dueAt: "2026-05-12T23:59:59.999Z" }),
    );
    expect(validSchedule.conflicts).toEqual([]);
    expect(validSchedule.merged.startAt).toBe("2026-05-03T00:00:00.000Z");
    expect(validSchedule.merged.dueAt).toBe("2026-05-12T23:59:59.999Z");

    // Disjoint schedule edits that invert start > due conflict as one linked schedule unit
    const invertedSchedule = mergeTicketDraft(
      { ...draft, fields: { ...draft.fields, startAt: "2026-05-08T00:00:00.000Z" } },
      makeTicket({ version: 2, dueAt: "2026-05-05T23:59:59.999Z" }),
    );
    expect(invertedSchedule.conflicts).toHaveLength(1);
    expect(invertedSchedule.conflicts[0]).toMatchObject({
      key: "schedule",
      constraint: "schedule",
      local: { startAt: "2026-05-08T00:00:00.000Z", dueAt: "2026-05-10T23:59:59.999Z" },
      server: { startAt: "2026-05-01T00:00:00.000Z", dueAt: "2026-05-05T23:59:59.999Z" },
    });
    const resolvedServer = resolveTicketDraft(invertedSchedule, { schedule: "server" });
    expect(
      validateTicketDraft(resolvedServer.fields, { customFields: customFieldDefs, workflowStates })
        .ok,
    ).toBe(true);

    // Direct invalid schedule fails validation
    const invalidValidation = validateTicketDraft(
      {
        ...draft.fields,
        startAt: "2026-05-20T00:00:00.000Z",
        dueAt: "2026-05-10T23:59:59.999Z",
      },
      { customFields: customFieldDefs, workflowStates },
    );
    expect(invalidValidation.ok).toBe(false);
    if (!invalidValidation.ok)
      expect(invalidValidation.issues.some((issue) => issue.code === "schedule")).toBe(true);

    // Workflow status pairs status and stateId (same category different custom state conflicts)
    const statusConflict = mergeTicketDraft(
      { ...draft, fields: { ...draft.fields, status: "todo", stateId: stateTodoTriage } },
      makeTicket({ version: 2, status: "in_progress", stateId: stateProgress }),
    );
    expect(statusConflict.conflicts).toHaveLength(1);
    expect(statusConflict.conflicts[0]).toMatchObject({
      key: "status",
      local: { status: "todo", stateId: stateTodoTriage },
      server: { status: "in_progress", stateId: stateProgress },
    });

    // Mismatched workflow state category fails revalidation
    const badWorkflow = validateTicketDraft(
      { ...draft.fields, status: "done", stateId: stateTodo },
      { customFields: customFieldDefs, workflowStates },
    );
    expect(badWorkflow.ok).toBe(false);
    if (!badWorkflow.ok)
      expect(badWorkflow.issues.some((issue) => issue.code === "workflow_state")).toBe(true);
  });

  it("handles custom field edits, clears, deletions, removed options, and removed uploads safely", () => {
    const v1 = makeTicket({
      customFields: {
        [fieldTextId]: "Acme",
        [fieldNumberId]: 5,
        [fieldSelectId]: optA,
        [fieldCheckId]: true,
        [fieldDeletedId]: "obsolete",
      },
    });
    const draft = createTicketDraft(v1);
    const localDraft = {
      ...draft,
      fields: {
        ...draft.fields,
        assigneeId: null, // local removal of nullable scalar
        customFields: {
          ...draft.fields.customFields,
          [fieldTextId]: "Acme Corp", // local edit
          [fieldCheckId]: false, // local clear of checkbox
          [fieldNumberId]: null, // local clear vs server edit -> conflict
          [fieldDeletedId]: "edited deleted field",
        },
      },
      // Even if a corrupt draft carries uploads on an existing ticket, they are dropped.
      uploads: [uploadA],
    };
    const v2 = makeTicket({
      version: 2,
      customFields: {
        [fieldTextId]: "Acme",
        [fieldNumberId]: 8, // server edit conflicting with local clear
        [fieldSelectId]: optB, // disjoint server edit
        [fieldCheckId]: true,
      },
    });

    const result = mergeTicketDraft(localDraft, v2, { customFields: customFieldDefs });
    expect(result.removedCustomFields).toEqual([fieldDeletedId]);
    expect(result.merged.assigneeId).toBeNull();
    expect(result.merged.customFields[fieldTextId]).toBe("Acme Corp");
    expect(result.merged.customFields[fieldSelectId]).toBe(optB);
    expect(result.merged.customFields[fieldCheckId]).toBeUndefined();
    expect(result.merged.customFields[fieldDeletedId]).toBeUndefined();
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({
      key: `customField:${fieldNumberId}`,
      local: null,
      server: 8,
    });

    const resolved = resolveTicketDraft(result, { [`customField:${fieldNumberId}`]: "local" });
    expect(resolved.draft.uploads).toEqual([]);
    const validated = validateTicketDraft(resolved.fields, {
      customFields: customFieldDefs,
      workflowStates,
    });
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      const changes = ticketDraftChanges(v2, validated.values, customFieldDefs);
      expect(changes).toEqual({
        assigneeId: null,
        customFields: {
          [fieldTextId]: "Acme Corp",
          [fieldCheckId]: null,
          [fieldNumberId]: null,
        },
      });
    }

    // Removed select option fails revalidation
    const badOption = validateTicketDraft(
      { ...draft.fields, customFields: { [fieldSelectId]: optRemoved } },
      { customFields: customFieldDefs, workflowStates },
    );
    expect(badOption.ok).toBe(false);

    // New-ticket staged uploads never reattach removed or unreferenced upload IDs
    const newDraft = {
      ...createTicketDraft(),
      fields: {
        ...createTicketDraft().fields,
        title: "With attachment",
        description: `Keep ![a](${uploadA})`,
      },
      uploads: [uploadA, uploadB],
    };
    expect(claimedDraftUploads(newDraft)).toEqual([uploadA]);
    const pruned = pruneDraftUploads(newDraft, [uploadA]);
    expect(claimedDraftUploads(pruned)).toEqual([]);
  });

  it("preserves legacy drafts without a base, upgrades matching versions, and requires review on diverged diffs", () => {
    const v1 = makeTicket({ epicIds: [epicId], epicId });
    // Legacy draft saved before base, epicIds, stateId, dates, and customFields existed
    const legacy = ticketDraftSchema.parse({
      version: 1,
      fields: {
        title: "Legacy local title",
        description: v1.description,
        acceptanceCriteria: v1.acceptanceCriteria,
        status: "todo",
        priority: "medium",
        kind: "feature",
        difficulty: "med",
        labels: ["web", "ux"],
        scopes: ["contracts"],
        assigneeId: "user-1",
        parentId: null,
        automationReady: false,
        holdReason: null,
        archived: false,
      },
    });
    expect(legacy.base).toBeUndefined();

    // Same version: no concurrent edit happened; upgrade base seamlessly without conflicts
    const sameVersion = mergeTicketDraft(legacy, v1, { customFields: customFieldDefs });
    expect(sameVersion.diverged).toBe(false);
    expect(sameVersion.needsBaseUpgrade).toBe(true);
    expect(sameVersion.conflicts).toEqual([]);
    expect(sameVersion.merged.title).toBe("Legacy local title");
    expect(sameVersion.merged.stateId).toBe(stateTodo);

    // Diverged version without base: identical fields auto-merge, differing fields require review
    const v2 = makeTicket({ version: 2, epicIds: [epicId], epicId, priority: "high" });
    const diverged = mergeTicketDraft(legacy, v2, { customFields: customFieldDefs });
    expect(diverged.diverged).toBe(true);
    expect(diverged.missingBase).toBe(true);
    // Identical description, labels, scopes, status (legacy null stateId matching "todo") do NOT conflict
    const keys = diverged.conflicts.map((conflict) => conflict.key);
    expect(keys).not.toContain("description");
    expect(keys).not.toContain("labels");
    expect(keys).not.toContain("status");
    // Differing fields require review so server values are never silently wiped
    expect(keys).toEqual(
      expect.arrayContaining([
        "title",
        "priority",
        "epicIds",
        "schedule",
        `customField:${fieldTextId}`,
      ]),
    );
    expect(diverged.merged.title).toBe("Legacy local title");
    expect(diverged.conflicts.every((conflict) => conflict.missingBase)).toBe(true);
  });

  it("prunes stale resolutions when a newer server version changes a conflicting field", () => {
    const v1 = makeTicket();
    const draft = {
      ...createTicketDraft(v1),
      fields: { ...createTicketDraft(v1).fields, title: "Local title", priority: "low" as const },
    };
    const v2 = makeTicket({ version: 2, title: "Remote v2 title", priority: "urgent" });
    const mergeV2 = mergeTicketDraft(draft, v2);
    const chosen = { title: "local" as const, priority: "server" as const };

    // v3 changes title again and touches unrelated description -> title reopens, priority stays chosen
    const v3 = makeTicket({
      version: 3,
      title: "Remote v3 title",
      priority: "urgent",
      description: "Server v3 description",
    });
    const mergeV3 = mergeTicketDraft(draft, v3);
    const pruned = pruneResolutions(mergeV2.conflicts, mergeV3.conflicts, chosen);
    expect(pruned).toEqual({ priority: "server" });
    expect(mergeV3.merged.description).toBe("Server v3 description");
    expect(resolveTicketDraft(mergeV3, pruned).ready).toBe(false);
  });

  afterEach(async () => {
    await applyLocale("en-US");
  });

  it("preserves raw local input when normalized values match server values", () => {
    const v1 = makeTicket({
      holdReason: "Waiting",
      customFields: { [fieldTextId]: "Acme", [fieldNumberId]: 5 },
    });
    const draft = createTicketDraft(v1);
    const typingDraft = {
      ...draft,
      fields: {
        ...draft.fields,
        holdReason: "Waiting ",
        customFields: {
          ...draft.fields.customFields,
          [fieldTextId]: "Acme ",
          [fieldNumberId]: "5.",
        },
      },
    };
    const merged = mergeTicketDraft(typingDraft, v1, { customFields: customFieldDefs });
    expect(merged.conflicts).toEqual([]);
    expect(merged.merged.holdReason).toBe("Waiting ");
    expect(merged.merged.customFields[fieldTextId]).toBe("Acme ");
    expect(merged.merged.customFields[fieldNumberId]).toBe("5.");
  });

  it("respects server create/update required custom-field rules and localizes validation messages", async () => {
    const requiredWithDefault: CustomField = {
      id: fieldSelectId,
      projectId,
      name: "Severity",
      type: "select",
      required: true,
      options: [
        { id: optA, name: "Low", color: "gray" },
        { id: optB, name: "High", color: "red" },
      ],
      defaultValue: optA,
      version: 1,
    };
    const requiredNoDefault: CustomField = {
      id: fieldTextId,
      projectId,
      name: "Customer",
      type: "text",
      required: true,
      options: [],
      defaultValue: null,
      version: 1,
    };
    const defs = [requiredWithDefault, requiredNoDefault];

    // Existing ticket grandfathered without Customer can still save unrelated edits.
    const existing = makeTicket({ customFields: { [fieldSelectId]: optA } });
    const unrelatedUpdate = validateTicketDraft(
      { ...createTicketDraft(existing).fields, title: "Updated title" },
      { serverTicket: existing, customFields: defs, workflowStates },
    );
    expect(unrelatedUpdate.ok).toBe(true);

    // Clearing a populated required field on an existing ticket is rejected.
    const clearRequired = validateTicketDraft(
      { ...createTicketDraft(existing).fields, customFields: {} },
      { serverTicket: existing, customFields: defs, workflowStates },
    );
    expect(clearRequired.ok).toBe(false);

    // New ticket omitting a required field with a default succeeds, but missing one without default fails.
    const optionalWithDefault: CustomField = {
      id: fieldCheckId,
      projectId,
      name: "Customer visible",
      type: "checkbox",
      required: false,
      options: [],
      defaultValue: true,
      version: 1,
    };
    const newDraft = createTicketDraft();
    const createWithDefault = validateTicketDraft(
      {
        ...newDraft.fields,
        title: "New ticket",
        customFields: { [fieldTextId]: "Acme", [fieldCheckId]: null },
      },
      { customFields: [...defs, optionalWithDefault], workflowStates },
    );
    expect(createWithDefault.ok).toBe(true);
    if (createWithDefault.ok) {
      expect(createWithDefault.values.customFields).toEqual({
        [fieldTextId]: "Acme",
        [fieldCheckId]: null,
      });
    }

    const createMissingRequired = validateTicketDraft(
      { ...newDraft.fields, title: "New ticket", customFields: {} },
      { customFields: defs, workflowStates },
    );
    expect(createMissingRequired.ok).toBe(false);

    // Non-English locale returns localized validation messages for required, schedule, and workflow errors.
    await applyLocale("de-DE");
    const localizedRequired = validateTicketDraft(
      { ...newDraft.fields, title: "Neues Ticket", customFields: {} },
      { customFields: defs, workflowStates },
    );
    expect(localizedRequired.ok).toBe(false);
    if (!localizedRequired.ok)
      expect(localizedRequired.issues[0]?.message).toBe("Customer ist erforderlich.");

    const localizedSchedule = validateTicketDraft(
      {
        ...createTicketDraft(existing).fields,
        startAt: "2026-05-20T00:00:00.000Z",
        dueAt: "2026-05-10T23:59:59.999Z",
      },
      { serverTicket: existing, customFields: defs, workflowStates },
    );
    expect(localizedSchedule.ok).toBe(false);
    if (!localizedSchedule.ok)
      expect(localizedSchedule.issues[0]?.message).toBe(
        "Das Startdatum muss am oder vor dem Fälligkeitsdatum liegen.",
      );

    const localizedWorkflow = validateTicketDraft(
      { ...createTicketDraft(existing).fields, status: "done", stateId: stateTodo },
      { serverTicket: existing, customFields: defs, workflowStates },
    );
    expect(localizedWorkflow.ok).toBe(false);
    if (!localizedWorkflow.ok)
      expect(localizedWorkflow.issues[0]?.message).toBe(
        "Wählen Sie einen Workflow-Status, der zum Ticketstatus passt.",
      );
  });
});

it("scopes reply draft keys by account, instance, and target, preserves concurrent edits, and quotes replies", () => {
  const ticketA = replyDraftKey({
    accountId: "user-1",
    instance: "https://kanvil.example:8443",
    kind: "ticket",
    targetId: "ticket-1",
  });
  const epicA = replyDraftKey({
    accountId: "user-1",
    instance: "https://kanvil.example:8443",
    kind: "epic",
    targetId: "ticket-1",
  });
  const otherInstance = replyDraftKey({
    accountId: "user-1",
    instance: "https://other.example",
    kind: "ticket",
    targetId: "ticket-1",
  });
  const otherAccount = replyDraftKey({
    accountId: "user-2",
    instance: "https://kanvil.example:8443",
    kind: "ticket",
    targetId: "ticket-1",
  });
  expect(ticketA.startsWith("kanvil:user-1:")).toBe(true);
  expect(new Set([ticketA, epicA, otherInstance, otherAccount]).size).toBe(4);

  expect(resolveReplyAfterSubmit("Posted reply", "Posted reply")).toBe("");
  expect(resolveReplyAfterSubmit("Posted reply\nFollow-up edit", "Posted reply")).toBe(
    "Posted reply\nFollow-up edit",
  );

  expect(appendQuotedReply("", "Line one\n\nLine two")).toBe("> Line one\n>\n> Line two\n\n");
  expect(appendQuotedReply("Existing draft", "Quoted note")).toBe(
    "Existing draft\n\n> Quoted note\n\n",
  );
  expect(appendQuotedReply("Keep", "1234567890", 14).length).toBeLessThanOrEqual(14);
});
