import { createHash } from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  isNotNull,
  notInArray,
  or,
  sql,
  type SQL,
  type AnyColumn,
} from "drizzle-orm";
import {
  attachments,
  claims,
  comments,
  discussionReads,
  events,
  evidence,
  epics,
  priorityRank,
  rank,
  projectPrefixes,
  projects,
  projectLabels,
  workspaceLabels,
  workspaceMembers,
  relations,
  resources,
  timeEntries,
  stagedUploads,
  subscriptions,
  ticketAliases,
  ticketColumns,
  ticketEpics,
  tickets,
  type TicketRow,
} from "./schema.ts";
import { user } from "./auth-schema.ts";
import { unreadCommentCounts } from "./discussion.ts";
import { stagedUploadCutoff } from "./blob-storage.ts";
import {
  staleContinuation,
  assertDefinitionMigration,
  assertTicketClaim,
  assertVersion,
  assertWorkerClaim,
  can,
  context,
  ownsLiveClaim,
  complete,
  fail,
  getTicket,
  getTickets,
  insertAll,
  intakeOnly,
  intakeHoldReason,
  json,
  loadTicketClaims,
  project,
  publish,
  publishMany,
  relationEvents,
  severedRelationEvents,
  requireRow,
  subscribe,
  subscribeMany,
  type Context,
  type Handlers,
  type PendingEvent,
  one,
  ticketMatch,
} from "./domain.ts";
import { accessibleProjectRows, projectRoleSQL } from "./project-access.ts";
import { endPosition, endPositions, positionNear, ticketPositions } from "./ordering.ts";
import { projectStates, resolveState } from "./workflow-operations.ts";
import { likePattern, parseQuery, phraseRegExp, postgresSearch } from "./search.ts";
import {
  applyCustomFieldValues,
  assertCustomFieldFilters,
  customFieldPredicate,
  projectCustomFields,
} from "./custom-field-operations.ts";
import { z } from "zod";
import {
  ApiError,
  batchRefPrefix,
  closedStates,
  continuationWindow,
  defaultOrder,
  difficulties,
  filterFields,
  operations,
  eventLabels,
  formatEvent,
  replaceBatchRefs,
  searchResultTypes,
  suggestionLimit,
  states,
  ticketPredicates,
  ticketSummarySchema,
  type CustomFieldValue,
  type EligibilityFilter,
  type TicketPredicate,
  type ParsedInput,
  type Output,
} from "@kanvil/contracts";
import { eventAgent } from "@kanvil/contracts/agents";
// Shared predicates so "open" and "overdue" mean one thing in filters, counts, and eligibility.
export const openTicket = notInArray(tickets.status, [...closedStates]);
export const overdueTicket = sql`${tickets.dueAt} < now()`;
// Label names sort case-insensitively with a stable byte-order tiebreak.
export const labelOrder = (column: AnyColumn | SQL | SQL.Aliased) => [
  asc(sql`lower(${column}) COLLATE "C"`),
  asc(sql`${column} COLLATE "C"`),
];
// Contracts carry ISO strings; the columns store timestamps.
const toDate = (value: string | null) => (value ? new Date(value) : null);
function dateColumns(dates: {
  startAt?: string | null | undefined;
  dueAt?: string | null | undefined;
}) {
  return {
    ...(dates.startAt === undefined ? {} : { startAt: toDate(dates.startAt) }),
    ...(dates.dueAt === undefined ? {} : { dueAt: toDate(dates.dueAt) }),
  };
}
// A ticket's schedule, from its start (or due) date to its due (or start) date.
export const scheduleStart = sql`coalesce(${tickets.startAt}, ${tickets.dueAt})`;
export const scheduleEnd = sql`coalesce(${tickets.dueAt}, ${tickets.startAt})`;
// Checks the dates a write leaves on the ticket, so moving either side keeps the order. A bulk
// edit names the ticket that would break.
function assertSchedule(startAt: Date | null, dueAt: Date | null, key?: string) {
  if (!startAt || !dueAt || startAt <= dueAt) return;
  const message = key
    ? `${key} would start after its due date`
    : "The start date must be on or before the due date";
  fail(400, "validation_error", message, [{ path: "startAt", message }]);
}

type ReadinessInput = Pick<
  typeof tickets.$inferSelect,
  "id" | "status" | "archived" | "automationReady" | "holdReason" | "difficulty"
> &
  Partial<Pick<typeof tickets.$inferSelect, "description" | "acceptanceCriteria">>;

async function readinessMany(ctx: Context, selected: readonly ReadinessInput[], asOf?: Date) {
  const ids = selected.map((ticket) => ticket.id);
  const result = new Map<string, Output<"get_ticket">["readiness"]>();
  if (!ids.length) return result;
  const at = asOf ?? (ctx.collection?.asOf ? new Date(ctx.collection.asOf) : ctx.now());
  const needsPresence = selected.some(
    (ticket) => ticket.description === undefined || ticket.acceptanceCriteria === undefined,
  );
  const presence = needsPresence
    ? new Map(
        (
          await ctx.db
            .select({
              id: tickets.id,
              hasDescription: sql<boolean>`${tickets.description} ~ '\\S'`,
              hasAcceptanceCriteria: sql<boolean>`${tickets.acceptanceCriteria} ~ '\\S'`,
            })
            .from(tickets)
            .where(inArray(tickets.id, ids))
        ).map((row) => [row.id, row]),
      )
    : undefined;
  const blockers = await ctx.db
    .select({ targetId: relations.targetId, ticket: tickets })
    .from(relations)
    .innerJoin(tickets, eq(tickets.id, relations.sourceId))
    .where(and(inArray(relations.targetId, ids), eq(relations.type, "blocks")));
  const children = await ctx.db.select().from(tickets).where(inArray(tickets.parentId, ids));
  const ownership = await ctx.db.select().from(claims).where(inArray(claims.ticketId, ids));
  const duplicates = await ctx.db
    .select({ sourceId: relations.sourceId })
    .from(relations)
    .where(and(inArray(relations.sourceId, ids), eq(relations.type, "duplicate")));
  const here = project(ctx).id;
  const elsewhere = blockers.some(
    (row) => !complete(row.ticket.status) && row.ticket.projectId !== here,
  );
  const readable = new Set([
    here,
    ...(elsewhere ? await accessibleProjectRows(ctx.db, ctx.actor) : []).map((row) => row.id),
  ]);
  for (const ticket of selected) {
    const reasons: Output<"get_ticket">["readiness"]["reasons"] = [];
    const hasDescription =
      ticket.description !== undefined
        ? Boolean(ticket.description.trim())
        : Boolean(presence?.get(ticket.id)?.hasDescription);
    const hasAcceptanceCriteria =
      ticket.acceptanceCriteria !== undefined
        ? Boolean(ticket.acceptanceCriteria.trim())
        : Boolean(presence?.get(ticket.id)?.hasAcceptanceCriteria);
    if (project(ctx).archivedAt)
      reasons.push({ code: "project_archived", message: "The project is archived" });
    if (ticket.status !== "todo" || ticket.archived)
      reasons.push({ code: "not_open", message: "Ticket must be in a To do state and unarchived" });
    if (!ticket.automationReady)
      reasons.push({ code: "not_enabled", message: "Agent work has not been enabled" });
    if (ticket.holdReason) reasons.push({ code: "hold", message: ticket.holdReason });
    if (!hasDescription)
      reasons.push({ code: "missing_description", message: "Add a description" });
    if (!hasAcceptanceCriteria)
      reasons.push({ code: "missing_acceptance_criteria", message: "Add acceptance criteria" });
    if (!ticket.difficulty)
      reasons.push({ code: "missing_difficulty", message: "Choose a difficulty" });
    const dependencies = [
      ...blockers.filter((row) => row.targetId === ticket.id).map((row) => row.ticket),
      ...children.filter((row) => row.parentId === ticket.id),
    ];
    const seen = new Set<string>();
    for (const dependency of dependencies)
      if (!complete(dependency.status) && !seen.has(dependency.id)) {
        seen.add(dependency.id);
        if (readable.has(dependency.projectId)) {
          reasons.push({
            code: "dependency",
            message: `${dependency.key} is unfinished`,
            ticketId: dependency.id,
            ticketKey: dependency.key,
            ticketProjectId: dependency.projectId,
          });
        } else {
          reasons.push({
            code: "dependency",
            message: "A restricted dependency is unfinished",
            restricted: true,
          });
        }
      }
    if (duplicates.some((row) => row.sourceId === ticket.id))
      reasons.push({ code: "duplicate", message: "This ticket is marked as a duplicate" });
    const claim = ownership.find((row) => row.ticketId === ticket.id);
    if (claim) {
      const expired = claim.expiresAt <= at;
      reasons.push({
        code: expired ? "claim_recovery_required" : "claimed",
        message: expired
          ? "Confirm the previous worker stopped before recovering ownership"
          : `Claimed by ${claim.workerId}`,
        workerId: claim.workerId,
        ...(!expired ? { expiresAt: claim.expiresAt.toISOString() } : {}),
      });
    }
    result.set(ticket.id, { ready: reasons.length === 0, reasons });
  }
  return result;
}
function claimExpiry(ctx: Context, requested?: number) {
  const leaseSeconds = requested ?? Math.min(300, ctx.claimMaxLeaseSeconds);
  if (leaseSeconds > ctx.claimMaxLeaseSeconds)
    fail(400, "validation_error", "Claim lease exceeds the configured maximum", {
      path: "leaseSeconds",
      maximum: ctx.claimMaxLeaseSeconds,
    });
  return new Date(ctx.now().getTime() + leaseSeconds * 1000);
}
export async function readiness(ctx: Context, ticket: typeof tickets.$inferSelect) {
  return requireRow((await readinessMany(ctx, [ticket])).get(ticket.id));
}
// Uses the effective role, so workspace members of a workspace-visible project count.
async function projectMember(ctx: Context, userId: string) {
  const { id } = project(ctx);
  return !!one(
    await ctx.db
      .select({ role: projectRoleSQL(userId, id) })
      .from(projects)
      .where(eq(projects.id, id)),
  ).role;
}
// New names register as project labels unless the workspace already defines them.
async function registerLabels(ctx: Context, labels: readonly string[] | undefined) {
  if (!labels?.length) return;
  const shared = new Set(
    (
      await ctx.db
        .select({ name: workspaceLabels.name })
        .from(workspaceLabels)
        .where(
          and(
            eq(workspaceLabels.workspaceId, project(ctx).workspaceId),
            inArray(workspaceLabels.name, [...labels]),
          ),
        )
    ).map((row) => row.name),
  );
  const own = labels.filter((name) => !shared.has(name));
  if (own.length)
    await ctx.db
      .insert(projectLabels)
      .values(own.map((name) => ({ projectId: project(ctx).id, name })))
      .onConflictDoNothing();
}
// The Epics among `epicIds` the caller can read, of the project's workspace or of another one when
// the Epic allows other workspaces. Non-members of the Epic's workspace and project-bound credentials read none,
// as they cannot read list_epics.
async function readableEpics(ctx: Context, epicIds: readonly string[]) {
  if (ctx.actor.projectIds || !epicIds.length) return [];
  return ctx.db
    .select()
    .from(epics)
    .where(
      and(
        inArray(epics.id, [...epicIds]),
        or(eq(epics.workspaceId, project(ctx).workspaceId), eq(epics.allowOtherWorkspaces, true)),
        ctx.actor.admin
          ? undefined
          : exists(
              ctx.db
                .select({ userId: workspaceMembers.userId })
                .from(workspaceMembers)
                .where(
                  and(
                    eq(workspaceMembers.workspaceId, epics.workspaceId),
                    eq(workspaceMembers.userId, ctx.actor.id),
                  ),
                ),
            ),
      ),
    );
}
// Tickets in this Epic, whatever other Epics they belong to.
export const inEpic = (ctx: Context, epicId: string) =>
  inArray(
    tickets.id,
    ctx.db
      .select({ id: ticketEpics.ticketId })
      .from(ticketEpics)
      .where(eq(ticketEpics.epicId, epicId)),
  );
