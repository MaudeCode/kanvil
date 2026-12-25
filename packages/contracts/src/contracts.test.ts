import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  capabilitiesOf,
  credentialInput,
  credentialProjectsSchema,
  eligibilityCategories,
  eligibilityFilters,
  formatReadinessSummary,
  operationPermission,
  readinessReasonText,
  readinessRowItems,
  roleCategory,
  roleId,
  workspaceSchema,
  customFieldFilterText,
  customFieldValueSchema,
  formatCustomFieldValue,
  eventCategories,
  mentionLink,
  normalizeRemote,
  memberName,
  infoSchema,
  commentAnchorOf,
  groupInboxEntries,
  inboxUnreadCount,
  notificationDismissInput,
  notificationPageSchema,
  notificationPreferencesSchema,
  notificationQuerySchema,
  notificationReadInput,
  notificationsSchema,
  formatEvent,
  operations,
  parseRelationChoice,
  relationChoices,
  resourceHost,
  resourceProvider,
  projectSchema,
  scopes,
  ticketFilter,
  ticketPredicates,
  ticketFields,
  ticketSchema,
  ticketSummarySchema,
} from "./index.ts";
import { createTicketDraft, ticketDefaults, ticketDraftSchema } from "./drafts.ts";
import { applyLocale } from "./i18n/index.ts";

// A minimal exported ticket, for bundles over the import limits.
const bigTicket = (index: number) => ({
  ref: `t${index}`,
  key: `BIG-${index}`,
  title: `Ticket ${index}`,
  description: "",
  acceptanceCriteria: "",
  priority: "medium",
  kind: "feature",
  difficulty: null,
  labels: [],
  scopes: [],
  automationReady: false,
  holdReason: null,
  startAt: null,
  dueAt: null,
  archived: false,
  stateRef: "todo",
});

