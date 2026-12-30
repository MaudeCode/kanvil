import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  inArray,
  isNull,
  ne,
  not,
  sql,
  type SQL,
} from "drizzle-orm";
import type { ParsedInput } from "@kanvil/contracts";
import {
  epics,
  epicComments,
  projects,
  ticketEpics,
  tickets,
  workspaceLabels,
  workspaceMembers,
} from "./schema.ts";
import { assertVersion, can, fail, one, workspace, type Context, type Handlers } from "./domain.ts";
import { accessibleProjectRows } from "./project-access.ts";
import { listEpicCommentWindow } from "./discussion.ts";
import { labelOrder, openTicket, collectionPage, inEpic } from "./ticket-operations.ts";
import { user } from "./auth-schema.ts";
import { publishWorkspace } from "./workspace-operations.ts";

// Tickets of the projects the caller can read in any workspace. An Epic that does not allow other
// workspaces has members only in its own, since membership and project transfers never break that.
const inReadableProjects = async (ctx: Context) =>
  inProjects(await accessibleProjectRows(ctx.db, ctx.actor));
function inProjects(readable: readonly { id: string }[]) {
  return readable.length
    ? inArray(
        tickets.projectId,
        readable.map((row) => row.id),
      )
    : sql`false`;
}
const archivedFilter = (
  archived: "include" | "exclude" | "only",
  column: typeof epics.archived | typeof tickets.archived,
) => (archived === "include" ? undefined : eq(column, archived === "only"));
// Epics with rollups of their unarchived tickets in the projects the caller can read, which are
// the only projects named.
async function epicRollups(ctx: Context, where: SQL | undefined, list?: ParsedInput<"list_epics">) {
  const { description, acceptanceCriteria, ...summary } = getTableColumns(epics);
  const readable = await accessibleProjectRows(ctx.db, ctx.actor);
  const rollup = ctx.db
    .select({
      epicId: ticketEpics.epicId,
      projectIds: sql<string[] | null>`array_agg(DISTINCT ${tickets.projectId})`.as("project_ids"),
      open: sql<number>`count(*) FILTER (WHERE ${openTicket})`.as("open"),
      closed: sql<number>`count(*) FILTER (WHERE NOT (${openTicket}))`.as("closed"),
    })
    .from(ticketEpics)
    .innerJoin(tickets, eq(tickets.id, ticketEpics.ticketId))
    .where(and(eq(tickets.archived, false), inProjects(readable)))
    .groupBy(ticketEpics.epicId)
    .as("rollup");
  const rows = await ctx.db
    .select({
      ...summary,
      ...(list?.view === "summary" ? {} : { description, acceptanceCriteria }),
      openTickets: sql<number>`coalesce(${rollup.open}, 0)`.mapWith(Number),
      closedTickets: sql<number>`coalesce(${rollup.closed}, 0)`.mapWith(Number),
      projectIds: rollup.projectIds,
    })
    .from(epics)
    .leftJoin(rollup, eq(epics.id, rollup.epicId))
    .where(where)
    .orderBy(...labelOrder(epics.title), asc(epics.id))
    .limit(list?.limit ?? 1)
    .offset(list?.offset ?? 0);
  return rows.map(({ projectIds, ...row }) => ({
    ...row,
    projects: readable.flatMap(({ id, key, name }) =>
      projectIds?.includes(id) ? [{ id, key, name }] : [],
    ),
  }));
}
const ownEpic = (ctx: Context, epicId: string) =>
  and(eq(epics.id, epicId), eq(epics.workspaceId, workspace(ctx).id));

async function validateAssignee(ctx: Context, assigneeId: string | null | undefined) {
  if (!assigneeId) return;
  const member = (
    await ctx.db
      .select({ id: user.id })
      .from(workspaceMembers)
      .innerJoin(user, eq(user.id, workspaceMembers.userId))
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspace(ctx).id),
          eq(user.id, assigneeId),
          isNull(user.deletedAt),
          sql`NOT coalesce(${user.banned}, false)`,
        ),
      )
  )[0];
  if (!member) fail(400, "invalid_assignee", "Assign an active workspace member");
}
// An Epic has no project to register a new name in, so it takes only labels its workspace defines.
async function validateLabels(ctx: Context, labels: readonly string[] | undefined) {
  if (!labels?.length) return;
  const defined = await ctx.db
    .select({ name: workspaceLabels.name })
    .from(workspaceLabels)
    .where(
      and(
        eq(workspaceLabels.workspaceId, workspace(ctx).id),
        inArray(workspaceLabels.name, [...labels]),
      ),
    );
  const unknown = labels.find((label) => !defined.some((row) => row.name === label));
  if (unknown !== undefined)
    fail(
      400,
      "invalid_request",
      `"${unknown}" is not a label of this workspace. Define it with create_workspace_label first.`,
    );
}
async function editableComment(
  ctx: Context,
  input: { epicId: string; commentId: string; expectedVersion: number },
) {
  const row = one(
    await ctx.db
      .select()
      .from(epicComments)
      .where(
        and(
          eq(epicComments.workspaceId, workspace(ctx).id),
          eq(epicComments.epicId, input.epicId),
          eq(epicComments.id, input.commentId),
        ),
      ),
  );
  if (row.actorId !== ctx.actor.id && !can(ctx, "workspace.manage"))
    fail(403, "forbidden", "Only the author or a workspace administrator can edit this comment");
  assertVersion(row, input.expectedVersion, "comment");
  return row;
}
async function commentEvent(ctx: Context, row: { id: string; epicId: string }, change: string) {
  await publishWorkspace(ctx, workspace(ctx).id, "epic.updated", {
    epicId: row.epicId,
    commentId: row.id,
    changedFields: ["comments"],
    change,
  });
}