type EpicWrite = Pick<ParsedInput<"update_ticket">["changes"], "epicId" | "epicIds">;
// The whole membership a write asks for and the field that named it, or nothing when it names none.
function writtenEpics({ epicId, epicIds }: EpicWrite) {
  if (epicIds) return { path: "epicIds", ids: epicIds };
  return epicId === undefined ? undefined : { path: "epicId", ids: epicId ? [epicId] : [] };
}
// New memberships need a readable, unarchived Epic; ones a ticket already holds are not checked.
async function assertJoinableEpics(ctx: Context, epicIds: readonly string[], path: string) {
  const found = await readableEpics(ctx, epicIds);
  if (found.length < epicIds.length) fail(404, "not_found", "Epic was not found");
  if (found.some((epic) => epic.archived)) {
    const message = "Restore this Epic before adding tickets to it";
    fail(400, "validation_error", message, [{ path, message }]);
  }
}
// Adds memberships in the order given: a transaction has one timestamp, so each ticket's Epics
// step it by a microsecond.
async function joinEpics(
  ctx: Context,
  joining: readonly { ticketId: string; epicIds: readonly string[] }[],
) {
  await insertAll(
    joining.flatMap(({ ticketId, epicIds }) =>
      epicIds.map((epicId, index) => ({
        ticketId,
        epicId,
        createdAt: sql`now() + ${index} * interval '1 microsecond'`,
      })),
    ),
    (batch) => ctx.db.insert(ticketEpics).values(batch).returning(),
  );
}
// `epicId` is derived, so it changed only when another Epic came first.
export const changedEpicFields = (
  before: string | null | undefined,
  after: { epicId: string | null },
) => (before === after.epicId ? ["epicIds"] : ["epicIds", "epicId"]);
async function validateReferences(
  ctx: Context,
  subjects: readonly { id: string; epicIds: readonly string[] }[],
  changes: EpicWrite &
    Pick<ParsedInput<"update_ticket">["changes"], "assigneeId" | "parentId" | "labels">,
) {
  await registerLabels(ctx, changes.labels);
  const written = writtenEpics(changes);
  if (written)
    await assertJoinableEpics(
      ctx,
      written.ids.filter((id) => subjects.some((subject) => !subject.epicIds.includes(id))),
      written.path,
    );
  if (changes.assigneeId && !(await projectMember(ctx, changes.assigneeId)))
    fail(400, "invalid_assignee", "Assign a project member");
  if (changes.parentId) {
    const parent = await getTicket(ctx, changes.parentId);
    await assertNoCycle(
      ctx,
      subjects.map((subject) => subject.id),
      parent.id,
    );
  }
}
// Parents and blockers form one dependency graph across every project. The new edge closes a
// cycle when its source is already reachable from its target.
export async function assertNoCycle(ctx: Context, sourceIds: string[], targetId: string) {
  if (sourceIds.includes(targetId))
    fail(409, "dependency_cycle", "A ticket cannot depend on itself");
  const { rows } = await ctx.db.execute(sql`WITH RECURSIVE reach(id) AS (
      SELECT ${targetId}::uuid
      UNION
      SELECT edge.next FROM reach JOIN (
        SELECT source_id AS id, target_id AS next FROM ${relations} WHERE type = 'blocks'
        UNION ALL
        SELECT id, parent_id FROM ${tickets} WHERE parent_id IS NOT NULL
      ) edge ON edge.id = reach.id
    )
    SELECT 1 FROM reach WHERE ${inArray(sql`id`, sourceIds)} LIMIT 1`);
  if (rows.length)
    fail(409, "dependency_cycle", "This relationship would create a dependency cycle");
}
// Reading another project lets a writer here depend on its tickets and link to them. An edge that
// constrains one of its tickets, as the blocked side of `blocks` or the duplicate, needs write
// there too, to add or to remove.
export async function assertMayConstrain(
  ctx: Context,
  relation: { type: string; sourceId: string; targetId: string },
  sides: readonly { id: string; projectId: string }[],
) {
  const constrained =
    relation.type === "blocks"
      ? relation.targetId
      : relation.type === "duplicate"
        ? relation.sourceId
        : null;
  const side = sides.find((item) => item.id === constrained);
  if (side && side.projectId !== project(ctx).id)
    await context(ctx.db, ctx.actor, "write", side.projectId);
}
// Only incoming blockers can be added together. They share a target, so a single traversal
// from it detects every possible cycle, and the caller only needs write access here.
export async function addRelations(
  ctx: Context,
  current: typeof tickets.$inferSelect,
  input:
    | Pick<ParsedInput<"add_relation">, "targetId" | "type" | "direction">
    | { blockedBy: string[] },
) {
  const batch = "blockedBy" in input;
  const identifiers = batch ? input.blockedBy : [input.targetId];
  if (!identifiers.length) return [];
  const type = batch ? "blocks" : input.type;
  const incoming = batch || input.direction === "incoming";
  const resolved = await relationSides(ctx, identifiers);
  // A key and an ID for the same blocker make one edge and one pair of events.
  const others = new Map(resolved.map((ticket) => [ticket.id, ticket]));
  if (others.has(current.id)) fail(409, "invalid_relation", "Choose a different ticket");
  const edges = [...others.keys()].map((id) => {
    const pair = incoming ? [id, current.id] : [current.id, id];
    const [sourceId, targetId] = type === "related" ? pair.toSorted() : pair;
    return {
      projectId: project(ctx).id,
      sourceId: requireRow(sourceId),
      targetId: requireRow(targetId),
      type,
    };
  });
  const sides = [current, ...others.values()];
  await assertMayConstrain(ctx, one(edges), sides);
  if (type === "blocks")
    await assertNoCycle(
      ctx,
      edges.map((edge) => edge.sourceId),
      one(edges).targetId,
    );
  const rows = await ctx.db
    .insert(relations)
    .values(edges)
    .onConflictDoUpdate({
      target: [relations.sourceId, relations.targetId, relations.type],
      set: { type },
    })
    .returning();
  // RETURNING need not preserve the request order used by the feed.
  const bySource = new Map(rows.map((row) => [row.sourceId, row]));
  return edges.map((edge) => {
    const row = requireRow(bySource.get(edge.sourceId));
    return { row, events: relationEvents("relation.added", row, sides) };
  });
}
// Applies one or many ticket updates with batched reads, shared validation, and a set-based write,
// returning rows and events in the caller's input order.
export async function updateTicketRows(
  ctx: Context,
  items: readonly { ticketId: string; expectedVersion: number; claimId?: string | undefined }[],
  changes: ParsedInput<"update_ticket">["changes"],
) {
  const currents = await getTickets(
    ctx,
    items.map((item) => item.ticketId),
  );
  const seen = new Set<string>();
  for (const current of currents) {
    // A key and its UUID, or two spellings of a key, name one ticket.
    if (seen.has(current.id))
      fail(400, "validation_error", "Each ticket can appear only once", { ticketId: current.id });
    seen.add(current.id);
  }
  const heldClaims = await loadTicketClaims(ctx, [...seen]);
  for (const [index, item] of items.entries()) {
    const current = requireRow(currents[index]);
    assertVersion(current, item.expectedVersion, "ticket");
    assertTicketClaim(ctx, current, heldClaims.get(current.id), item.claimId);
  }
  return persistTicketChanges(ctx, currents, changes);
}
// Applies one update and returns its event so callers can publish singly or in a batch.
export async function updateTicketRow(ctx: Context, input: ParsedInput<"update_ticket">) {
  const { rows, pending } = await updateTicketRows(
    ctx,
    [{ ticketId: input.ticketId, expectedVersion: input.expectedVersion, claimId: input.claimId }],
    input.changes,
  );
  return { row: one(rows), event: one(pending) };
}
// Label administration changes only labels and never takes or clears worker ownership.
export async function updateTicketLabels(
  ctx: Context,
  input: Pick<ParsedInput<"update_ticket_labels">, "ticketId" | "expectedVersion" | "labels">,
) {
  if (!can(ctx, "project.manage") && !can(ctx, "workspace.manage"))
    fail(403, "forbidden", "Label administration permission is required");
  const current = await getTicket(ctx, input.ticketId);
  assertVersion(current, input.expectedVersion, "ticket");
  const { rows, pending } = await persistTicketChanges(ctx, [current], { labels: input.labels });
  return { row: one(rows), event: one(pending) };
}
// A definition migration moves one ticket through the shared versioned write under the
// definition-administration ownership policy instead of the worker claim check.
export async function migrateTicketRow(
  ctx: Context,
  input: Pick<ParsedInput<"update_ticket">, "ticketId" | "expectedVersion" | "changes">,
) {
  const current = await getTicket(ctx, input.ticketId);
  assertVersion(current, input.expectedVersion, "ticket");
  await assertDefinitionMigration(ctx, [current]);
  const { rows, pending } = await persistTicketChanges(ctx, [current], input.changes);
  return { row: one(rows), event: one(pending) };
}
async function persistTicketChanges(
  ctx: Context,
  currents: readonly TicketRow[],
  changes: ParsedInput<"update_ticket">["changes"],
) {
  if (!currents.length) return { rows: [], pending: [] as PendingEvent[] };
  await validateReferences(ctx, currents, changes);
  const needsFallbackState =
    changes.stateId !== undefined ||
    (changes.status !== undefined && currents.some((current) => current.status !== changes.status));
  const sharedState = needsFallbackState ? await resolveState(ctx, changes) : undefined;
  const stateChanged = changes.stateId !== undefined || changes.status !== undefined;
  const { startAt, dueAt, customFields, epicId, epicIds, ...values } = changes,
    dates = dateColumns({ startAt, dueAt }),
    written = writtenEpics({ epicId, epicIds });
  const projectFields = customFields ? await projectCustomFields(ctx) : undefined;
  const nextCustomFields = customFields
    ? currents.map((current) => ({
        id: current.id,
        values: applyCustomFieldValues(projectFields ?? [], current.customFields, customFields),
      }))
    : undefined;
  for (const current of currents)
    assertSchedule(
      dates.startAt === undefined ? current.startAt : dates.startAt,
      dates.dueAt === undefined ? current.dueAt : dates.dueAt,
      current.key,
    );
  const now = new Date();
  const stateSet =
    changes.stateId !== undefined && sharedState
      ? sharedState
      : changes.status !== undefined
        ? sharedState
          ? {
              status: sharedState.status,
              stateId: sql<string>`CASE WHEN ${tickets.status} = ${sharedState.status} THEN ${tickets.stateId} ELSE ${sharedState.stateId}::uuid END`,
            }
          : { status: changes.status }
        : {};
  const customFieldsSet = nextCustomFields
    ? nextCustomFields.length === 1
      ? { customFields: one(nextCustomFields).values }
      : {
          customFields: sql<Record<string, CustomFieldValue>>`CASE ${tickets.id} ${sql.join(
            nextCustomFields.map(
              (item) => sql`WHEN ${item.id}::uuid THEN ${JSON.stringify(item.values)}::jsonb`,
            ),
            sql` `,
          )} END`,
        }
    : {};
  const ids = currents.map((current) => current.id);
  // Memberships go first, so the update below returns them.
  if (written) {
    if (currents.some((current) => current.epicIds.some((id) => !written.ids.includes(id))))
      await ctx.db
        .delete(ticketEpics)
        .where(
          and(
            inArray(ticketEpics.ticketId, ids),
            written.ids.length ? notInArray(ticketEpics.epicId, written.ids) : undefined,
          ),
        );
    await joinEpics(
      ctx,
      currents.map((current) => ({
        ticketId: current.id,
        epicIds: written.ids.filter((id) => !current.epicIds.includes(id)),
      })),
    );
  }
  const updated = await ctx.db
    .update(tickets)
    .set({
      ...values,
      ...stateSet,
      ...dates,
      ...customFieldsSet,
      version: sql`${tickets.version} + 1`,
      updatedAt: now,
    })
    .where(
      ids.length === 1
        ? eq(tickets.id, one(ids))
        : and(eq(tickets.projectId, project(ctx).id), inArray(tickets.id, ids)),
    )
    .returning(ticketColumns);
  const byId = new Map(updated.map((row) => [row.id, row]));
  const rows = currents.map((current) => requireRow(byId.get(current.id)));
  await subscribeMany(
    ctx,
    rows.flatMap((row) =>
      row.assigneeId
        ? [{ projectId: row.projectId, ticketId: row.id, userId: row.assigneeId }]
        : [],
    ),
  );
  // A state change is a status change, whichever of the two the caller wrote.
  const changedFields = [
    ...new Set([
      ...Object.keys(changes).filter((field) => field !== "epicId" && field !== "epicIds"),
      ...(stateChanged ? ["status", "stateId"] : []),
    ]),
  ];
  const pendingEvents: PendingEvent[] = rows.map((row, index) => ({
    type: "ticket.updated",
    ticketId: row.id,
    data: {
      version: row.version,
      changedFields: written
        ? [...changedFields, ...changedEpicFields(currents[index]?.epicId, row)]
        : changedFields,
      ...(written && { epicIds: row.epicIds, epicId: row.epicId }),
    },
  }));
  return { rows, pending: pendingEvents };
}
export async function updateTicket(ctx: Context, input: ParsedInput<"update_ticket">) {
  const { row, event } = await updateTicketRow(ctx, input);
  await publish(ctx, event.type, event.ticketId, event.data);
  return row;
}
// Label usage counts in the context project, or in the projects `where` selects.
export function labelUsage(
  ctx: Context,
  archived: "include" | "exclude" | "only",
  where: SQL = eq(tickets.projectId, project(ctx).id),
) {
  const labels = ctx.db
    .select({ name: sql<string>`unnest(${tickets.labels})`.as("name") })
    .from(tickets)
    .where(
      and(where, archived === "include" ? undefined : eq(tickets.archived, archived === "only")),
    )
    .as("ticket_labels");
  return ctx.db
    .select({ name: labels.name, count: count().as("count") })
    .from(labels)
    .groupBy(labels.name);
}
// Windows run from the database clock: overdue is in the past, today and week look ahead.
function dueWhere(due: ParsedInput<"list_tickets">["due"], asOf?: string) {
  const now = asOf ? sql`${asOf}::timestamptz` : sql`now()`;
  const dueWithin = (interval: string) =>
    and(sql`${tickets.dueAt} >= ${now}`, sql`${tickets.dueAt} < ${now} + ${interval}::interval`);
  switch (due) {
    case "overdue":
      return and(sql`${tickets.dueAt} < ${now}`, openTicket);
    case "today":
      return and(dueWithin("1 day"), openTicket);
    case "week":
      return and(dueWithin("7 days"), openTicket);
    case "scheduled":
      return isNotNull(tickets.dueAt);
    case "none":
      return isNull(tickets.dueAt);
    default:
      return undefined;
  }
}
// One predicate per normalized filter; lists and search share it. Excluding a value keeps tickets
// where the field is unset, and the assignee value "none" stands for unassigned.
const filterColumns = {
  status: tickets.status,
  priority: tickets.priority,
  kind: tickets.kind,
  difficulty: tickets.difficulty,
};
const closedStatesSQL = sql.join(
  closedStates.map((state) => sql`${state}`),
  sql`, `,
);
// Mirrors `readinessMany` in SQL so list pagination, totals, and saved views match eligibility.
function eligibilityCondition(value: EligibilityFilter, atSql: SQL) {
  const projectArchived = sql`EXISTS (SELECT 1 FROM ${projects} WHERE ${projects.id} = ${tickets.projectId} AND ${projects.archivedAt} IS NOT NULL)`;
  const dependencyBlocked = sql`(
    EXISTS (
      SELECT 1 FROM ${relations} r
      JOIN ${tickets} dep ON dep.id = r.source_id
      WHERE r.target_id = ${tickets.id}
        AND r.type = 'blocks'
        AND dep.status NOT IN (${closedStatesSQL})
    )
    OR EXISTS (
      SELECT 1 FROM ${tickets} child
      WHERE child.parent_id = ${tickets.id}
        AND child.status NOT IN (${closedStatesSQL})
    )
  )`;
  const missingRequirements = sql`(${tickets.description} !~ '\\S' OR ${tickets.acceptanceCriteria} !~ '\\S' OR ${tickets.difficulty} IS NULL)`;
  const held = sql`(coalesce(${tickets.holdReason}, '') <> '')`;
  const isDuplicate = sql`EXISTS (SELECT 1 FROM ${relations} r WHERE r.source_id = ${tickets.id} AND r.type = 'duplicate')`;
  const hasClaim = sql`EXISTS (SELECT 1 FROM ${claims} c WHERE c.ticket_id = ${tickets.id})`;
  const conditions: Record<EligibilityFilter, SQL> = {
    ready: sql`(
      NOT ${projectArchived}
      AND ${tickets.status} = 'todo'
      AND NOT ${tickets.archived}
      AND ${tickets.automationReady}
      AND NOT ${held}
      AND NOT ${missingRequirements}
      AND NOT ${dependencyBlocked}
      AND NOT ${isDuplicate}
      AND NOT ${hasClaim}
    )`,
    blocked: dependencyBlocked,
    missing_requirements: missingRequirements,
    held,
    claimed: sql`EXISTS (SELECT 1 FROM ${claims} c WHERE c.ticket_id = ${tickets.id} AND c.expires_at > ${atSql})`,
    expired_claim: sql`EXISTS (SELECT 1 FROM ${claims} c WHERE c.ticket_id = ${tickets.id} AND c.expires_at <= ${atSql})`,
  };
  return conditions[value];
}
function predicateSQL({ field, operator, values }: TicketPredicate, asOf?: Date) {
  if (field === "customField") return customFieldPredicate(operator, values);
  if (field === "label") {
    const overlap = sql`${tickets.labels} && ${sql.param(values)}::text[]`;
    return operator === "any" ? overlap : sql`NOT (${overlap})`;
  }
  if (field === "automation") {
    const ready = sql`(${tickets.automationReady} AND ${tickets.holdReason} IS NULL)`;
    const match = or(...values.map((value) => (value === "ready" ? ready : sql`NOT ${ready}`)));
    return operator === "any" ? match : sql`NOT (${match})`;
  }
  if (field === "eligibility") {
    const atSql = asOf ? sql`${asOf.toISOString()}::timestamptz` : sql`now()`;
    const conditions = values.map((value) =>
      eligibilityCondition(filterFields.eligibility.parse(value), atSql),
    );
    const match = or(...conditions);
    return operator === "any" ? match : sql`NOT (${match})`;
  }
  const column = field === "assigneeId" ? tickets.assigneeId : filterColumns[field];
  const named = field === "assigneeId" ? values.filter((value) => value !== "none") : values,
    unset = field === "assigneeId" && values.includes("none");
  if (operator === "any")
    return or(
      named.length ? inArray(column, named) : undefined,
      unset ? isNull(column) : undefined,
    );
  return and(
    named.length ? or(isNull(column), notInArray(column, named)) : undefined,
    unset ? isNotNull(column) : undefined,
  );
}
export const predicateWhere = (filter: Parameters<typeof ticketPredicates>[0], asOf?: Date) =>
  and(...ticketPredicates(filter).map((predicate) => predicateSQL(predicate, asOf)));