describe("agent write contracts", () => {
  it("requires an explicit global or nonempty project scope when creating credentials", () => {
    const input = { name: "Consumer", scopes: ["read"] };
    expect(credentialInput.parse({ ...input, projectIds: null }).projectIds).toBeNull();
    const ids = ["10000000-0000-4000-8000-000000000001"];
    expect(credentialInput.parse({ ...input, projectIds: ids }).projectIds).toEqual(ids);
    for (const scope of [
      {},
      { projectIds: [] },
      { projectIds: "all" },
      { projectIds: ["invalid"] },
    ])
      expect(credentialInput.safeParse({ ...input, ...scope }).success).toBe(false);
    expect(credentialProjectsSchema.safeParse({}).success).toBe(false);
    expect(credentialProjectsSchema.parse({ projectIds: [] }).projectIds).toEqual([]);
  });
  it("preserves omitted time-entry patch fields and rejects server-owned values", () => {
    const subject = {
      projectId: "project",
      ticketId: "ticket",
      timeEntryId: "10000000-0000-4000-8000-000000000001",
      expectedVersion: 1,
    };
    expect(operations.update_time_entry.input.parse({ ...subject, note: "Observed" })).toEqual({
      ...subject,
      note: "Observed",
    });
    expect(operations.update_time_entry.input.parse({ ...subject, endAt: null })).toEqual({
      ...subject,
      endAt: null,
    });
    expect(() => operations.update_time_entry.input.parse(subject)).toThrow();
    for (const field of ["actorId", "durationMs", "version"])
      expect(() =>
        operations.create_time_entry.input.parse({
          projectId: "project",
          ticketId: "ticket",
          startAt: "2026-10-01T09:00:00.000Z",
          [field]: 1,
        }),
      ).toThrow();
  });
  it("shares relationship choices without changing legacy mutation receipt payloads", () => {
    const legacy = {
      projectId: "p",
      ticketId: "t",
      targetId: "10000000-0000-4000-8000-000000000001",
      type: "blocks",
    };
    expect(operations.add_relation.input.parse(legacy)).toEqual(legacy);
    for (const choice of relationChoices)
      expect(parseRelationChoice(choice.value)).toEqual({
        type: choice.type,
        direction: choice.direction,
      });
    expect(() => parseRelationChoice("unknown:incoming")).toThrow();
    expect(() => parseRelationChoice("blocks:wrong")).toThrow();
  });
  it("names members, deleted accounts, and people who left", () => {
    const people = [{ userId: "member", name: "Morgan" }];
    expect(memberName(people, ["gone"], "member")).toBe("Morgan");
    expect(memberName(people, ["gone"], "gone")).toBe("Deleted account");
    expect(memberName(people, undefined, "gone")).toBe("Former member");
    expect(memberName(undefined, [], "left")).toBe("Former member");
  });
  it("formats historical and current event context consistently", () => {
    const event = {
      id: "1",
      projectId: "10000000-0000-4000-8000-000000000001",
      ticketId: "10000000-0000-4000-8000-000000000002",
      actorId: "a",
      type: "ticket.updated",
      createdAt: new Date().toISOString(),
      data: {},
    };
    expect(formatEvent(event)).toBe("Ticket updated");
    expect(formatEvent(event, true)).toBe(`Ticket updated · ${event.ticketId}`);
    expect(formatEvent({ ...event, data: { key: "KAN-1", title: "A complete title" } }, true)).toBe(
      "Ticket updated · KAN-1 · A complete title",
    );
  });
  it("preserves a full descriptive title and deduplicates labels", () => {
    const title =
      "Preserve reconnect checkpoints when independent agents change a ticket's blockers";
    const value = operations.create_ticket.input.parse({
      projectId: "project",
      title,
      labels: ["runtime", "runtime"],
    });
    expect(value.title).toBe(title);
    expect(value.labels).toEqual(["runtime"]);
    expect(value.automationReady).toBe(false);
  });
  it("rejects forged attribution and empty updates", () => {
    expect(
      operations.create_ticket.input.safeParse({
        projectId: "p",
        title: "A",
        createdBy: "another-user",
      }).success,
    ).toBe(false);
    expect(
      operations.update_ticket.input.safeParse({
        projectId: "p",
        ticketId: "t",
        expectedVersion: 1,
        changes: {},
      }).success,
    ).toBe(false);
    expect(
      operations.update_ticket.input.safeParse({
        projectId: "p",
        ticketId: "t",
        expectedVersion: 0,
        changes: { title: "A" },
      }).success,
    ).toBe(false);
  });
  it("keeps titles on one logical line across create and update operations", () => {
    const title = "  Keep\ncomplete\r\nrequirements\treadable\u2028across\u2029clients  ";
    const normalized = "Keep complete requirements readable across clients";
    expect(operations.create_ticket.input.parse({ projectId: "p", title }).title).toBe(normalized);
    expect(
      operations.update_ticket.input.parse({
        projectId: "p",
        ticketId: "t",
        expectedVersion: 1,
        changes: { title },
      }).changes.title,
    ).toBe(normalized);
    expect(
      operations.create_ticket.input.safeParse({ projectId: "p", title: " \n\r\n " }).success,
    ).toBe(false);
  });
  it("takes a ticket's Epics as a set or through the single-Epic alias, never both", () => {
    const ref = { ticketId: "t", expectedVersion: 1 };
    const ids = Array.from(
      { length: 51 },
      (_, index) => `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    );
    const [first, second] = ids;
    const writes = [
      (fields: object) =>
        operations.create_ticket.input.safeParse({ projectId: "p", title: "A", ...fields }),
      (fields: object) =>
        operations.create_tickets.input.safeParse({
          projectId: "p",
          tickets: [{ ref: "a", title: "A", ...fields }],
        }),
      (fields: object) =>
        operations.update_ticket.input.safeParse({ projectId: "p", ...ref, changes: fields }),
      (fields: object) =>
        operations.bulk_update_tickets.input.safeParse({
          projectId: "p",
          tickets: [ref],
          changes: fields,
        }),
    ];
    for (const write of writes) {
      expect(JSON.stringify(write({ epicIds: [first, second, first] }).data)).toContain(
        `"epicIds":${JSON.stringify([first, second])}`,
      );
      expect(write({ epicId: null }).success).toBe(true);
      expect(write({ epicId: first, epicIds: [first] }).success).toBe(false);
      expect(write({ epicIds: ids.slice(1) }).success).toBe(true);
      expect(write({ epicIds: ids }).success).toBe(false);
    }
  });
  it("rejects duplicate tickets in an atomic bulk edit and unbounded searches", () => {
    expect(
      operations.bulk_update_tickets.input.safeParse({
        projectId: "p",
        tickets: [
          { ticketId: "t", expectedVersion: 1 },
          { ticketId: "t", expectedVersion: 1 },
        ],
        changes: { priority: "high" },
      }).success,
    ).toBe(false);
    expect(
      operations.list_tickets.input.safeParse({ projectId: "p", limit: 1_000_000 }).success,
    ).toBe(false);
  });
  it("carries each selected ticket's worker claim through a bulk edit, HTTP, and MCP", () => {
    const claimId = "10000000-0000-4000-8000-000000000000";
    const changes = { priority: "high" as const };
    const tickets = [
      { ticketId: "a", expectedVersion: 2, claimId },
      { ticketId: "b", expectedVersion: 1 },
    ];
    expect(
      operations.bulk_update_tickets.input.parse({ projectId: "p", tickets, changes }).tickets,
    ).toEqual(tickets);
    expect(
      operations.bulk_update_tickets.input.safeParse({
        projectId: "p",
        tickets: [{ ticketId: "a", expectedVersion: 2, claimId: "not-a-claim" }],
        changes,
      }).success,
    ).toBe(false);
    const schema = z.toJSONSchema(operations.bulk_update_tickets.input, { io: "input" });
    expect(JSON.stringify(schema)).toContain('"claimId":{"type":"string","format":"uuid"');
  });
  it("leaves claim duration policy to the server and grants recovery through claim scope", () => {
    const input = {
      projectId: "p",
      ticketId: "t",
      workerId: "worker",
      expectedVersion: 1,
      claimId: "10000000-0000-4000-8000-000000000000",
    };
    for (const leaseSeconds of [86400, 172800]) {
      const { claimId, ...acquire } = input;
      expect(operations.claim_ticket.input.parse({ ...acquire, leaseSeconds }).leaseSeconds).toBe(
        leaseSeconds,
      );
      expect(
        operations.renew_claim.input.parse({ projectId: "p", ticketId: "t", claimId, leaseSeconds })
          .leaseSeconds,
      ).toBe(leaseSeconds);
    }
    expect(operations.recover_claim.scope).toBe("claim");
    expect(operationPermission("recover_claim")).toBe("ticket.write");
  });
  it("requires explicit stopped-worker confirmation to recover ownership", () => {
    expect(
      operations.recover_claim.input.safeParse({
        projectId: "p",
        ticketId: "t",
        claimId: "10000000-0000-4000-8000-000000000000",
        reason: "Worker process has stopped",
      }).success,
    ).toBe(false);
  });
  it("requires a current version only for explicitly rescheduled recovery", () => {
    const input = {
      projectId: "p",
      ticketId: "t",
      claimId: "10000000-0000-4000-8000-000000000000",
      reason: "Worker process has stopped",
      confirmedStopped: true,
    };
    expect(operations.recover_claim.input.safeParse({ ...input, reschedule: true }).success).toBe(
      false,
    );
    expect(
      operations.recover_claim.input.safeParse({ ...input, reschedule: true, expectedVersion: 2 })
        .success,
    ).toBe(true);
    expect(operations.recover_claim.input.safeParse(input).success).toBe(true);
    const { claimId: _claimId, ...claimless } = input;
    expect(operations.recover_claim.input.safeParse(claimless).success).toBe(false);
    expect(
      operations.recover_claim.input.safeParse({ ...claimless, expectedVersion: 2 }).success,
    ).toBe(true);
  });
  it("rejects executable evidence URLs", () => {
    expect(
      operations.add_evidence.input.safeParse({
        projectId: "p",
        ticketId: "t",
        kind: "other",
        title: "Result",
        url: "javascript:alert(1)",
      }).success,
    ).toBe(false);
  });
});

it("keeps eligibility summaries, editable list rows and full ticket defaults distinct", () => {
  const ticket = ticketSchema.parse({
    title: "Whole ticket",
    description: "Body",
    acceptanceCriteria: "Criteria",
    status: "todo",
    priority: "none",
    kind: "feature",
    difficulty: null,
    labels: [],
    scopes: [],
    assigneeId: null,
    parentId: null,
    automationReady: false,
    holdReason: null,
    dueAt: null,
    archived: false,
    claimRequired: false,
    id: "6f9619ff-8b86-4011-b42d-00c04fc964ff",
    projectId: "7f9619ff-8b86-4011-b42d-00c04fc964ff",
    key: "OLD-1",
    number: 1,
    version: 1,
    createdBy: "user",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const project = { id: ticket.projectId, key: "OLD", name: "Old" };
  expect(operations.list_tickets.input.parse({ projectId: "p" }).view).toBe("full");
  expect(operations.list_my_work.input.parse({}).view).toBe("full");
  const { description: _body, acceptanceCriteria: _criteria, ...listRow } = ticket;
  for (const operation of [
    operations.list_tickets,
    operations.list_my_work,
    operations.list_epic_tickets,
  ]) {
    expect(
      operation.output.parse({ items: [listRow], total: 1, restrictedCount: 0 }).items,
    ).toEqual([listRow]);
  }
  expect(operations.search_tickets.input.parse({ q: "x" }).view).toBe("full");
  expect(operations.search_workspace.input.parse({ q: "x" }).view).toBe("full");
  expect(operations.search_tickets.input.safeParse({ q: "x", view: "brief" }).success).toBe(false);
  expect(operations.list_tickets.output.parse({ items: [ticket], total: 1 }).items[0]).toEqual(
    ticket,
  );
  expect(operations.search_tickets.output.parse({ items: [{ ticket, project }] })).toEqual({
    items: [{ ticket, project }],
  });
  const summary = ticketSummarySchema.parse(ticket);
  expect(summary).not.toHaveProperty("description");
  const eligibility = operations.list_eligible_tickets;
  expect(eligibility.input.parse({ projectId: "p" }).view).toBe("summary");
  expect(eligibility.input.safeParse({ projectId: "p", view: "brief" }).success).toBe(false);
  for (const [view, row] of [
    ["summary", summary],
    ["full", ticket],
  ] as const) {
    expect(eligibility.input.parse({ projectId: "p", view }).view).toBe(view);
    const page = { items: [{ ticket: row, readiness: { ready: true, reasons: [] } }], total: 1 };
    expect(eligibility.output.parse(page)).toEqual(page);
  }
  expect(
    operations.search_tickets.output.parse({ items: [{ ticket: summary, project, snippet: "" }] })
      .items[0],
  ).toEqual({ ticket: summary, project, snippet: "" });
});
it("reads tickets and drafts from before start dates and workflows and keeps edits partial", () => {
  const legacy = ticketSchema.parse({
    title: "Older server",
    description: "",
    acceptanceCriteria: "",
    status: "todo",
    priority: "none",
    kind: "feature",
    difficulty: null,
    labels: [],
    scopes: [],
    assigneeId: null,
    parentId: null,
    automationReady: false,
    holdReason: null,
    dueAt: null,
    archived: false,
    claimRequired: false,
    id: "6f9619ff-8b86-4011-b42d-00c04fc964ff",
    projectId: "7f9619ff-8b86-4011-b42d-00c04fc964ff",
    key: "OLD-1",
    number: 1,
    version: 1,
    createdBy: "user",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  expect(legacy).toMatchObject({ startAt: null, stateId: null });
  // A draft saved before start dates and workflows existed still opens; its status decides.
  const draft = ticketDraftSchema.parse({
    fields: ticketFields.strip().omit({ startAt: true, stateId: true }).parse(legacy),
  });
  expect(draft.fields).toMatchObject({ startAt: null, stateId: null, status: "todo" });
  expect(createTicketDraft(legacy).fields.stateId).toBeNull();
  // A newer server's extra ticket fields are ignored rather than failing the whole read.
  expect(ticketSchema.parse({ ...legacy, futureField: true })).not.toHaveProperty("futureField");
  // Creation leaves the status open so a chosen state decides it.
  expect(
    operations.create_ticket.input.parse({
      projectId: "p",
      title: "Stateful",
      stateId: "8f9619ff-8b86-4011-b42d-00c04fc964ff",
    }),
  ).not.toHaveProperty("status");
  // A change that names only the due date never clears the start date.
  const update = operations.update_ticket.input.parse({
    projectId: "p",
    ticketId: "t",
    expectedVersion: 1,
    changes: { dueAt: "2026-03-09T03:59:59.999Z" },
  });
  expect(update.changes).toEqual({ dueAt: "2026-03-09T03:59:59.999Z" });
  expect(() =>
    operations.list_tickets.input.parse({ projectId: "p", scheduledFrom: "next week" }),
  ).toThrow();
  // The secret is never replayable, so feed creation takes no requestId.
  expect(() =>
    operations.create_calendar_feed.input.parse({
      projectId: "p",
      name: "Feed",
      timeZone: "UTC",
      requestId: "8f9619ff-8b86-4011-b42d-00c04fc964ff",
    }),
  ).toThrow();
});
it("takes a requestId on every write except those holding a one-time secret", () => {
  // A replay receipt would store the secret, so these writes are the only ones without one:
  // four return a secret, and listing a tracker's projects writes nothing to replay.
  const unreplayable = Object.entries(operations)
    .filter(([, spec]) => spec.method !== "GET" && !("requestId" in spec.input.shape))
    .map(([name]) => name);
  expect(new Set(unreplayable)).toEqual(
    new Set([
      "create_calendar_feed",
      "create_upload_url",
      "create_invitation",
      "resend_invitation",
      "list_import_source_projects",
    ]),
  );
});
it("defaults legacy public authentication capabilities for web and native clients", () => {
  const legacy = {
    name: "Kanvil",
    description: "",
    version: "0.1.0",
    setupRequired: false,
    push: false,
    oidc: null,
  };
  expect(infoSchema.parse(legacy).authentication).toEqual({
    emailPasswordEnabled: true,
    ssoAutoProvision: false,
  });
  expect(
    infoSchema.parse({
      ...legacy,
      authentication: { emailPasswordEnabled: false, ssoAutoProvision: true },
    }).authentication,
  ).toEqual({ emailPasswordEnabled: false, ssoAutoProvision: true });
  expect(infoSchema.parse(legacy)).toMatchObject({ providers: [], emailCodes: false });
  expect(infoSchema.parse({ ...legacy, oidc: { id: "oidc", name: "PocketID" } }).providers).toEqual(
    [{ id: "oidc", name: "PocketID" }],
  );
});

const updateRepositories = (repositories: string[]) =>
  operations.update_project.input.safeParse({
    projectId: "KAN",
    expectedVersion: 1,
    name: "Kanvil",
    description: "",
    repositories,
  });
describe("normalizeRemote", () => {
  it.each([
    "https://github.com/MaudeCode/Kanvil.git",
    "git@github.com:MaudeCode/kanvil.git",
    "ssh://git@github.com:22/MaudeCode/kanvil",
    "https://user:token@github.com/MaudeCode/kanvil/",
    "https://github.com:443/MaudeCode/kanvil.git/",
    "  github.com/maudecode/kanvil\n",
  ])("reads %j as one remote", (spelling) => {
    expect(normalizeRemote(spelling)).toBe("github.com/maudecode/kanvil");
  });
  it("keeps every subgroup segment and a port that is not the default", () => {
    expect(normalizeRemote("git@gitlab.com:Group/Sub/Deep/app.git")).toBe(
      "gitlab.com/group/sub/deep/app",
    );
    expect(normalizeRemote("ssh://git@git.example.com:2222/team/app.git")).toBe(
      "git.example.com:2222/team/app",
    );
    expect(normalizeRemote("git.example.com:2222/team/app")).toBe("git.example.com:2222/team/app");
  });
  it.each([
    "",
    "not a url",
    "KAN",
    "http://github.com/maudecode/kanvil",
    "git://github.com/maudecode/kanvil",
    "https://github.com",
    "https://github.com/",
    "https://github.com/a/b?token=secret",
    "github.com:maudecode/kanvil",
    "./relative/path",
    "../relative/path",
    "git@github.com:",
  ])("refuses %j", (value) => {
    expect(normalizeRemote(value)).toBeNull();
  });
  it("cleans `repositories` on the way in and refuses anything that is not a remote", () => {
    expect(
      updateRepositories([
        "git@github.com:MaudeCode/kanvil.git",
        "https://github.com/maudecode/kanvil",
      ]).data?.repositories,
    ).toEqual(["github.com/maudecode/kanvil"]);
    expect(updateRepositories(["not a url"]).success).toBe(false);
    expect(
      updateRepositories(Array.from({ length: 21 }, (_, index) => `github.com/acme/${index}`))
        .success,
    ).toBe(false);
  });
  it("lets projectId carry a long remote and keeps other identifiers short", () => {
    const long = `https://github.com/${"a".repeat(270)}/b.git`;
    expect(operations.get_project.input.parse({ projectId: long }).projectId).toBe(long);
    expect(() =>
      operations.get_ticket.input.parse({ projectId: "KAN", ticketId: "t".repeat(81) }),
    ).toThrow();
    expect(() => operations.get_project.input.parse({ projectId: "a".repeat(301) })).toThrow();
  });
});
describe("ticket filter predicates", () => {
  it("normalizes single and repeated values into one predicate catalog", () => {
    const filter = ticketFilter.parse({
      status: "todo",
      statusNot: ["done", "cancelled", "done"],
      label: ["red,blue", "O'Reilly"],
      assigneeId: "none",
    });
    expect(ticketPredicates(filter)).toEqual([
      { field: "status", operator: "any", values: ["todo"] },
      { field: "status", operator: "none", values: ["done", "cancelled"] },
      { field: "label", operator: "any", values: ["red,blue", "O'Reilly"] },
      { field: "assigneeId", operator: "any", values: ["none"] },
    ]);
    expect(ticketPredicates(ticketFilter.parse({}))).toEqual([]);
  });
  it("rejects conflicting, empty, unknown, and oversized filters", () => {
    expect(
      ticketFilter.safeParse({ priority: ["high"], priorityNot: "high" }).error?.issues,
    ).toEqual([
      expect.objectContaining({ message: "Priority cannot both include and exclude high" }),
    ]);
    expect(ticketFilter.safeParse({ status: [] }).success).toBe(false);
    expect(ticketFilter.safeParse({ status: ["todo", "shipped"] }).success).toBe(false);
    expect(
      ticketFilter.safeParse({ label: Array.from({ length: 26 }, (_, index) => `l${index}`) })
        .success,
    ).toBe(false);
    expect(
      operations.list_tickets.input.safeParse({ projectId: "p", kind: "bug", kindNot: ["bug"] })
        .success,
    ).toBe(false);
  });
  it("requires an edited field when updating a link", () => {
    const base = {
      projectId: "p",
      resourceId: "10000000-0000-4000-8000-000000000001",
      expectedVersion: 1,
    };
    expect(operations.update_resource.input.safeParse(base).success).toBe(false);
    expect(operations.update_resource.input.safeParse({ ...base, title: "" }).success).toBe(true);
  });
  it("names a link's provider only for an exact recognized host", () => {
    expect(resourceProvider("https://www.GitHub.com/org/repo/pull/1")).toBe("GitHub");
    expect(resourceProvider("https://user@gitlab.com:8443/group/project")).toBe("GitLab");
    expect(resourceHost("https://user@Docs.Example.test:8443/a?b#c")).toBe("docs.example.test");
    // Browsers treat a backslash as a path delimiter and split credentials at the last @.
    expect(resourceHost("https://evil.example.test\\@github.com/x")).toBe("evil.example.test");
    expect(resourceProvider("https://a@b@github.com/org/repo")).toBe("GitHub");
    expect(resourceHost("https://[::1]:8080/x")).toBe("[::1]");
    const hostile = `http://[${"@[".repeat(20_000)}`,
      started = Date.now();
    expect(resourceHost(hostile)).toBeNull();
    expect(Date.now() - started).toBeLessThan(100);
    for (const url of [
      "https://github.com.example.test/org/repo",
      "https://example.test/?next=https://github.com",
      "https://constructor/",
      "https://evil.example.test\\@github.com/org/repo",
    ])
      expect(resourceProvider(url)).toBeNull();
  });
});
const updated = (changedFields: string[]) => ({
  type: "ticket.updated",
  data: { changedFields },
});
describe("notification categories", () => {
  it("lists the most specific categories of an event first", () => {
    expect(eventCategories(updated(["status", "assigneeId", "title"]))).toEqual([
      "assignment",
      "status",
      "update",
    ]);
    expect(eventCategories(updated(["status"]))).toEqual(["status"]);
    expect(eventCategories(updated([]))).toEqual(["update"]);
    // A manual reorder alone reaches no one; a move that changes status still does.
    expect(eventCategories(updated(["position"]))).toEqual([]);
    expect(eventCategories(updated(["status", "position"]))).toEqual(["status"]);
    expect(eventCategories({ type: "comment.created", data: {} })).toEqual(["comment"]);
    expect(eventCategories({ type: "ticket.overdue", data: {} })).toEqual(["overdue"]);
    expect(eventCategories({ type: "relation.added", data: {} })).toEqual(["update"]);
  });
  it("reads older preferences and Inbox entries with every category enabled", () => {
    expect(notificationPreferencesSchema.parse({ inApp: false, push: true })).toEqual({
      inApp: false,
      push: true,
      categories: {
        assignment: true,
        status: true,
        comment: true,
        mention: true,
        update: true,
        due_soon: true,
        overdue: true,
      },
      reminderLead: { amount: 1, unit: "days" },
    });
    const event = {
      id: "1",
      projectId: "10000000-0000-4000-8000-000000000001",
      ticketId: null,
      actorId: null,
      type: "ticket.overdue",
      data: {},
      createdAt: "2026-10-19T00:00:00.000Z",
    };
    expect(
      notificationsSchema
        .parse([
          { id: "10000000-0000-4000-8000-000000000002", readAt: null, event },
          {
            id: "10000000-0000-4000-8000-000000000003",
            readAt: null,
            category: "mentions",
            event,
          },
        ])
        .map((item) => item.category),
    ).toEqual(["update", "update"]);
  });
});
describe("mentions", () => {
  it("writes a Markdown link that still reads as the name", () => {
    expect(mentionLink("Ada Lovelace", "user_1")).toBe("[@Ada Lovelace](mention:user_1)");
    expect(mentionLink("[ops] \\ Ada", "user_2")).toBe("[@\\[ops\\] \\\\ Ada](mention:user_2)");
  });
});
const plain = (type: "text" | "number" | "date" | "checkbox") =>
  customFieldValueSchema({ type, options: [] });
describe("custom fields", () => {
  const high = "10000000-0000-4000-8000-000000000011",
    low = "10000000-0000-4000-8000-000000000012";
  const severity = {
    name: "Severity",
    type: "select" as const,
    options: [
      { id: high, name: "High", color: "red" as const },
      { id: low, name: "Low", color: "gray" as const },
    ],
  };
  it("narrows values to the field's type and reads empty values as none", () => {
    expect(customFieldValueSchema(severity).parse(high)).toBe(high);
    expect(
      customFieldValueSchema(severity).safeParse("10000000-0000-4000-8000-000000000099"),
    ).toMatchObject({ success: false });
    const areas = { ...severity, type: "multiselect" as const };
    expect(customFieldValueSchema(areas).parse([low, low])).toEqual([low]);
    expect(customFieldValueSchema(areas).parse([])).toBeNull();
    expect(plain("text").parse("  spaced  ")).toBe("spaced");
    expect(plain("text").parse("   ")).toBeNull();
    expect(plain("checkbox").parse(false)).toBeNull();
    expect(plain("number").safeParse("3").success).toBe(false);
    expect(plain("date").safeParse("2026-02-31").success).toBe(false);
    expect(plain("date").parse("2026-02-28")).toBe("2026-02-28");
  });
  it("formats values and filter choices the same way for every client", () => {
    expect(formatCustomFieldValue({ ...severity, type: "multiselect" }, [low, high])).toBe(
      "Low, High",
    );
    expect(formatCustomFieldValue(severity, "10000000-0000-4000-8000-000000000099")).toBe(
      "Removed option",
    );
    expect(formatCustomFieldValue({ type: "checkbox", options: [] }, true)).toBe("Yes");
    expect(formatCustomFieldValue(severity, undefined)).toBe("");
    expect(customFieldFilterText(severity, high)).toBe("Severity: High");
    expect(customFieldFilterText(severity, "none")).toBe("Severity: No value");
    expect(customFieldFilterText({ ...severity, type: "checkbox", options: [] }, "none")).toBe(
      "Severity: Not checked",
    );
  });
  it("keeps tickets and drafts from before custom fields readable", () => {
    const { customFields: _customFields, ...saved } = ticketDefaults;
    expect(ticketDraftSchema.parse({ fields: saved }).fields.customFields).toEqual({});
    expect(
      ticketFilter.safeParse({ customField: `${high}:${low}`, customFieldNot: `${high}:none` })
        .success,
    ).toBe(true);
    expect(ticketFilter.safeParse({ customField: "severity:high" }).success).toBe(false);
  });
  it("exports projects of any size while imports keep their collection limits", () => {
    const big = {
      format: "kanvil.tickets",
      version: 1,
      exportedAt: "2026-10-19T00:00:00.000Z",
      project: { ref: "p", key: "BIG", name: "Big" },
      workflow: [{ ref: "todo", name: "To do", category: "todo" }],
      tickets: Array.from({ length: 5001 }, (_, index) => bigTicket(index + 1)),
    };
    expect(operations.export_project.output.safeParse(big).success).toBe(true);
    expect(operations.preview_import.input.shape.bundle.safeParse(big).success).toBe(false);
  });
});

describe("roles and permissions", () => {
  it("reads workspaces from servers that predate custom roles", () => {
    const legacy = workspaceSchema.parse({
      id: "00000000-0000-4000-8000-000000000001",
      slug: "legacy",
      name: "Legacy",
      description: "",
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      role: "writer",
    });
    expect(capabilitiesOf(legacy)).toEqual(["ticket.write"]);
    expect(capabilitiesOf({ role: "writer", capabilities: ["ticket.delete"] })).toEqual([
      "ticket.delete",
    ]);
    expect(capabilitiesOf({ role: null })).toEqual([]);
  });
  it("accepts seeded names and custom IDs as role IDs", () => {
    expect(roleId.safeParse("admin").success).toBe(true);
    expect(roleId.safeParse("00000000-0000-4000-8000-000000000001").success).toBe(true);
    expect(roleId.safeParse("owner").success).toBe(false);
  });
  it("projects a custom role onto a seeded one that never administers", () => {
    expect(roleCategory(["ticket.write", "member.manage"])).toBe("writer");
    expect(roleCategory(["project.manage", "workspace.manage"])).toBe("reader");
  });
  it("names the action every operation needs", () => {
    expect(operationPermission("get_ticket")).toBeNull();
    expect(operationPermission("claim_ticket")).toBe("ticket.write");
    expect(operationPermission("delete_ticket")).toBe("ticket.delete");
    expect(operationPermission("update_workflow_state")).toBe("project.manage");
    expect(operationPermission("set_member")).toBe("member.manage");
    expect(operationPermission("create_invitation")).toBe("invitation.manage");
    expect(operationPermission("create_calendar_feed")).toBe("sharing.manage");
    expect(operationPermission("get_project_board")).toBe("sharing.manage");
    expect(operationPermission("update_project_board")).toBe("sharing.manage");
    expect(operationPermission("update_workspace_label")).toBe("workspace.manage");
    expect(operationPermission("create_workspace_role")).toBe("workspace.manage");
    // Checked in the handler, which sees what changed.
    expect(operationPermission("update_project")).toBeNull();
  });
});

describe("quarantined projects and quarantine scope", () => {
  const baseProject = {
    workspaceId: "10000000-0000-4000-8000-000000000001",
    visibility: "workspace" as const,
    id: "10000000-0000-4000-8000-000000000002",
    key: "INBOX",
    name: "Inbox",
    description: "",
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  it("defaults projectSchema.quarantined to false and accepts quarantined on update_project", () => {
    expect(projectSchema.parse(baseProject).quarantined).toBe(false);
    expect(projectSchema.parse({ ...baseProject, quarantined: true }).quarantined).toBe(true);
    expect(
      operations.update_project.input.safeParse({
        projectId: baseProject.id,
        expectedVersion: 1,
        name: baseProject.name,
        description: baseProject.description,
        quarantined: true,
      }).success,
    ).toBe(true);
  });
  it("includes quarantine as a credential scope combinable with ordinary scopes but not intake", () => {
    expect(scopes).toContain("quarantine");
    const base = { name: "Agent", projectIds: null };
    expect(
      credentialInput.safeParse({ ...base, scopes: ["read", "write", "quarantine"] }).success,
    ).toBe(true);
    expect(credentialInput.safeParse({ ...base, scopes: ["intake", "quarantine"] }).success).toBe(
      false,
    );
  });
});

describe("Inbox query, grouping, comment anchors, and badge counts", () => {
  const projectA = "10000000-0000-4000-8000-000000000010",
    ticket1 = "10000000-0000-4000-8000-000000000011",
    ticket2 = "10000000-0000-4000-8000-000000000012",
    comment1 = "10000000-0000-4000-8000-000000000013";

  it("coerces Inbox query parameters, rejects mixed bulk payloads, and derives exact badge counts", () => {
    expect(
      notificationQuerySchema.parse({
        paged: "true",
        unread: "true",
        mention: "false",
        limit: "25",
      }),
    ).toEqual({
      paged: true,
      unread: true,
      mention: false,
      limit: 25,
    });
    expect(
      notificationReadInput.safeParse({
        ids: [comment1],
        scope: { workspaceId: projectA },
      }).success,
    ).toBe(false);
    expect(
      notificationDismissInput.safeParse({
        scope: { workspaceId: projectA, unread: false },
        cutoff: "142",
      }).success,
    ).toBe(true);
    const page = notificationPageSchema.parse({
      items: [],
      nextCursor: null,
      hasMore: false,
      cutoff: "142",
      counts: { matching: 130, all: 210, unread: 130, read: 80, mentions: 4, unreadMentions: 2 },
    });
    expect(inboxUnreadCount(page)).toBe(130);
    expect(inboxUnreadCount(undefined)).toBe(0);
  });

  it("groups repeated ticket updates, tracks deletions, and derives comment anchors", () => {
    const entries = notificationsSchema.parse([
      {
        id: "10000000-0000-4000-8000-000000000101",
        readAt: "2026-12-15T10:02:00.000Z",
        category: "comment",
        createdAt: "2026-12-15T10:02:00.000Z",
        event: {
          id: "30",
          projectId: projectA,
          ticketId: ticket1,
          actorId: "u1",
          type: "comment.created",
          data: { key: "KAN-1", title: "Grouped ticket", commentId: comment1 },
          createdAt: "2026-12-15T10:02:00.000Z",
        },
      },
      {
        id: "10000000-0000-4000-8000-000000000102",
        readAt: null,
        category: "mention",
        createdAt: "2026-12-15T10:01:00.000Z",
        event: {
          id: "29",
          projectId: projectA,
          ticketId: ticket1,
          actorId: "u1",
          type: "comment.updated",
          data: { key: "KAN-1", title: "Grouped ticket", commentId: "c-mention" },
          createdAt: "2026-12-15T10:01:00.000Z",
        },
      },
      {
        id: "10000000-0000-4000-8000-000000000103",
        readAt: null,
        category: "update",
        createdAt: "2026-12-15T10:00:00.000Z",
        event: {
          id: "28",
          projectId: projectA,
          ticketId: ticket2,
          actorId: "u1",
          type: "ticket.deleted",
          data: { key: "KAN-2", title: "Deleted ticket" },
          createdAt: "2026-12-15T10:00:00.000Z",
        },
      },
    ]);
    const groups = groupInboxEntries(entries);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      ticketId: ticket1,
      deleted: false,
      unreadCount: 1,
      hasMention: true,
    });
    // Prefers the newest unread entry as primary so opening a group jumps to unread work.
    expect(groups[0]?.primary.id).toBe(entries[1]!.id);
    expect(commentAnchorOf(groups[0]!.primary.event)).toBe("comment-c-mention");
    expect(commentAnchorOf(entries[0]!.event)).toBe(`comment-${comment1}`);
    expect(commentAnchorOf(entries[2]!.event)).toBeUndefined();
    expect(groups[1]).toMatchObject({ ticketId: null, deleted: true, unreadCount: 1 });
  });
});