export const epicHandlers: Pick<
  Handlers,
  | "list_epics"
  | "get_epic"
  | "create_epic"
  | "update_epic"
  | "list_epic_tickets"
  | "list_epic_comments"
  | "add_epic_comment"
  | "update_epic_comment"
  | "delete_epic_comment"
> = {
  async list_epics(ctx, input) {
    const where = and(
      eq(epics.workspaceId, workspace(ctx).id),
      archivedFilter(input.archived, epics.archived),
    );
    return {
      items: await epicRollups(ctx, where, input),
      total: await ctx.db.$count(epics, where),
    };
  },
  async get_epic(ctx, input) {
    return one(await epicRollups(ctx, ownEpic(ctx, input.epicId)));
  },
  async create_epic(ctx, input) {
    await validateAssignee(ctx, input.assigneeId);
    await validateLabels(ctx, input.labels);
    const epic = one(
      await ctx.db
        .insert(epics)
        .values({
          workspaceId: workspace(ctx).id,
          title: input.title,
          description: input.description,
          acceptanceCriteria: input.acceptanceCriteria,
          status: input.status,
          priority: input.priority,
          assigneeId: input.assigneeId,
          labels: input.labels,
          allowOtherWorkspaces: input.allowOtherWorkspaces,
          createdBy: ctx.actor.id,
        })
        .returning(),
    );
    // The title stays out of the feed, which direct project members read but Epics they cannot.
    await publishWorkspace(ctx, epic.workspaceId, "epic.created", {
      epicId: epic.id,
      version: epic.version,
    });
    return epic;
  },
  async update_epic(ctx, input) {
    const current = one(await ctx.db.select().from(epics).where(ownEpic(ctx, input.epicId)));
    assertVersion(current, input.expectedVersion, "Epic");
    await validateAssignee(ctx, input.assigneeId);
    await validateLabels(ctx, input.labels);
    if (input.allowOtherWorkspaces === false && current.allowOtherWorkspaces) {
      const [outside] = await ctx.db
        .select({ count: count() })
        .from(ticketEpics)
        .innerJoin(tickets, eq(tickets.id, ticketEpics.ticketId))
        .innerJoin(projects, eq(projects.id, tickets.projectId))
        .where(
          and(eq(ticketEpics.epicId, current.id), ne(projects.workspaceId, current.workspaceId)),
        );
      if (outside?.count)
        fail(
          409,
          "epic_spans_workspaces",
          outside.count === 1
            ? "1 ticket from another workspace belongs to this Epic. Remove it from the Epic first."
            : `${outside.count} tickets from other workspaces belong to this Epic. Remove them from the Epic first.`,
          { count: outside.count },
        );
    }
    const {
      workspaceId: _workspaceId,
      epicId: _epicId,
      expectedVersion: _version,
      requestId: _requestId,
      ...changes
    } = input;
    const epic = one(
      await ctx.db
        .update(epics)
        .set({ ...changes, version: current.version + 1, updatedAt: new Date() })
        .where(eq(epics.id, current.id))
        .returning(),
    );
    await publishWorkspace(ctx, epic.workspaceId, "epic.updated", {
      epicId: epic.id,
      version: epic.version,
      changedFields: Object.keys(changes),
    });
    return epic;
  },
  async list_epic_tickets(ctx, input) {
    const epic = one(await ctx.db.select().from(epics).where(ownEpic(ctx, input.epicId)));
    const members = and(inEpic(ctx, epic.id), archivedFilter(input.archived, tickets.archived)),
      readable = await inReadableProjects(ctx);
    const restrictedCount =
      ctx.collection?.after?.restrictedCount ??
      (await ctx.db.$count(tickets, and(members, not(readable))));
    // Numbers repeat across projects, so creation order with the ID keeps pages stable.
    const page = await collectionPage(
      ctx,
      and(members, readable),
      [{ value: tickets.createdAt }, { value: tickets.id }],
      input,
      restrictedCount,
    );
    return {
      ...page,
      restrictedCount,
    };
  },
  async list_epic_comments(ctx, input) {
    one(await ctx.db.select({ id: epics.id }).from(epics).where(ownEpic(ctx, input.epicId)));
    return listEpicCommentWindow(ctx.db, workspace(ctx).id, input.epicId, input);
  },
  async add_epic_comment(ctx, input) {
    one(await ctx.db.select({ id: epics.id }).from(epics).where(ownEpic(ctx, input.epicId)));
    const row = one(
      await ctx.db
        .insert(epicComments)
        .values({
          workspaceId: workspace(ctx).id,
          epicId: input.epicId,
          actorId: ctx.actor.id,
          agent: ctx.actor.agent ?? null,
          body: input.body,
        })
        .returning(),
    );
    await commentEvent(ctx, row, "created");
    return row;
  },
  async update_epic_comment(ctx, input) {
    const current = await editableComment(ctx, input);
    const row = one(
      await ctx.db
        .update(epicComments)
        .set({ body: input.body, version: current.version + 1, updatedAt: new Date() })
        .where(eq(epicComments.id, current.id))
        .returning(),
    );
    await commentEvent(ctx, row, "updated");
    return row;
  },
  async delete_epic_comment(ctx, input) {
    const current = await editableComment(ctx, input);
    await ctx.db.delete(epicComments).where(eq(epicComments.id, current.id));
    await commentEvent(ctx, current, "deleted");
    return { ok: true };
  },
};