// One description drives ORDER BY, boundary extraction and the lexicographic seek.
// Project numbers are unique within a project. Cross-project lists also need the UUID.
type SortTerm = { value: SQL | AnyColumn; direction?: "asc" | "desc"; nullable?: boolean };
const assigneeName = sql<string>`lower(${user.name})`;
const ordering = (terms: SortTerm[]) =>
  terms.map(({ value, direction }) =>
    direction === "desc" ? sql`${value} DESC NULLS LAST` : sql`${value} ASC NULLS LAST`,
  );
function ticketOrder({
  sort = "priority",
  order,
}: Pick<ParsedInput<"list_tickets">, "sort" | "order">): SortTerm[] {
  const direction = order ?? defaultOrder[sort];
  const primary: Record<typeof sort, SQL | AnyColumn> = {
    priority: priorityRank(tickets.priority),
    updated: tickets.updatedAt,
    created: tickets.createdAt,
    title: sql`lower(${tickets.title})`,
    labels: sql`(SELECT min(lower(label) COLLATE "C") FROM unnest(${tickets.labels}) AS label)`,
    due: tickets.dueAt,
    start: scheduleStart,
    number: tickets.number,
    status: sql`${rank(tickets.status, states)} * 1000 + (SELECT workflow_states.position FROM workflow_states WHERE workflow_states.id = tickets.state_id)`,
    difficulty: rank(tickets.difficulty, difficulties),
    kind: tickets.kind,
    assignee: sql`(SELECT ${assigneeName} FROM ${user} WHERE ${user.id} = ${tickets.assigneeId})`,
    manual: tickets.position,
  };
  const nullable = ["labels", "due", "start", "difficulty", "assignee"].includes(sort);
  return [
    { value: primary[sort], direction, nullable },
    ...(sort === "number" ? [] : [{ value: tickets.number }]),
  ];
}
const relevanceOrder = (q: string, relevance: SQL<number>): SortTerm[] => [
  { value: sql`CASE WHEN ${ticketMatch(q)} THEN 0 ELSE 1 END` },
  { value: relevance, nullable: true },
  { value: tickets.updatedAt, direction: "desc" },
];
// A ticket list's `q` keeps what search_tickets matches on PostgreSQL on every engine: the exact key
// or ID, or every quoted phrase on its word boundaries and the free text as written. The external
// index's fuzzy terms would let `oxlint` match `lint` and inflate `total`, so the index only ranks.
// Without `sort`, a query orders by relevance.
async function listQuery(
  ctx: Context,
  projectIds: readonly string[],
  input: Pick<ParsedInput<"list_tickets">, "q" | "sort" | "order">,
) {
  if (!input.q) return { where: undefined, order: ticketOrder(input) };
  const where = or(ticketMatch(input.q), postgresSearch(input.q));
  if (input.sort) return { where, order: ticketOrder(input) };
  const match = await ctx.search.where(ctx.db, projectIds, input.q);
  return { where, order: [...relevanceOrder(input.q, match.rank), { value: tickets.number }] };
}
// Keep the Markdown columns available to search predicates without reading them into list rows.
const {
  description: _description,
  acceptanceCriteria: _criteria,
  position: _position,
  intakeCredentialId: _intake,
  ...listColumns
} = ticketColumns;