describe("eligibility filters and compact row readiness", () => {
  it("parses eligibility independently of automation, rejects conflicts, and summarizes reasons safely", () => {
    for (const value of eligibilityFilters) {
      expect(ticketFilter.parse({ eligibility: value, automation: "manual" })).toMatchObject({
        eligibility: value,
        automation: "manual",
      });
      expect(
        ticketFilter.safeParse({ eligibility: [value], eligibilityNot: [value] }).success,
      ).toBe(false);
    }
    const multi = {
      ready: false,
      reasons: [
        { code: "not_open", message: "Ticket must be in a To do state and unarchived" },
        { code: "hold", message: "Waiting on vendor" },
        { code: "missing_description", message: "Add a description" },
        { code: "missing_difficulty", message: "Choose a difficulty" },
        {
          code: "dependency",
          message: "KAN-4 is unfinished",
          ticketId: "10000000-0000-4000-8000-000000000004",
          ticketKey: "KAN-4",
          ticketProjectId: "10000000-0000-4000-8000-000000000001",
        },
        {
          code: "dependency",
          message: "A restricted dependency is unfinished",
          restricted: true,
        },
        { code: "duplicate", message: "This ticket is marked as a duplicate" },
        {
          code: "claim_recovery_required",
          message: "Confirm the previous worker stopped before recovering ownership",
          workerId: "worker-1",
        },
      ],
    };
    expect(eligibilityCategories({ ready: true, reasons: [] })).toEqual(["ready"]);
    expect(eligibilityCategories(multi)).toEqual([
      "blocked",
      "missing_requirements",
      "held",
      "expired_claim",
    ]);
    expect(readinessReasonText(multi.reasons[5]!)).toBe("A restricted dependency is unfinished");
    expect(
      readinessReasonText({
        code: "claimed",
        message: "Claimed by worker-2",
        workerId: "worker-2",
      }),
    ).toBe("Claimed by worker-2");
    const items = readinessRowItems(multi);
    expect(formatReadinessSummary(items)).toBe(
      "Expired claim — recovery required · Held: Waiting on vendor · Blocked by KAN-4, a restricted dependency · Missing description, difficulty · Duplicate · Not in To do",
    );
    const closedItems = readinessRowItems(
      {
        ready: false,
        reasons: [
          { code: "not_open", message: "Ticket must be in a To do state and unarchived" },
          { code: "not_enabled", message: "Agent work has not been enabled" },
        ],
      },
      { includeRoutine: false },
    );
    expect(closedItems).toEqual([]);
  });

  it("formats the exact standard intake hold neutrally in the active locale while preserving custom holds and other reasons", async () => {
    const rawIntakeHold = "Untrusted intake: human triage required";
    const similarHold = `${rawIntakeHold} (confirm with security)`;
    expect(readinessReasonText({ code: "hold", message: rawIntakeHold })).toBe(
      "Intake report · direct automation disabled",
    );
    expect(readinessReasonText({ code: "hold", message: "Waiting on vendor" })).toBe(
      "Hold: Waiting on vendor",
    );
    expect(readinessReasonText({ code: "hold", message: similarHold })).toBe(
      `Hold: ${similarHold}`,
    );
    expect(readinessReasonText({ code: "hold", message: rawIntakeHold.toLowerCase() })).toBe(
      `Hold: ${rawIntakeHold.toLowerCase()}`,
    );
    expect(readinessReasonText({ code: "hold", message: ` ${rawIntakeHold} ` })).toBe(
      `Hold:  ${rawIntakeHold} `,
    );
    expect(readinessReasonText({ code: "not_enabled", message: rawIntakeHold })).toBe(
      "Agent work has not been enabled",
    );
    expect(readinessReasonText({ code: "custom_reason", message: rawIntakeHold })).toBe(
      rawIntakeHold,
    );

    const intakeItems = readinessRowItems({
      ready: false,
      reasons: [
        { code: "not_enabled", message: "Agent work has not been enabled" },
        { code: "hold", message: rawIntakeHold },
      ],
    });
    expect(intakeItems).toEqual([
      {
        kind: "hold",
        text: "Intake report · direct automation disabled",
        reason: "Intake report · direct automation disabled",
      },
      { kind: "other", code: "not_enabled", text: "Agent work off" },
    ]);
    expect(formatReadinessSummary(intakeItems)).toBe(
      "Intake report · direct automation disabled · Agent work off",
    );

    const similarItems = readinessRowItems({
      ready: false,
      reasons: [{ code: "hold", message: similarHold }],
    });
    expect(formatReadinessSummary(similarItems)).toBe(`Held: ${similarHold}`);

    try {
      await applyLocale("de-DE");
      const localized = readinessReasonText({ code: "hold", message: rawIntakeHold });
      expect(localized).not.toBe("Intake report · direct automation disabled");
      expect(localized).not.toContain("human triage");
      expect(readinessReasonText({ code: "hold", message: "Waiting on vendor" })).toBe(
        "Zurückgestellt: Waiting on vendor",
      );
      expect(
        formatReadinessSummary(
          readinessRowItems({ ready: false, reasons: [{ code: "hold", message: rawIntakeHold }] }),
        ),
      ).toBe(localized);
    } finally {
      await applyLocale("en-US");
    }
  });

  it("validates create_tickets batch limits, ref syntax, duplicates, unknown refs, and JSON Schema", () => {
    expect(operationPermission("create_tickets")).toBe("ticket.write");
    const ok = operations.create_tickets.input.safeParse({
      projectId: "KAN",
      tickets: Array.from({ length: 50 }, (_, index) => ({
        ref: `item_${index}`,
        title: `Ticket ${index}`,
        description:
          index === 0 ? "Mutual {{ref:item_49}} and literal {{keep}}." : "Back to {{ref:item_0}}.",
        acceptanceCriteria: "Done with {{ref:item_0}}.",
        holdReason: index === 0 ? "Wait for {{ref:item_1}}" : null,
        blockedBy: index > 0 ? ["ref:item_0"] : [],
      })),
    });
    expect(ok.success).toBe(true);

    // 0 items and 51 items fail validation.
    expect(
      operations.create_tickets.input.safeParse({ projectId: "KAN", tickets: [] }).success,
    ).toBe(false);
    const over = operations.create_tickets.input.safeParse({
      projectId: "KAN",
      tickets: Array.from({ length: 51 }, (_, index) => ({
        ref: `t${index}`,
        title: `Ticket ${index}`,
      })),
    });
    expect(over.success).toBe(false);

    // Duplicate ref names the item and ref.
    const dup = operations.create_tickets.input.safeParse({
      projectId: "KAN",
      tickets: [
        { ref: "alpha", title: "One" },
        { ref: "alpha", title: "Two" },
      ],
    });
    expect(dup.success).toBe(false);
    if (!dup.success)
      expect(dup.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["tickets", 1, "ref"],
            message: expect.stringContaining("alpha"),
          }),
        ]),
      );

    // Unknown refs in description, acceptanceCriteria, holdReason, and blockedBy name the item.
    const unknown = operations.create_tickets.input.safeParse({
      projectId: "KAN",
      tickets: [
        {
          ref: "target",
          title: "Missing refs",
          description: "See {{ref:missingDesc}}",
          acceptanceCriteria: "Check {{ref:missingAc}}",
          holdReason: "Hold {{ref:missingHold}}",
          blockedBy: ["ref:missingBlocker"],
        },
      ],
    });
    expect(unknown.success).toBe(false);
    if (!unknown.success) {
      const paths = unknown.error.issues.map((issue) => issue.path.join("."));
      expect(paths).toEqual([
        "tickets.0.description",
        "tickets.0.acceptanceCriteria",
        "tickets.0.holdReason",
        "tickets.0.blockedBy.0",
      ]);
      for (const issue of unknown.error.issues) expect(issue.message).toContain("target");
    }

    // Reusing one staged upload across two tickets fails validation and names the item.
    const uploadId = "10000000-0000-4000-8000-000000000001";
    const dupUpload = operations.create_tickets.input.safeParse({
      projectId: "KAN",
      tickets: [
        { ref: "first", title: "One", uploads: [uploadId] },
        { ref: "second", title: "Two", uploads: [uploadId] },
      ],
    });
    expect(dupUpload.success).toBe(false);
    if (!dupUpload.success)
      expect(dupUpload.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["tickets", 1, "uploads", 0],
            message: expect.stringContaining("second"),
          }),
        ]),
      );

    const schema = z.toJSONSchema(operations.create_tickets.input, { io: "input" });
    expect(JSON.stringify(schema)).toContain('"maxItems":50');
    expect(operations.create_tickets.description).toContain("{{ref:<ref>}}");
    expect(operations.create_tickets.description).toContain("ref:<ref>");

    // Unclosed repeated openers scan linearly without polynomial backtracking; empty tokens fail.
    expect(
      operations.create_tickets.input.safeParse({
        projectId: "KAN",
        tickets: [{ ref: "ok", title: "Linear scan", description: "{{ref:".repeat(2000) }],
      }).success,
    ).toBe(true);
    expect(
      operations.create_tickets.input.safeParse({
        projectId: "KAN",
        tickets: [{ ref: "empty", title: "Empty token", description: "Bad {{ref:}}" }],
      }).success,
    ).toBe(false);

    // Aggregate blockedBy across a batch is capped at 500 entries and names the item that crossed it.
    const twoHundred = Array.from({ length: 200 }, (_, i) => `EXT-${i + 1}`);
    expect(
      operations.create_tickets.input.safeParse({
        projectId: "KAN",
        tickets: [
          { ref: "b1", title: "One", blockedBy: twoHundred },
          { ref: "b2", title: "Two", blockedBy: twoHundred },
          { ref: "b3", title: "Three", blockedBy: twoHundred.slice(0, 100) },
        ],
      }).success,
    ).toBe(true);
    const tooManyBlockers = operations.create_tickets.input.safeParse({
      projectId: "KAN",
      tickets: [
        { ref: "b1", title: "One", blockedBy: twoHundred },
        { ref: "b2", title: "Two", blockedBy: twoHundred },
        { ref: "b3", title: "Three", blockedBy: twoHundred.slice(0, 101) },
      ],
    });
    expect(tooManyBlockers.success).toBe(false);
    if (!tooManyBlockers.success)
      expect(tooManyBlockers.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["tickets", 2, "blockedBy"],
            message: expect.stringContaining("b3"),
          }),
        ]),
      );
  });
});