// One round trip returns the page and its total; a second count runs only for an empty page past the start.
async function pageOf<Columns extends Partial<typeof ticketColumns>>(
  ctx: Context,
  where: ReturnType<typeof and>,
  order: SQL[],
  input: { limit: number; offset: number },
  columns: Columns,
) {
  const rows = await ctx.db
    .select({ ...columns, total: sql<number>`count(*) over()`.mapWith(Number) })
    .from(tickets)
    .where(where)
    .orderBy(...order)
    .limit(input.limit)
    .offset(input.offset);
  const total =
    rows[0]?.total ??
    (input.offset
      ? one(await ctx.db.select({ count: count() }).from(tickets).where(where)).count
      : 0);
  return { items: rows.map(({ total: _total, ...row }) => row), total };
}
// Preserve PostgreSQL precision (including timestamp microseconds) as text. Bind each
// value back against its original expression so PostgreSQL infers the comparison type.
function seek(order: SortTerm[], values: (string | null)[]) {
  if (order.length !== values.length) return staleContinuation();
  if (order.every((term) => term.direction !== "desc" && !term.nullable))
    return sql`ROW(${sql.join(
      order.map((term) => sql`${term.value}`),
      sql`, `,
    )}) > ROW(${sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    )})`;
  const prefix: SQL[] = [];
  const alternatives: SQL[] = [];
  for (const [i, { value, direction, nullable }] of order.entries()) {
    const boundary = values[i];
    if (boundary !== null) {
      const beyond =
        direction === "desc" ? sql`${value} < ${boundary}` : sql`${value} > ${boundary}`;
      alternatives.push(sql`(${and(...prefix, or(beyond, nullable ? isNull(value) : undefined))})`);
      prefix.push(sql`${value} = ${boundary}`);
    } else prefix.push(isNull(value));
  }
  return or(...alternatives);
}
const dialect = new PgDialect();
const planRow = z.object({
  total: z.number(),
  boundaries: z.array(z.array(z.string().nullable())),
});
async function continuationPage(
  ctx: Context,
  where: ReturnType<typeof and>,
  order: SortTerm[],
  { limit, sort }: Pick<ParsedInput<"list_tickets">, "limit" | "sort">,
  columns: typeof listColumns | typeof ticketColumns,
  restrictedCount?: number,
) {
  const { tokens, scope, asOf, after } = requireRow(ctx.collection);
  const by = ordering(order);
  // The external index can catch up or fall back without a new ticket event. Bind
  // the effective rank parameters and resolved project set as well as the request.
  const signature = createHash("sha256").update(
    JSON.stringify(dialect.sqlToQuery(sql`${where} ORDER BY ${sql.join(by, sql`, `)}`)),
  );
  // Profile renames have no ticket event. Bind the resolved ordering keys for just
  // the matching assignees in the same repeatable-read snapshot as the page.
  if (sort === "assignee") {
    const assigned = ctx.db.select({ id: tickets.assigneeId }).from(tickets).where(where);
    const names = await ctx.db
      .select({ id: user.id, name: assigneeName })
      .from(user)
      .where(inArray(user.id, assigned))
      .orderBy(user.id);
    signature.update(JSON.stringify(names));
  }
  const fingerprint = signature.digest("base64url");
  if (after && after.ordering !== fingerprint) return staleContinuation();
  const remaining = and(where, after ? seek(order, after.values) : undefined);
  const rows = await ctx.db
    .select(columns)
    .from(tickets)
    .where(remaining)
    .orderBy(...by)
    .limit(limit);
  const offset = after?.offset ?? 0;
  const span = limit * continuationWindow;
  if (after) {
    if (rows.length !== Math.min(limit, after.total - offset)) return staleContinuation();
    if (offset % span || offset + limit >= after.total) return { items: rows, total: after.total };
  }
  if (rows.length < limit) return { items: rows, total: rows.length, continuations: [] };
  // Only the initial count visits every match. Subsequent windows seek from the last
  // boundary and stop after one span. Build JSON only for the bounded set of page ends.
  const fields = order.map((term, i) => sql`${term.value} AS ${sql.identifier("k" + i)}`);
  const tuple = sql.join(
    order.map((_, i) => sql`${sql.identifier("k" + i)}::text`),
    sql`, `,
  );
  const orderingSQL = sql.join(by, sql`, `);
  const result = await ctx.db.execute(sql`
    SELECT ${after ? sql`${after.total}::int` : sql`count(*)::int`} AS total,
      coalesce(json_agg(json_build_array(${tuple}) ORDER BY ordinal)
        FILTER (WHERE ordinal <= ${span} AND ordinal % ${limit}=0),'[]') AS boundaries
    FROM (SELECT row_number() OVER (ORDER BY ${orderingSQL}) AS ordinal,
      ${sql.join(fields, sql`, `)} FROM ${tickets} WHERE ${remaining ?? sql`true`}
      ${after ? sql`ORDER BY ${orderingSQL} LIMIT ${span}` : sql``}) AS ranked`);
  const { total, boundaries } = planRow.parse(one(result.rows));
  const continuations = boundaries
    .slice(0, Math.ceil((total - offset) / limit) - 1)
    .map((values, index) =>
      tokens.seal({
        scope,
        ordering: fingerprint,
        total,
        asOf,
        values,
        offset: offset + (index + 1) * limit,
        restrictedCount,
      }),
    );
  return { items: rows, total, continuations };
}
export async function collectionPage(
  ctx: Context,
  where: ReturnType<typeof and>,
  order: SortTerm[],
  input: Pick<ParsedInput<"list_tickets">, "limit" | "offset" | "view" | "sort">,
  restrictedCount?: number,
  options?: { includeReadiness?: boolean; asOf?: Date },
) {
  const read = (columns: typeof listColumns | typeof ticketColumns) =>
    ctx.collection
      ? continuationPage(ctx, where, order, input, columns, restrictedCount)
      : pageOf(ctx, where, ordering(order), input, columns);
  if (input.view === "full") return read(ticketColumns);
  const page = await read(listColumns);
  if (input.view === "list") {
    const [eligibility, unread] = await Promise.all([
      options?.includeReadiness ? readinessMany(ctx, page.items, options.asOf) : undefined,
      unreadCommentCounts(
        ctx.db,
        ctx.actor.id,
        page.items.map((row) => row.id),
      ),
    ]);
    return {
      ...page,
      items: page.items.map((row) => ({
        ...row,
        ...(eligibility ? { readiness: requireRow(eligibility.get(row.id)) } : {}),
        unreadCommentCount: unread.get(row.id) ?? 0,
      })),
    };
  }
  return input.view === "summary" ? { ...page, items: page.items.map(summarize) } : page;
}
const copySuffix = " (copy)";
// Takes the context project's next numbers, their keys under the current prefix, and evenly-spaced
// places at the end of its order. Numbers only grow, so with reserved prefixes no key is issued twice.
async function allocateTickets(ctx: Context, amount: number) {
  const counter = one(
    await ctx.db
      .update(projects)
      .set({ nextNumber: sql`${projects.nextNumber} + ${amount}` })
      .where(eq(projects.id, project(ctx).id))
      .returning(),
  );
  const first = counter.nextNumber - amount;
  const positions =
    amount === 1
      ? [endPosition(ticketPositions, eq(tickets.projectId, counter.id))]
      : await endPositions(ctx, ticketPositions, eq(tickets.projectId, counter.id), amount);
  return positions.map((position, index) => {
    const number = first + index;
    return { projectId: counter.id, number, key: `${counter.key}-${number}`, position };
  });
}
async function allocateTicket(ctx: Context) {
  return one(await allocateTickets(ctx, 1));
}
async function forBatchItem<T>(ref: string, index: number, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const message = `Item "${ref}": ${error.message}`;
    if (Array.isArray(error.details)) {
      const details = error.details.map((entry: unknown) =>
        typeof entry === "object" &&
        entry !== null &&
        "path" in entry &&
        typeof entry.path === "string"
          ? { ...entry, path: `tickets.${index}.${entry.path}` }
          : entry,
      );
      throw new ApiError(error.status, error.code, message, details);
    }
    const details =
      typeof error.details === "object" && error.details !== null
        ? { ...error.details, ref, index }
        : { ref, index };
    throw new ApiError(error.status, error.code, message, details);
  }
}
// Rejects self-blocks and any directed cycle among ref:<ref> blockers in a batch before writing.
function assertNoBatchCycle(items: ParsedInput<"create_tickets">["tickets"]) {
  const indexByRef = new Map<string, number>();
  const depsByRef = new Map<string, string[]>();
  for (const [index, item] of items.entries()) {
    indexByRef.set(item.ref, index);
    const deps = [
      ...new Set(
        item.blockedBy
          .filter((entry) => entry.startsWith(batchRefPrefix))
          .map((entry) => entry.slice(batchRefPrefix.length)),
      ),
    ];
    if (deps.includes(item.ref))
      fail(409, "dependency_cycle", `Item "${item.ref}" cannot depend on itself`, {
        ref: item.ref,
        index,
        cycle: [item.ref, item.ref],
      });
    depsByRef.set(item.ref, deps);
  }
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (ref: string) => {
    state.set(ref, 1);
    stack.push(ref);
    for (const dep of depsByRef.get(ref) ?? []) {
      const seen = state.get(dep);
      if (seen === 1) {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep];
        fail(409, "dependency_cycle", `Dependency cycle involving ${cycle.join(" -> ")}`, {
          ref,
          index: indexByRef.get(ref),
          cycle,
        });
      }
      if (!seen) visit(dep);
    }
    stack.pop();
    state.set(ref, 2);
  };
  for (const item of items) if (!state.has(item.ref)) visit(item.ref);
}
// Resolves all non-ref blockers across the batch in one direct query with alias fallback,
// rejecting any unreadable or missing blocker while naming the offending item.
async function resolveBatchBlockers(ctx: Context, items: ParsedInput<"create_tickets">["tickets"]) {
  const external = [
    ...new Set(
      items.flatMap((item) => item.blockedBy.filter((entry) => !entry.startsWith(batchRefPrefix))),
    ),
  ];
  const resolved = new Map<string, { id: string; key: string; projectId: string }>();
  if (!external.length) return resolved;
  const { scope, resolve } = await readableTicketLookup(ctx);
  const keys = external.map((identifier) => identifier.toUpperCase());
  const rows = await ctx.db
    .select({ id: tickets.id, key: tickets.key, projectId: tickets.projectId })
    .from(tickets)
    .where(and(scope, or(inArray(sql`${tickets.id}::text`, external), inArray(tickets.key, keys))));
  const byName = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    byName.set(row.id, row);
    byName.set(row.key, row);
  }
  for (const [index, item] of items.entries()) {
    for (const blocker of item.blockedBy) {
      if (blocker.startsWith(batchRefPrefix) || resolved.has(blocker)) continue;
      const direct = byName.get(blocker) ?? byName.get(blocker.toUpperCase());
      if (direct) {
        resolved.set(blocker, direct);
        continue;
      }
      try {
        const { ticket } = await resolve(blocker);
        resolved.set(blocker, { id: ticket.id, key: ticket.key, projectId: ticket.projectId });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404)
          fail(404, "not_found", `Blocker "${blocker}" on "${item.ref}" was not found`, {
            ref: item.ref,
            index,
            blocker,
          });
        throw error;
      }
    }
  }
  return resolved;
}
// Detects cycles crossing from a batch ticket through an existing parentId and back via blockers.
async function assertNoBatchDatabaseCycle(
  ctx: Context,
  batchIds: string[],
  refById: ReadonlyMap<string, string>,
  indexById: ReadonlyMap<string, number>,
) {
  const { rows } = await ctx.db.execute(sql`WITH RECURSIVE reach(origin, id) AS (
      SELECT edge.id, edge.next
      FROM (
        SELECT source_id AS id, target_id AS next FROM ${relations} WHERE type = 'blocks'
        UNION ALL
        SELECT id, parent_id FROM ${tickets} WHERE parent_id IS NOT NULL
      ) edge
      WHERE ${inArray(sql`edge.id`, batchIds)}
      UNION
      SELECT reach.origin, edge.next
      FROM reach
      JOIN (
        SELECT source_id AS id, target_id AS next FROM ${relations} WHERE type = 'blocks'
        UNION ALL
        SELECT id, parent_id FROM ${tickets} WHERE parent_id IS NOT NULL
      ) edge ON edge.id = reach.id
    )
    SELECT origin::text AS origin FROM reach WHERE origin = id LIMIT 1`);
  if (!rows.length) return;
  const origin = z.object({ origin: z.string() }).parse(rows[0]).origin;
  const ref = refById.get(origin) ?? origin;
  const index = indexById.get(origin);
  fail(409, "dependency_cycle", `Item "${ref}" would create a dependency cycle`, { ref, index });
}
function substituteBatchField(
  value: string,
  keys: ReadonlyMap<string, string>,
  field: "description" | "acceptanceCriteria" | "holdReason",
  max: number,
) {
  const replaced = replaceBatchRefs(value, keys);
  if (replaced.length > max) {
    const message = `${field} exceeds ${max} characters after ref substitution`;
    fail(400, "validation_error", message, [{ path: field, message }]);
  }
  return replaced;
}
// Inserts one ticket with the next project number and returns its event for the caller to publish.
export async function createTicketRow(ctx: Context, input: ParsedInput<"create_ticket">) {
  const id = crypto.randomUUID();
  await validateReferences(ctx, [{ id, epicIds: [] }], input);
  const {
      projectId: _projectId,
      requestId: _requestId,
      uploads: _uploads,
      blockedBy: _blockedBy,
      startAt,
      dueAt,
      customFields,
      epicId,
      epicIds,
      ...fields
    } = input,
    dates = dateColumns({ startAt, dueAt }),
    joined = writtenEpics({ epicId, epicIds })?.ids ?? [];
  assertSchedule(dates.startAt ?? null, dates.dueAt ?? null);
  const state = requireRow(
    await resolveState(ctx, {
      status: input.status ?? (input.stateId ? undefined : "todo"),
      stateId: input.stateId,
    }),
  );
  const stored = one(
    await ctx.db
      .insert(tickets)
      .values({
        ...fields,
        ...state,
        ...dates,
        customFields: intakeOnly(ctx.actor)
          ? {}
          : applyCustomFieldValues(await projectCustomFields(ctx), null, customFields),
        ...(await allocateTicket(ctx)),
        id,
        createdBy: ctx.actor.id,
        createdByAgent: ctx.actor.agent ?? null,
        intakeCredentialId: intakeOnly(ctx.actor) ? ctx.actor.ownerId : null,
      })
      .returning(),
  );
  await joinEpics(ctx, [{ ticketId: id, epicIds: joined }]);
  const row: TicketRow = { ...stored, epicIds: joined, epicId: joined[0] ?? null };
  await subscribe(ctx, row.projectId, row.id, [ctx.actor.id, row.assigneeId]);
  const event: PendingEvent = {
    type: "ticket.created",
    ticketId: row.id,
    data: { key: row.key, version: row.version },
  };
  return { row, event };
}
// The author's own live staged uploads become the new ticket's attachments under the same IDs, so
// the content addresses its text embeds keep working. Any missing one fails the whole creation.
async function claimStagedUploads(ctx: Context, ticketId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const rows = await ctx.db
    .delete(stagedUploads)
    .where(
      and(
        inArray(stagedUploads.id, unique),
        eq(stagedUploads.projectId, project(ctx).id),
        eq(stagedUploads.actorId, ctx.actor.id),
        gt(stagedUploads.createdAt, stagedUploadCutoff()),
      ),
    )
    .returning();
  if (rows.length !== unique.length)
    fail(404, "not_found", "An inline upload expired or is not yours to attach", {
      uploads: unique.filter((id) => !rows.some((row) => row.id === id)),
    });
  return ctx.db
    .insert(attachments)
    .values(
      rows.map(({ createdAt: _createdAt, ...row }) => ({ ...row, objectId: row.id, ticketId })),
    )
    .returning();
}
const countRow = z.object({ type: z.enum(searchResultTypes), count: z.number().int() });
const hitRow = z.object({
  type: z.enum(searchResultTypes),
  id: z.string(),
  project_id: z.string(),
  ticket_id: z.string().nullable(),
  actor_id: z.string().nullable(),
  agent: z.string().nullable(),
  body: z.string().nullable(),
  event_type: z.string().nullable(),
  data: z.record(z.string(), z.unknown()).nullable(),
  at: z.coerce.date(),
  key: z.string().nullable(),
  title: z.string().nullable(),
  status: z.enum(states).nullable(),
});
// The row `view: "summary"` returns in place of the whole ticket.
export const summarize = (ticket: Pick<TicketRow, keyof typeof listColumns>) =>
  ticketSummarySchema.parse(json(ticket));
const snippetLength = 240;
// Up to 240 characters of `body` centred on the earliest literal match of a quoted phrase, the
// free text, or one of its words; nothing when only the title, key, or a fuzzy term matched.
function snippet(body: string | null, query: string) {
  const text = body?.replace(/\s+/gu, " ").trim() ?? "",
    lower = text.toLowerCase(),
    { phrases, terms } = parseQuery(query);
  let at = -1,
    size = 0;
  const closest = (found: number, length: number) => {
    if (found >= 0 && (at < 0 || found < at)) [at, size] = [found, length];
  };
  for (const phrase of phrases) {
    const found = phraseRegExp(phrase).exec(text);
    if (found) closest(found.index, found[0].length);
  }
  for (const needle of [terms, ...terms.split(" ")])
    if (needle) closest(lower.indexOf(needle.toLowerCase()), needle.length);
  if (at < 0) return "";
  if (text.length <= snippetLength) return text;
  const start = Math.max(
      0,
      Math.min(at + Math.floor((size - snippetLength) / 2), text.length - snippetLength),
    ),
    end = start + snippetLength;
  // The ellipses take the place of the outermost characters, so the result stays within the limit.
  return `${start > 0 ? "…" : ""}${text.slice(start > 0 ? start + 1 : start, end < text.length ? end - 1 : end)}${end < text.length ? "…" : ""}`;
}
// The text around the first literal match, or nothing when only the title or index matched.
function excerpt(body: string | null, query: string, radius = 80) {
  const text = body?.replace(/\s+/gu, " ").trim() ?? "",
    at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return "";
  const start = Math.max(0, at - radius),
    end = Math.min(text.length, at + query.length + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}
// Checks every ticket's version and ownership before deleting any, so a selection is all or
// nothing. Children outside the selection lose their parent; events publish before the rows go.
async function deleteTicketRows(
  ctx: Context,
  selection: { ticketId: string; expectedVersion: number }[],
) {
  const selected = new Map<string, typeof tickets.$inferSelect>();
  for (const item of selection) {
    const ticket = await getTicket(ctx, item.ticketId);
    // A key and its UUID, or two spellings of a key, name one ticket.
    if (selected.has(ticket.id))
      fail(400, "validation_error", "Each ticket can appear only once", { ticketId: ticket.id });
    assertVersion(ticket, item.expectedVersion, "ticket", "deleting");
    selected.set(ticket.id, ticket);
  }
  const ids = [...selected.keys()];
  const [claimed] = await ctx.db
    .select({ ticketId: claims.ticketId })
    .from(claims)
    .where(inArray(claims.ticketId, ids))
    .limit(1);
  if (claimed)
    fail(409, "claim_conflict", "Release ownership before deleting this ticket", {
      ticketId: claimed.ticketId,
    });
  const children = await ctx.db
    .update(tickets)
    .set({ parentId: null, version: sql`${tickets.version} + 1`, updatedAt: new Date() })
    .where(and(inArray(tickets.parentId, ids), notInArray(tickets.id, ids)))
    .returning();
  await publishMany(ctx, [
    ...children.map((child) => ({
      type: "ticket.updated",
      ticketId: child.id,
      data: { version: child.version, changedFields: ["parentId"] },
    })),
    ...[...selected.values()].map((ticket) => ({
      type: "ticket.deleted",
      ticketId: ticket.id,
      data: { key: ticket.key, version: ticket.version },
    })),
    ...(await severedRelationEvents(ctx, ids)),
  ]);
  await ctx.db.delete(tickets).where(inArray(tickets.id, ids));
}
// The destination of a move, entered with its own write check, and what keeps the ticket where it
// is. A destination the caller cannot write to reads as not found, like any unreachable project.
async function relocation(
  ctx: Context,
  ticket: typeof tickets.$inferSelect,
  destinationProjectId: string,
) {
  const entered = await context(ctx.db, ctx.actor, "write", destinationProjectId),
    target: Context = { ...ctx, project: entered.project, role: entered.role },
    destination = project(target);
  if (destination.id === ticket.projectId)
    fail(400, "validation_error", "Choose a different project");
  if (destination.workspaceId !== project(ctx).workspaceId)
    fail(400, "validation_error", "Tickets move only between projects of one workspace");
  if (destination.archivedAt)
    fail(409, "project_archived", "Restore the destination project before moving tickets into it");
  // A move never severs a claim, the hierarchy, or a relationship, wherever it reaches.
  const blockers: { code: string; message: string; ticketId?: string }[] = [];
  const [claim] = await ctx.db.select().from(claims).where(eq(claims.ticketId, ticket.id));
  if (claim)
    blockers.push({
      code: "claimed",
      message: `Claimed by ${claim.workerId}; release or recover the claim first`,
    });
  // A ticket a worker once claimed keeps fencing worker writes after its claim is released.
  else if (ctx.actor.machine && ticket.claimRequired)
    blockers.push({
      code: "claim_conflict",
      message:
        "A worker needs a claim to move this ticket once it has been claimed; a person can move it, or return it to To do so a worker can claim it again",
    });
  const [parent] = ticket.parentId
    ? await ctx.db
        .select({ id: tickets.id, key: tickets.key })
        .from(tickets)
        .where(eq(tickets.id, ticket.parentId))
    : [];
  if (parent)
    blockers.push({
      code: "parent",
      message: `Remove it from its parent ${parent.key} first`,
      ticketId: parent.id,
    });
  const [child] = await ctx.db
    .select({ id: tickets.id, key: tickets.key })
    .from(tickets)
    .where(eq(tickets.parentId, ticket.id))
    .orderBy(asc(tickets.number))
    .limit(1);
  if (child)
    blockers.push({
      code: "children",
      message: `Move or detach its sub-tickets, such as ${child.key}, first`,
      ticketId: child.id,
    });
  const [related] = await ctx.db
    .select({ id: tickets.id, key: tickets.key })
    .from(relations)
    .innerJoin(
      tickets,
      sql`${tickets.id} = CASE WHEN ${relations.sourceId} = ${ticket.id} THEN ${relations.targetId} ELSE ${relations.sourceId} END`,
    )
    .where(or(eq(relations.sourceId, ticket.id), eq(relations.targetId, ticket.id)))
    .orderBy(asc(tickets.number))
    .limit(1);
  if (related)
    blockers.push({
      code: "relations",
      message: `Remove its relationships, such as with ${related.key}, first`,
      ticketId: related.id,
    });
  if (ticket.assigneeId && !(await projectMember(target, ticket.assigneeId)))
    blockers.push({
      code: "assignee",
      message: "The assignee cannot access the destination; reassign the ticket first",
    });
  // Custom fields belong to one project: values never carry over, and the destination's defaults
  // must satisfy its required fields.
  const filled = (await projectCustomFields(ctx)).filter((field) =>
    Object.hasOwn(ticket.customFields, field.id),
  );
  if (filled.length)
    blockers.push({
      code: "custom_fields",
      message: `Clear its custom field values first: ${filled.map((field) => field.name).join(", ")}`,
    });
  const fields = await projectCustomFields(target),
    unmet = fields.filter((field) => field.required && field.defaultValue === null);
  if (unmet.length)
    blockers.push({
      code: "required_fields",
      message: `The destination requires fields without a default: ${unmet.map((field) => field.name).join(", ")}`,
    });
  return { target, blockers, fields };
}
// One permission scope for direct lookups and historical keys, including relocated tickets.
async function readableTicketLookup(ctx: Context) {
  const allowed = await accessibleProjectRows(ctx.db, ctx.actor);
  const scope = inArray(
    tickets.projectId,
    allowed.map((row) => row.id),
  );
  const resolve = async (identifier: string) => {
    const [ticket] = await ctx.db
      .select(ticketColumns)
      .from(tickets)
      .where(and(scope, ticketMatch(identifier)))
      .limit(1);
    const owner = allowed.find((row) => row.id === ticket?.projectId);
    if (!ticket || !owner) fail(404, "not_found", "Ticket was not found");
    return { ticket, project: owner };
  };
  return { scope, resolve };
}
// Fetch just the endpoints for a batch of current IDs and keys. Fall back to the full
// resolver for aliases, and use it directly for single-ticket lookups.
async function relationSides(ctx: Context, identifiers: string[]) {
  const { scope, resolve } = await readableTicketLookup(ctx);
  if (identifiers.length === 1) return [(await resolve(one(identifiers))).ticket];
  const keys = identifiers.map((id) => id.toUpperCase());
  const matches = or(inArray(sql`${tickets.id}::text`, identifiers), inArray(tickets.key, keys));
  const rows = await ctx.db
    .select({ id: tickets.id, key: tickets.key, projectId: tickets.projectId })
    .from(tickets)
    .where(and(scope, matches));
  const byName = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    byName.set(row.id, row);
    byName.set(row.key, row);
  }
  const resolved = [];
  for (const id of identifiers)
    resolved.push(byName.get(id) ?? byName.get(id.toUpperCase()) ?? (await resolve(id)).ticket);
  return resolved;
}
async function workspaceSearch(
  ctx: Context,
  input: ParsedInput<"search_workspace">,
  countResults = true,
) {
  const counts = { project: 0, ticket: 0, comment: 0, activity: 0 };
  const allowed = await accessibleProjectRows(ctx.db, ctx.actor, input.workspaceId, "exclude");
  if (!allowed.length)
    return { items: [], total: 0, counts, engine: "postgres" as const, indexing: false };
  const ids = allowed.map((row) => row.id);
  await assertCustomFieldFilters(ctx, ids, input);
  const key = input.q.toUpperCase(),
    like = likePattern(input.q),
    match = await ctx.search.where(ctx.db, ids, input.q),
    filtered = ticketPredicates(input).length > 0,
    // Results that belong to a ticket also honor its filters; archived tickets stay out.
    ticketScope = and(
      inArray(tickets.projectId, ids),
      eq(tickets.archived, false),
      predicateWhere(input, ctx.now()),
    );
  const hits = sql.join(
    [
      filtered
        ? undefined
        : sql`SELECT 'project' AS type, projects.id::text AS id, projects.id AS project_id,
              NULL::uuid AS ticket_id, NULL::text AS actor_id, NULL::text AS agent, projects.description AS body,
              NULL::text AS event_type, NULL::jsonb AS data, projects.updated_at AS at,
              CASE WHEN projects.key = ${key} THEN 0 ELSE 1 END AS rank, 0 AS family,
              NULL::int AS score
            FROM projects WHERE ${inArray(projects.id, ids)}
              AND (projects.name ILIKE ${like} OR projects.key ILIKE ${like} OR projects.description ILIKE ${like})`,
      sql`SELECT 'ticket' AS type, tickets.id::text AS id, tickets.project_id,
              tickets.id AS ticket_id, NULL::text AS actor_id, NULL::text AS agent,
              concat_ws(' ', tickets.description, tickets.acceptance_criteria) AS body,
              NULL::text AS event_type, NULL::jsonb AS data, tickets.updated_at AS at,
              CASE WHEN ${ticketMatch(input.q)} THEN 0 ELSE 1 END AS rank, 1 AS family,
              ${match.rank}::int AS score
            FROM tickets WHERE ${and(ticketScope, or(ticketMatch(input.q), match.where))}`,
      sql`SELECT 'comment' AS type, comments.id::text AS id, comments.project_id,
              comments.ticket_id, comments.actor_id, comments.agent, comments.body, NULL::text AS event_type,
              NULL::jsonb AS data, comments.created_at AS at, 1 AS rank, 2 AS family,
              NULL::int AS score
            FROM comments JOIN tickets ON tickets.id = comments.ticket_id
            WHERE ${and(ticketScope, sql`comments.body ILIKE ${like}`)}`,
      // Activity matches its label, its ticket key, or an active actor's name.
      sql`SELECT 'activity' AS type, events.id::text AS id, events.project_id,
              events.ticket_id, events.actor_id, NULL::text AS agent, NULL::text AS body, events.type AS event_type,
              events.data, events.created_at AS at, 1 AS rank, 3 AS family, NULL::int AS score
            FROM events
            LEFT JOIN tickets ON tickets.id = events.ticket_id AND tickets.project_id = events.project_id
            LEFT JOIN "user" ON "user".id = events.actor_id
            LEFT JOIN (VALUES ${sql.join(
              Object.entries(eventLabels).map(([type, label]) => sql`(${type}, ${label})`),
              sql`, `,
            )}) AS labels(type, label) ON labels.type = events.type
            WHERE ${and(
              inArray(events.projectId, ids),
              filtered ? ticketScope : undefined,
              sql`(coalesce(labels.label, replace(replace(events.type, '.', ' '), '_', ' ')) ILIKE ${like}
                OR events.data->>'key' = ${key}
                OR ("user".name ILIKE ${like} AND NOT coalesce("user".banned, false)))`,
            )}`,
    ].filter((part) => part !== undefined),
    sql` UNION ALL `,
  );
  if (countResults)
    for (const row of (
      await ctx.db.execute(
        sql`SELECT hits.type, count(*)::int AS count FROM (${hits}) AS hits GROUP BY hits.type`,
      )
    ).rows) {
      const parsed = countRow.parse(row);
      counts[parsed.type] = parsed.count;
    }
  const rows = (
    await ctx.db.execute(sql`SELECT hits.*, tickets.key, tickets.title, tickets.status
        FROM (${hits}) AS hits
        LEFT JOIN tickets ON tickets.id = hits.ticket_id AND tickets.project_id = hits.project_id
        WHERE ${input.type ? sql`hits.type = ${input.type}` : sql`true`}
        ORDER BY hits.rank, hits.family, hits.score NULLS LAST, hits.at DESC, hits.id DESC
        LIMIT ${input.limit} OFFSET ${input.offset}`)
  ).rows.map((row) => hitRow.parse(row));
  const projectsById = new Map(allowed.map((row) => [row.id, row]));
  const ticketIds = rows.flatMap((row) => (row.ticket_id ? [row.ticket_id] : [])),
    summaries =
      input.view === "summary" && ticketIds.length
        ? new Map(
            (
              await ctx.db.select(ticketColumns).from(tickets).where(inArray(tickets.id, ticketIds))
            ).map((row) => [row.id, summarize(row)]),
          )
        : undefined;
  return {
    items: rows.flatMap((row) => {
      const owner = projectsById.get(row.project_id);
      if (!owner) return [];
      const ticket =
        row.ticket_id && row.key && row.title && row.status
          ? (summaries?.get(row.ticket_id) ?? {
              id: row.ticket_id,
              key: row.key,
              title: row.title,
              status: row.status,
            })
          : null;
      const at = row.at.toISOString();
      return [
        {
          type: row.type,
          id: row.id,
          project: { id: owner.id, key: owner.key, name: owner.name },
          ticket,
          title:
            row.type === "project"
              ? owner.name
              : row.type === "activity"
                ? formatEvent(
                    {
                      id: row.id,
                      projectId: owner.id,
                      ticketId: row.ticket_id,
                      actorId: row.actor_id,
                      type: row.event_type ?? "",
                      data: row.data ?? {},
                      createdAt: at,
                    },
                    true,
                  )
                : (ticket?.title ?? ""),
          excerpt: excerpt(row.body, input.q),
          ...(input.view === "summary" && { snippet: snippet(row.body, input.q) }),
          actorId: row.actor_id,
          agent: row.agent ?? (row.data && eventAgent({ data: row.data })),
          at,
        },
      ];
    }),
    total: input.type
      ? counts[input.type]
      : counts.project + counts.ticket + counts.comment + counts.activity,
    counts,
    engine: match.engine,
    indexing: match.indexing,
  };
}