it("restricts feedback credentials and rejects ambiguous or unstructured outcomes", () => {
  const projectId = "10000000-0000-4000-8000-000000000001",
    ticketId = "10000000-0000-4000-8000-000000000002",
    targetId = "10000000-0000-4000-8000-000000000003";
  const key = {
    name: "Service",
    scopes: ["feedback"],
    projectIds: [projectId, "10000000-0000-4000-8000-000000000004"],
  };
  expect(credentialInput.safeParse(key).success).toBe(true);
  for (const change of [
    { projectIds: null },
    { projectIds: [projectId, projectId] },
    { scopes: ["feedback", "read"] },
  ])
    expect(credentialInput.safeParse({ ...key, ...change }).success).toBe(false);
  const valid = (outcome: unknown) =>
    operations.set_feedback_outcome.input.safeParse({
      projectId,
      ticketId,
      expectedVersion: 1,
      requestId: "10000000-0000-4000-8000-000000000005",
      outcome,
    }).success;
  expect(valid({ disposition: "promoted", targetId })).toBe(true);
  for (const value of [
    { disposition: "promoted" },
    { disposition: "confirmed_duplicate", targetId, targets: [ticketId] },
    { disposition: "closed", reason: "private text" },
    { disposition: "withdrawn", targetId },
  ])
    expect(valid(value)).toBe(false);
});