export const ticketHandlers: Pick<
  Handlers,
  | "list_tickets"
  | "list_my_work"
  | "list_ticket_labels"
  | "get_intake_receipt"
  | "get_ticket"
  | "create_ticket"
  | "create_tickets"
  | "duplicate_ticket"
  | "update_ticket"
  | "update_ticket_labels"
  | "move_ticket"
  | "check_ticket_relocation"
  | "relocate_ticket"
  | "resolve_ticket"
  | "bulk_update_tickets"
  | "delete_ticket"
  | "bulk_delete_tickets"
  | "search_tickets"
  | "search_workspace"
  | "suggest_workspace"
  | "list_eligible_tickets"
  | "claim_ticket"
  | "renew_claim"
  | "release_claim"
  | "recover_claim"
> = {
  async list_ticket_labels(ctx, input) {
    const labels = labelUsage(ctx, input.archived).as("usage");
    return ctx.db
      .select()
      .from(labels)
      .orderBy(...labelOrder(labels.name));
  },
  async list_tickets(ctx, input) {
    const parent = input.parentId ? await getTicket(ctx, input.parentId) : undefined;
    const related = input.relatedTo ? await getTicket(ctx, input.relatedTo) : undefined;
    const search = await listQuery(ctx, [project(ctx).id], input);
    await assertCustomFieldFilters(ctx, [project(ctx).id], input);
    const at = ctx.collection?.asOf ? new Date(ctx.collection.asOf) : ctx.now();
    const where = and(
      eq(tickets.projectId, project(ctx).id),
      input.ticketId ? eq(tickets.id, input.ticketId) : undefined,
      parent ? eq(tickets.parentId, parent.id) : undefined,
      input.epicId ? inEpic(ctx, input.epicId) : undefined,
      related
        ? or(
            inArray(
              tickets.id,
              ctx.db
                .select({ id: relations.targetId })
                .from(relations)
                .where(eq(relations.sourceId, related.id)),
            ),
            inArray(
              tickets.id,
              ctx.db
                .select({ id: relations.sourceId })
                .from(relations)
                .where(eq(relations.targetId, related.id)),
            ),
          )
        : undefined,
      predicateWhere(input, at),
      input.archived === "include" ? undefined : eq(tickets.archived, input.archived === "only"),
      dueWhere(input.due, ctx.collection?.asOf),
      input.stateId ? eq(tickets.stateId, input.stateId) : undefined,
      input.scheduledFrom ? sql`${scheduleEnd} >= ${input.scheduledFrom}::timestamptz` : undefined,
      input.scheduledTo ? sql`${scheduleStart} < ${input.scheduledTo}::timestamptz` : undefined,
      search.where,
    );
    return collectionPage(ctx, where, search.order, input, undefined, {
      includeReadiness: true,
      asOf: at,
    });
  },
  async list_my_work(ctx, input) {
    const allowed = await accessibleProjectRows(ctx.db, ctx.actor, input.workspaceId, "exclude");
    const targetProjectId = input.projectId?.toLowerCase();
    const visible = targetProjectId
      ? allowed.filter((row) => row.id.toLowerCase() === targetProjectId)
      : allowed;
    if (!visible.length) {
      if (ctx.collection?.after) return staleContinuation();
      return { items: [], total: 0, activity: [], ...(ctx.collection && { continuations: [] }) };
    }
    const ids = visible.map((row) => row.id),
      search = await listQuery(ctx, ids, input);
    const where = and(
      inArray(tickets.projectId, ids),
      eq(tickets.assigneeId, ctx.actor.id),
      eq(tickets.archived, false),
      openTicket,
      search.where,
    );
    const activity = input.activity
      ? await ctx.db
          .select()
          .from(events)
          .where(inArray(events.projectId, ids))
          .orderBy(desc(events.id))
          .limit(input.activity)
      : [];
    return {
      ...(await collectionPage(ctx, where, [...search.order, { value: tickets.id }], input)),
      activity,
    };
  },
  async get_intake_receipt(ctx, input) {
    if (!intakeOnly(ctx.actor)) fail(403, "insufficient_scope", "An intake credential is required");
    // getTicket enforces the original credential and active intake hold.
    const ticket = await getTicket(ctx, input.ticketId);
    // A relocation leaves aliases even if the report later returns to this project.
    const [moved] = await ctx.db
      .select({ key: ticketAliases.key })
      .from(ticketAliases)
      .where(eq(ticketAliases.ticketId, ticket.id))
      .limit(1);
    const { id, key, projectId, description } = requireRow(
      ticket.archived || moved ? undefined : ticket,
    );
    return {
      id,
      key,
      projectId,
      descriptionSha256: createHash("sha256").update(description).digest("hex"),
    };
  },
  async get_ticket(ctx, input) {
    const ticket = await getTicket(ctx, input.ticketId);
    const claim =
      (await ctx.db.select().from(claims).where(eq(claims.ticketId, ticket.id)))[0] ?? null;
    const unread = await unreadCommentCounts(ctx.db, ctx.actor.id, [ticket.id]);
    return {
      ticket,
      canReleaseClaim: claim ? ownsLiveClaim(ctx, claim) : false,
      subscribed:
        (
          await ctx.db
            .select({ id: subscriptions.ticketId })
            .from(subscriptions)
            .where(
              and(eq(subscriptions.ticketId, ticket.id), eq(subscriptions.userId, ctx.actor.id)),
            )
        ).length > 0,
      readiness: await readiness(ctx, ticket),
      claim,
      unreadCommentCount: unread.get(ticket.id) ?? 0,
    };
  },
  async create_ticket(ctx, input) {
    if (intakeOnly(ctx.actor)) {
      input = {
        ...input,
        automationReady: false,
        holdReason: intakeHoldReason,
        status: "todo",
        stateId: undefined,
        assigneeId: null,
        parentId: null,
        epicId: undefined,
        epicIds: [],
        archived: false,
        dueAt: null,
        startAt: null,
        customFields: {},
        uploads: [],
        blockedBy: [],
        labels: operations.create_ticket.input.shape.labels.parse([
          ...new Set([...input.labels, "intake"]),
        ]),
      };
    }
    const { row, event } = await createTicketRow(ctx, input);
    // The ticket and its blockers commit together, so no reader sees it eligible without them.
    const blockers = await addRelations(ctx, row, { blockedBy: input.blockedBy });
    const claimed = await claimStagedUploads(ctx, row.id, input.uploads);
    await publishMany(ctx, [
      event,
      ...blockers.flatMap((blocker) => blocker.events),
      ...claimed.map((item) => ({
        type: "attachment.created",
        ticketId: row.id,
        data: { attachmentId: item.id, size: item.size },
      })),
    ]);
    return row;
  },
  async create_tickets(ctx, input) {
    assertNoBatchCycle(input.tickets);
    const externalBlockers = await resolveBatchBlockers(ctx, input.tickets);
    await registerLabels(ctx, [...new Set(input.tickets.flatMap((item) => item.labels))]);
    const projectFields = await projectCustomFields(ctx);
    const validatedEpics = new Set<string>();
    const validatedAssignees = new Set<string>();
    const validatedParents = new Set<string>();
    const resolvedStates = new Map<string, { status: (typeof states)[number]; stateId: string }>();
    const preparedMeta: {
      state: { status: (typeof states)[number]; stateId: string };
      dates: ReturnType<typeof dateColumns>;
      customFields: Record<string, CustomFieldValue>;
    }[] = [];
    for (const [index, item] of input.tickets.entries()) {
      preparedMeta.push(
        await forBatchItem(item.ref, index, async () => {
          const written = writtenEpics(item);
          if (written) {
            await assertJoinableEpics(
              ctx,
              written.ids.filter((id) => !validatedEpics.has(id)),
              written.path,
            );
            for (const id of written.ids) validatedEpics.add(id);
          }
          if (item.assigneeId && !validatedAssignees.has(item.assigneeId)) {
            if (!(await projectMember(ctx, item.assigneeId)))
              fail(400, "invalid_assignee", "Assign a project member");
            validatedAssignees.add(item.assigneeId);
          }
          if (item.parentId && !validatedParents.has(item.parentId)) {
            await getTicket(ctx, item.parentId);
            validatedParents.add(item.parentId);
          }
          const dates = dateColumns({ startAt: item.startAt, dueAt: item.dueAt });
          assertSchedule(dates.startAt ?? null, dates.dueAt ?? null);
          const stateKey = `${item.stateId ?? ""}:${item.status ?? ""}`;
          let state = resolvedStates.get(stateKey);
          if (!state) {
            state = requireRow(
              await resolveState(ctx, {
                status: item.status ?? (item.stateId ? undefined : "todo"),
                stateId: item.stateId,
              }),
            );
            resolvedStates.set(stateKey, state);
          }
          const customFields = applyCustomFieldValues(projectFields, null, item.customFields);
          return { state, dates, customFields };
        }),
      );
    }

    const slots = await allocateTickets(ctx, input.tickets.length);
    const ids = input.tickets.map(() => crypto.randomUUID());
    const keyByRef = new Map<string, string>();
    const refById = new Map<string, string>();
    const indexById = new Map<string, number>();
    for (const [index, item] of input.tickets.entries()) {
      const slot = requireRow(slots[index]);
      const id = requireRow(ids[index]);
      keyByRef.set(item.ref, slot.key);
      refById.set(id, item.ref);
      indexById.set(id, index);
    }

    const insertValues = await Promise.all(
      input.tickets.map((item, index) =>
        forBatchItem(item.ref, index, async () => {
          const {
            ref: _ref,
            uploads: _uploads,
            blockedBy: _blockedBy,
            startAt: _startAt,
            dueAt: _dueAt,
            customFields: _customFields,
            epicId: _epicId,
            epicIds: _epicIds,
            ...fields
          } = item;
          const meta = requireRow(preparedMeta[index]);
          const slot = requireRow(slots[index]);
          const id = requireRow(ids[index]);
          const description = substituteBatchField(
            fields.description,
            keyByRef,
            "description",
            100_000,
          );
          const acceptanceCriteria = substituteBatchField(
            fields.acceptanceCriteria,
            keyByRef,
            "acceptanceCriteria",
            50_000,
          );
          const holdReason =
            fields.holdReason === null
              ? null
              : substituteBatchField(fields.holdReason, keyByRef, "holdReason", 2000);
          return {
            ...fields,
            description,
            acceptanceCriteria,
            holdReason,
            ...meta.state,
            ...meta.dates,
            customFields: meta.customFields,
            ...slot,
            id,
            createdBy: ctx.actor.id,
            createdByAgent: ctx.actor.agent ?? null,
            intakeCredentialId: null,
          };
        }),
      ),
    );

    const inserted = await ctx.db.insert(tickets).values(insertValues).returning();
    await joinEpics(
      ctx,
      input.tickets.map((item, index) => ({
        ticketId: requireRow(ids[index]),
        epicIds: writtenEpics(item)?.ids ?? [],
      })),
    );
    const rowById = new Map(inserted.map((row) => [row.id, row]));
    const rows = ids.map((id) => requireRow(rowById.get(id)));
    const rowByRef = new Map(
      input.tickets.map((item, index) => [item.ref, requireRow(rows[index])] as const),
    );

    await subscribeMany(
      ctx,
      rows.flatMap((row) =>
        [ctx.actor.id, row.assigneeId]
          .filter((userId): userId is string => !!userId)
          .map((userId) => ({ projectId: row.projectId, ticketId: row.id, userId })),
      ),
    );

    const edges: {
      projectId: string;
      sourceId: string;
      targetId: string;
      type: "blocks";
      sides: readonly { id: string; projectId: string }[];
    }[] = [];
    for (const [index, item] of input.tickets.entries()) {
      if (!item.blockedBy.length) continue;
      const target = requireRow(rows[index]);
      const seenSources = new Set<string>();
      for (const blocker of item.blockedBy) {
        const source = blocker.startsWith(batchRefPrefix)
          ? requireRow(rowByRef.get(blocker.slice(batchRefPrefix.length)))
          : requireRow(externalBlockers.get(blocker));
        if (seenSources.has(source.id)) continue;
        seenSources.add(source.id);
        edges.push({
          projectId: project(ctx).id,
          sourceId: source.id,
          targetId: target.id,
          type: "blocks",
          sides: [source, target],
        });
      }
    }

    const relationPendingEvents: PendingEvent[] = [];
    if (edges.length) {
      const createdRelations = await insertAll(
        edges.map(({ projectId, sourceId, targetId, type }) => ({
          projectId,
          sourceId,
          targetId,
          type,
        })),
        (batch) => ctx.db.insert(relations).values(batch).returning(),
      );
      if (validatedParents.size > 0) await assertNoBatchDatabaseCycle(ctx, ids, refById, indexById);
      const byPair = new Map(
        createdRelations.map((relation) => [`${relation.sourceId}:${relation.targetId}`, relation]),
      );
      for (const edge of edges) {
        const relation = requireRow(byPair.get(`${edge.sourceId}:${edge.targetId}`));
        relationPendingEvents.push(...relationEvents("relation.added", relation, edge.sides));
      }
    }

    const attachmentPendingEvents: PendingEvent[] = [];
    for (const [index, item] of input.tickets.entries()) {
      if (!item.uploads.length) continue;
      const row = requireRow(rows[index]);
      const claimed = await forBatchItem(item.ref, index, () =>
        claimStagedUploads(ctx, row.id, item.uploads),
      );
      attachmentPendingEvents.push(
        ...claimed.map((attachment) => ({
          type: "attachment.created",
          ticketId: row.id,
          data: { attachmentId: attachment.id, size: attachment.size },
        })),
      );
    }

    await publishMany(ctx, [
      ...rows.map((row) => ({
        type: "ticket.created",
        ticketId: row.id,
        data: { key: row.key, version: row.version },
      })),
      ...relationPendingEvents,
      ...attachmentPendingEvents,
    ]);

    return input.tickets.map((item, index) => {
      const row = requireRow(rows[index]);
      return { ref: item.ref, id: row.id, key: row.key, version: row.version };
    });
  },
  async duplicate_ticket(ctx, input) {
    const source = await getTicket(ctx, input.ticketId),
      open = new Set(
        (await readableEpics(ctx, source.epicIds))
          .filter((epic) => !epic.archived)
          .map((epic) => epic.id),
      );
    // Parsing narrows the stored text columns to the contract's enums.
    const copy = operations.create_ticket.input.parse({
      projectId: source.projectId,
      title: source.title.slice(0, 500 - copySuffix.length) + copySuffix,
      description: source.description,
      acceptanceCriteria: source.acceptanceCriteria,
      // The copy is new, unclaimed work: status and agent readiness start over.
      status: "todo",
      priority: source.priority,
      kind: source.kind,
      difficulty: source.difficulty,
      startAt: source.startAt?.toISOString() ?? null,
      dueAt: source.dueAt?.toISOString() ?? null,
      labels: source.labels,
      scopes: source.scopes,
      // A former member stays on old tickets but cannot be assigned new ones.
      assigneeId:
        source.assigneeId && (await projectMember(ctx, source.assigneeId))
          ? source.assigneeId
          : null,
      parentId: source.parentId,
      // A copy is a new member: an Epic the caller cannot add to no longer takes it.
      epicIds: source.epicIds.filter((id) => open.has(id)),
      customFields: source.customFields,
      automationReady: false,
      holdReason: null,
      archived: false,
    });
    const { row, event } = await createTicketRow(ctx, copy);
    const relation = one(
      await ctx.db
        .insert(relations)
        .values({ projectId: row.projectId, sourceId: row.id, targetId: source.id, type: "clones" })
        .returning(),
    );
    await publishMany(ctx, [
      { ...event, data: { ...event.data, duplicateOf: source.id } },
      ...relationEvents("relation.added", relation, [row, source]),
    ]);
    return row;
  },
  update_ticket: updateTicket,
  async update_ticket_labels(ctx, input) {
    const { row, event } = await updateTicketLabels(ctx, input);
    await publish(ctx, event.type, event.ticketId, event.data);
    return row;
  },
  async move_ticket(ctx, input) {
    const current = await getTicket(ctx, input.ticketId);
    assertVersion(current, input.expectedVersion, "ticket", "moving");
    await assertWorkerClaim(ctx, current, input.claimId);
    const neighbor = input.before ?? input.after,
      anchor = neighbor ? await getTicket(ctx, neighbor) : undefined;
    if (anchor?.id === current.id)
      fail(400, "validation_error", "A ticket cannot be placed next to itself");
    const state = (await resolveState(ctx, input, current)) ?? current,
      changedFields = [
        ...(state.stateId === current.stateId ? [] : ["status", "stateId"]),
        ...(anchor ? ["position"] : []),
      ];
    if (!changedFields.length) return current;
    const row = one(
      await ctx.db
        .update(tickets)
        .set({
          status: state.status,
          stateId: state.stateId,
          ...(anchor && {
            position: await positionNear(
              ctx,
              ticketPositions,
              current.id,
              anchor.id,
              input.before ? "before" : "after",
            ),
          }),
          version: current.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(tickets.id, current.id))
        .returning(ticketColumns),
    );
    await publish(ctx, "ticket.updated", row.id, { version: row.version, changedFields });
    return row;
  },
  async check_ticket_relocation(ctx, input) {
    const ticket = await getTicket(ctx, input.ticketId);
    const { target, blockers } = await relocation(ctx, ticket, input.destinationProjectId),
      destination = project(target);
    return {
      destination: { id: destination.id, key: destination.key, name: destination.name },
      states: await projectStates(target),
      stateId: requireRow(
        await resolveState(target, { status: z.enum(states).parse(ticket.status) }),
      ).stateId,
      blockers,
    };
  },
  async relocate_ticket(ctx, input) {
    const current = await getTicket(ctx, input.ticketId);
    assertVersion(current, input.expectedVersion, "ticket", "moving");
    const { target, blockers, fields } = await relocation(ctx, current, input.destinationProjectId);
    if (blockers.length)
      fail(409, "relocation_blocked", blockers.map((item) => item.message).join(". "), {
        blockers,
      });
    const state = requireRow(
      await resolveState(target, {
        status: input.status ?? (input.stateId ? undefined : z.enum(states).parse(current.status)),
        stateId: input.stateId,
      }),
    );
    await registerLabels(target, current.labels);
    // The source hears only that a ticket left, never where it went.
    await publishMany(ctx, [
      {
        type: "ticket.moved_away",
        ticketId: null,
        data: { ticketId: current.id, key: current.key, title: current.title },
      },
    ]);
    // Every key it had here, under each prefix the project has used, keeps naming it.
    const prefixes = await ctx.db
      .select({ prefix: projectPrefixes.prefix })
      .from(projectPrefixes)
      .where(eq(projectPrefixes.projectId, current.projectId));
    await ctx.db
      .insert(ticketAliases)
      .values(
        [
          ...new Set([current.key, ...prefixes.map((row) => `${row.prefix}-${current.number}`)]),
        ].map((key) => ({ key, ticketId: current.id })),
      );
    const row = one(
      await ctx.db
        .update(tickets)
        .set({
          ...(await allocateTicket(target)),
          ...state,
          customFields: applyCustomFieldValues(fields, null, {}),
          version: current.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(tickets.id, current.id))
        .returning(ticketColumns),
    );
    // Everything that belongs to the ticket follows it; its earlier activity stays as recorded.
    for (const table of [
      comments,
      attachments,
      evidence,
      resources,
      subscriptions,
      discussionReads,
      timeEntries,
    ])
      await ctx.db
        .update(table)
        .set({ projectId: row.projectId })
        .where(eq(table.ticketId, row.id));
    await publish(target, "ticket.moved", row.id, { from: current.key, version: row.version });
    return row;
  },
  async resolve_ticket(ctx, input) {
    const { resolve } = await readableTicketLookup(ctx);
    const { ticket, project: owner } = await resolve(input.ticketId);
    return { ticket, project: { id: owner.id, key: owner.key, name: owner.name } };
  },
  async bulk_update_tickets(ctx, input) {
    const { rows, pending } = await updateTicketRows(ctx, input.tickets, input.changes);
    await publishMany(ctx, pending);
    return rows;
  },
  async delete_ticket(ctx, input) {
    await deleteTicketRows(ctx, [input]);
    return { ok: true };
  },
  async bulk_delete_tickets(ctx, input) {
    await deleteTicketRows(ctx, input.tickets);
    return { ok: true };
  },
  async list_eligible_tickets(ctx, input) {
    const where = and(
      eq(tickets.projectId, project(ctx).id),
      openTicket,
      eq(tickets.archived, false),
    );
    const page = await pageOf(ctx, where, [asc(tickets.number)], input, ticketColumns);
    const eligibility = await readinessMany(ctx, page.items);
    return {
      items: page.items.map((ticket) => ({
        ticket: input.view === "summary" ? summarize(ticket) : ticket,
        readiness: requireRow(eligibility.get(ticket.id)),
      })),
      total: page.total,
    };
  },
  async search_tickets(ctx, input) {
    const allowed = await accessibleProjectRows(ctx.db, ctx.actor, input.workspaceId, "exclude");
    if (!allowed.length) return { items: [] };
    const ids = allowed.map((row) => row.id),
      match = await ctx.search.where(ctx.db, ids, input.q);
    const rows = await ctx.db
      .select(ticketColumns)
      .from(tickets)
      .where(
        and(
          inArray(tickets.projectId, ids),
          eq(tickets.archived, false),
          or(ticketMatch(input.q), match.where),
        ),
      )
      .orderBy(...ordering(relevanceOrder(input.q, match.rank)))
      .limit(input.limit);
    return {
      items: rows.flatMap((ticket) => {
        const owner = allowed.find((row) => row.id === ticket.projectId);
        if (!owner) return [];
        const summary = input.view === "summary",
          body = `${ticket.description} ${ticket.acceptanceCriteria}`;
        return [
          {
            ticket: summary ? summarize(ticket) : ticket,
            project: { id: owner.id, key: owner.key, name: owner.name },
            ...(summary && { snippet: snippet(body, input.q) }),
          },
        ];
      }),
    };
  },
  search_workspace: workspaceSearch,
  async suggest_workspace(ctx, input) {
    const limit = suggestionLimit;
    const { items, engine, indexing } = await workspaceSearch(
      ctx,
      { ...input, limit: limit + 1, offset: 0, view: "full" },
      false,
    );
    return { items: items.slice(0, limit), hasMore: items.length > limit, engine, indexing };
  },
  async claim_ticket(ctx, input) {
    const ticket = await getTicket(ctx, input.ticketId);
    if (input.expectedVersion !== undefined)
      assertVersion(ticket, input.expectedVersion, "ticket", "claiming");
    const eligible = await readiness(ctx, ticket);
    if (!eligible.ready) fail(409, "not_ready", "The ticket is not ready to claim", eligible);
    const claim = one(
      await ctx.db
        .insert(claims)
        .values({
          projectId: project(ctx).id,
          ticketId: ticket.id,
          actorId: ctx.actor.id,
          ownerId: ctx.actor.ownerId,
          workerId: input.workerId,
          expiresAt: claimExpiry(ctx, input.leaseSeconds),
        })
        .returning(),
    );
    const row = one(
      await ctx.db
        .update(tickets)
        .set({
          ...(await resolveState(ctx, { status: "in_progress" }, ticket)),
          claimRequired: true,
          version: ticket.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(tickets.id, ticket.id))
        .returning(ticketColumns),
    );
    await publish(ctx, "ticket.claimed", ticket.id, {
      claimId: claim.id,
      workerId: claim.workerId,
      version: row.version,
    });
    return { ...claim, ticket: row };
  },
  async renew_claim(ctx, input) {
    const ticket = await getTicket(ctx, input.ticketId);
    const current = one(
      await ctx.db
        .select()
        .from(claims)
        .where(and(eq(claims.id, input.claimId), eq(claims.ticketId, ticket.id))),
    );
    if (!ownsLiveClaim(ctx, current))
      fail(409, "claim_conflict", "Only the current worker can renew an unexpired claim");
    const claim = one(
      await ctx.db
        .update(claims)
        .set({ expiresAt: claimExpiry(ctx, input.leaseSeconds) })
        .where(eq(claims.id, current.id))
        .returning(),
    );
    await publish(ctx, "claim.renewed", ticket.id, {
      claimId: claim.id,
      expiresAt: claim.expiresAt.toISOString(),
    });
    return claim;
  },
  async release_claim(ctx, input) {
    const ticket = await getTicket(ctx, input.ticketId);
    const current = one(
      await ctx.db
        .select()
        .from(claims)
        .where(and(eq(claims.id, input.claimId), eq(claims.ticketId, ticket.id))),
    );
    if (!ownsLiveClaim(ctx, current))
      fail(
        409,
        "claim_conflict",
        "Only the owning worker can release an unexpired claim. Expired claims require explicit recovery.",
      );
    await ctx.db.delete(claims).where(eq(claims.id, current.id));
    await publish(ctx, "claim.released", ticket.id, { claimId: current.id });
    return { ok: true };
  },
  async recover_claim(ctx, input) {
    const ticket = await getTicket(ctx, input.ticketId);
    const current =
      input.claimId === undefined
        ? undefined
        : one(
            await ctx.db
              .select()
              .from(claims)
              .where(and(eq(claims.id, input.claimId), eq(claims.ticketId, ticket.id))),
          );
    if (!current) {
      // Without a claim ID, recovery lifts only a fence whose claim row is already gone, as left
      // by a release outside To do. Any claim row, live or expired, goes through the normal path.
      const held = (
        await ctx.db
          .select({ id: claims.id })
          .from(claims)
          .where(eq(claims.ticketId, ticket.id))
          .limit(1)
      )[0];
      if (held)
        fail(409, "claim_conflict", "This ticket has a claim; recover it by its claim ID", {
          claimId: held.id,
        });
      if (!ticket.claimRequired)
        fail(409, "claim_not_required", "This ticket does not require ownership to recover");
    } else {
      if (input.cancelActive && !can(ctx, "project.manage"))
        fail(
          403,
          "forbidden",
          "Cancelling an active claim requires project management access and admin scope",
        );
      if (current.expiresAt > ctx.now() && !input.cancelActive)
        fail(409, "claim_not_expired", "The current claim has not expired");
    }
    if (input.expectedVersion !== undefined && (input.reschedule || !current))
      assertVersion(ticket, input.expectedVersion, "ticket", "recovering ownership");
    if (input.reschedule) {
      const row = one(
        await ctx.db
          .update(tickets)
          .set({
            ...(await resolveState(ctx, { status: "todo" }, ticket)),
            version: ticket.version + 1,
            updatedAt: new Date(),
          })
          .where(eq(tickets.id, ticket.id))
          .returning(),
      );
      await publish(ctx, "ticket.updated", ticket.id, {
        version: row.version,
        changedFields: ["status", "stateId"],
      });
    } else if (ticket.claimRequired) {
      // Ownership was required only while the claim held the ticket. Left in place outside To do,
      // it strands the ticket: no worker can claim it, and no worker write passes without a claim.
      const row = one(
        await ctx.db
          .update(tickets)
          .set({ claimRequired: false, version: ticket.version + 1, updatedAt: new Date() })
          .where(eq(tickets.id, ticket.id))
          .returning(),
      );
      await publish(ctx, "ticket.updated", ticket.id, {
        version: row.version,
        changedFields: ["claimRequired"],
      });
    }
    if (current) await ctx.db.delete(claims).where(eq(claims.id, current.id));
    await publish(ctx, "claim.recovered", ticket.id, {
      claimId: current?.id ?? null,
      reason: input.reason,
      confirmedStopped: true,
      ...(current && input.cancelActive && { cancelActive: true }),
    });
    return { ok: true };
  },
};
