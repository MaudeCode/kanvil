import {
  and,
  asc,
  count,
  countDistinct,
  eq,
  inArray,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import {
  hasAdminRole,
  type Project,
  type ProjectImpact,
  type WorkspaceImpact,
} from "@kanvil/contracts";
import { user } from "./auth-schema.ts";
import { dropProjectFromInvitations } from "./invitation-operations.ts";
import { projectRoleSQL } from "./project-access.ts";
import { assertRepositoriesFree } from "./project-operations.ts";
import { endPosition, projectPositions } from "./ordering.ts";
import { changedEpicFields, labelUsage } from "./ticket-operations.ts";
import { requireOwner, requireWorkspace } from "./workspace-operations.ts";
import {
  attachments,
  calendarFeeds,
  claims,
  comments,
  discussionReads,
  epics,
  eventAudiences,
  events,
  invitations,
  members,
  projectDestinations,
  repositoryConnections,
  projectLabels,
  projects,
  publicBoards,
  stagedUploads,
  subscriptions,
  ticketColumns,
  ticketEpics,
  tickets,
  workspaceLabels,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import {
  assertVersion,
  fail,
  one,
  project,
  publish,
  publishMany,
  severedRelationEvents,
  requireRecentSignIn,
  requireRow,
  toProject,
  workspace,
  type Context,
  type Handlers,
} from "./domain.ts";

// Archive, restore, delete, and workspace moves. Each write re-runs the preview it shows people, so
// what was reviewed is what is checked; a blocker fails the write with its own code.
type Blocker = ProjectImpact["blockers"][number];
function assertNoBlockers(blockers: Blocker[]) {
  const [first] = blockers;
  if (first) fail(409, first.code, first.message, { blockers });
}
// A claim, live or expired, means a worker may still be acting on the ticket.
async function claimBlockers(ctx: Context): Promise<Blocker[]> {
  const rows = await ctx.db
    .select({ key: tickets.key })
    .from(claims)
    .innerJoin(tickets, eq(tickets.id, claims.ticketId))
    .where(eq(claims.projectId, project(ctx).id))
    .orderBy(asc(tickets.number));
  return rows.length
    ? [
        {
          code: "claim_conflict",
          message: "Release or recover the claimed tickets first",
          tickets: rows.map((row) => row.key),
        },
      ]
    : [];
}
// Parents stay inside a project; a relationship may reach another project. A move to another
// workspace keeps neither silently nor drops it: links to other projects are removed first.
async function relationBlockers(ctx: Context): Promise<Blocker[]> {
  const rows = await ctx.db
    .select({ key: tickets.key })
    .from(tickets)
    .where(
      and(
        eq(tickets.projectId, project(ctx).id),
        sql`(EXISTS (SELECT 1 FROM ticket_relations r JOIN tickets o
            ON o.id = CASE WHEN r.source_id = ${tickets.id} THEN r.target_id ELSE r.source_id END
            WHERE (r.source_id = ${tickets.id} OR r.target_id = ${tickets.id})
              AND o.project_id <> ${tickets.projectId})
          OR EXISTS (SELECT 1 FROM tickets o
            WHERE (o.id = ${tickets.parentId} OR o.parent_id = ${tickets.id})
              AND o.project_id <> ${tickets.projectId}))`,
      ),
    )
    .orderBy(asc(tickets.number));
  return rows.length
    ? [
        {
          code: "relation_conflict",
          message: "Remove relationships and parents that link to other projects first",
          tickets: rows.map((row) => row.key),
        },
      ]
    : [];
}
// The destination's administration is checked with the request; the source's is checked here.
async function assertTransferable(ctx: Context, workspaceId: string) {
  const current = project(ctx);
  if (workspaceId === current.workspaceId)
    fail(400, "validation_error", "The project is already in this workspace");
  await requireWorkspace(ctx, current.workspaceId, "project.manage");
  if (!current.archivedAt)
    await assertRepositoriesFree(ctx, current.id, workspaceId, current.repositories);
}
// Active members of the project and its workspaces, with their read access now (`before`) and with
// the project in `workspaceId` (`after`). Instance administrators read every project, so no
// lifecycle change affects them and they are left out.
async function projectPeople(ctx: Context, workspaceId = project(ctx).workspaceId) {
  const current = project(ctx),
    // Qualified, since a single-table select renders bare "id", which the subquery binds to p.
    qualifiedUser = sql`${user}."id"`;
  const people = await ctx.db
    .select({
      userId: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      before: projectRoleSQL(qualifiedUser, current.id),
      after: projectRoleSQL(qualifiedUser, current.id, workspaceId),
    })
    .from(user)
    .where(
      and(
        sql`not coalesce(${user.banned}, false)`,
        or(
          inArray(
            user.id,
            ctx.db
              .select({ id: members.userId })
              .from(members)
              .where(eq(members.projectId, current.id)),
          ),
          inArray(
            user.id,
            ctx.db
              .select({ id: workspaceMembers.userId })
              .from(workspaceMembers)
              .where(inArray(workspaceMembers.workspaceId, [current.workspaceId, workspaceId])),
          ),
        ),
      ),
    )
    .orderBy(user.name);
  return people.filter((row) => !hasAdminRole(row.role));
}
// Lets the people a deletion or move cut off replay the event that did it, and no one else.
async function recordAudience(ctx: Context, event: { id: bigint }, userIds: string[]) {
  if (userIds.length)
    await ctx.db
      .insert(eventAudiences)
      .values(userIds.map((userId) => ({ eventId: event.id, userId })));
}
// The memberships a project's move ends: its tickets in Epics of other workspaces than the
// destination that keep members to their own.
const endedByMove = (ctx: Context, projectId: string, destination: string) =>
  and(
    inArray(
      ticketEpics.ticketId,
      ctx.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, projectId)),
    ),
    inArray(
      ticketEpics.epicId,
      ctx.db
        .select({ id: epics.id })
        .from(epics)
        .where(and(eq(epics.allowOtherWorkspaces, false), ne(epics.workspaceId, destination))),
    ),
  );
// Ends the memberships `ended` selects. Each ticket hears it once in its own project's feed,
// without notifying followers.
async function leaveEpics(ctx: Context, ended: SQL | undefined) {
  const before = await ctx.db
    .select({ id: tickets.id, epicId: ticketColumns.epicId })
    .from(tickets)
    .where(
      inArray(
        tickets.id,
        ctx.db.select({ id: ticketEpics.ticketId }).from(ticketEpics).where(ended),
      ),
    );
  if (!before.length) return;
  await ctx.db.delete(ticketEpics).where(ended);
  const firstEpics = new Map(before.map((ticket) => [ticket.id, ticket.epicId]));
  const detached = await ctx.db
    .update(tickets)
    .set({ version: sql`${tickets.version} + 1`, updatedAt: new Date() })
    .where(sql`${tickets.id} = ANY(${sql.param([...firstEpics.keys()])}::uuid[])`)
    .returning({
      id: tickets.id,
      projectId: tickets.projectId,
      version: tickets.version,
      epicIds: ticketColumns.epicIds,
      epicId: ticketColumns.epicId,
    });
  await publishMany(
    ctx,
    detached.map((ticket) => ({
      type: "ticket.updated",
      ticketId: ticket.id,
      projectId: ticket.projectId,
      data: {
        version: ticket.version,
        changedFields: changedEpicFields(firstEpics.get(ticket.id), ticket),
        epicIds: ticket.epicIds,
        epicId: ticket.epicId,
      },
    })),
    false,
  );
}
async function transferImpact(ctx: Context, workspaceId: string) {
  const current = project(ctx),
    affected = await projectPeople(ctx, workspaceId);
  const person = ({ userId, name, email }: (typeof affected)[number]) => ({ userId, name, email });
  const losingAccess = affected.filter((row) => row.before && !row.after).map(person),
    gainingAccess = affected.filter((row) => !row.before && row.after).map(person);
  // Labels resolve by name within a workspace. Shared labels the tickets use become project labels
  // unless the destination shares the name too; project labels the destination shares give way.
  const usage = labelUsage(ctx, "include").as("usage");
  const used = (await ctx.db.select({ name: usage.name }).from(usage)).map((row) => row.name);
  const shared = async (id: string) =>
    (
      await ctx.db
        .select({ name: workspaceLabels.name })
        .from(workspaceLabels)
        .where(eq(workspaceLabels.workspaceId, id))
    ).map((row) => row.name);
  const source = await shared(current.workspaceId),
    destination = await shared(workspaceId);
  const own = (
    await ctx.db
      .select({ name: projectLabels.name })
      .from(projectLabels)
      .where(eq(projectLabels.projectId, current.id))
  ).map((row) => row.name);
  const inherited = used.filter((name) => source.includes(name));
  const [follows] = losingAccess.length
    ? await ctx.db
        .select({ count: count() })
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.projectId, current.id),
            inArray(
              subscriptions.userId,
              losingAccess.map((row) => row.userId),
            ),
          ),
        )
    : [];
  const [invited] = await ctx.db
    .select({ count: count() })
    .from(invitations)
    .where(
      and(
        eq(invitations.workspaceId, current.workspaceId),
        eq(invitations.status, "pending"),
        sql`${current.id}::uuid = ANY(${invitations.projectIds})`,
      ),
    );
  return {
    workspaceId,
    losingAccess,
    gainingAccess,
    copiedLabels: inherited.filter((name) => !destination.includes(name)).toSorted(),
    mergedLabels: [...inherited, ...own].filter((name) => destination.includes(name)).toSorted(),
    subscriptions: follows?.count ?? 0,
    invitations: invited?.count ?? 0,
    epicTickets: one(
      await ctx.db
        .select({ count: countDistinct(ticketEpics.ticketId) })
        .from(ticketEpics)
        .where(endedByMove(ctx, current.id, workspaceId)),
    ).count,
  };
}
async function projectImpact(ctx: Context, workspaceId?: string): Promise<ProjectImpact> {
  const id = project(ctx).id;
  const files = one(
    await ctx.db
      .select({
        count: count(),
        bytes: sql<number>`coalesce(sum(${attachments.size}), 0)`.mapWith(Number),
      })
      .from(attachments)
      .where(eq(attachments.projectId, id)),
  );
  return {
    tickets: await ctx.db.$count(tickets, eq(tickets.projectId, id)),
    comments: await ctx.db.$count(comments, eq(comments.projectId, id)),
    attachments: files.count,
    attachmentBytes: files.bytes,
    events: await ctx.db.$count(events, eq(events.projectId, id)),
    blockers: [...(await claimBlockers(ctx)), ...(workspaceId ? await relationBlockers(ctx) : [])],
    transfer: workspaceId ? await transferImpact(ctx, workspaceId) : null,
  };
}
// The project row stays as a tombstone: its prefix is never reused, and its activity and the
// deletion events remain in the log. Content goes; unreferenced files are collected by blob cleanup.
async function removeProject(ctx: Context) {
  const current = project(ctx);
  const readers = (await projectPeople(ctx)).filter((person) => person.before);
  // Destinations go first, so the deletion events queue no outbound deliveries. Repository
  // connections go with their secrets, queued GitHub calls, and webhook.
  await ctx.db.delete(projectDestinations).where(eq(projectDestinations.projectId, current.id));
  await ctx.db.delete(repositoryConnections).where(eq(repositoryConnections.projectId, current.id));
  await ctx.db.delete(calendarFeeds).where(eq(calendarFeeds.projectId, current.id));
  await ctx.db.delete(publicBoards).where(eq(publicBoards.projectId, current.id));
  const removed = await ctx.db
    .select({ id: tickets.id, key: tickets.key, version: tickets.version })
    .from(tickets)
    .where(eq(tickets.projectId, current.id))
    .orderBy(asc(tickets.number));
  const published = await publishMany(
    ctx,
    [
      ...removed.map((ticket) => ({
        type: "ticket.deleted",
        ticketId: ticket.id,
        data: { key: ticket.key, version: ticket.version },
      })),
      ...(await severedRelationEvents(ctx)),
      {
        type: "project.deleted",
        ticketId: null,
        data: { key: current.key, name: current.name, tickets: removed.length },
      },
    ],
    false,
  );
  await recordAudience(
    ctx,
    requireRow(published.at(-1)),
    readers.map((person) => person.userId),
  );
  // Comments, attachments, relationships, follows, evidence, and links cascade with the tickets.
  await ctx.db.delete(tickets).where(eq(tickets.projectId, current.id));
  await ctx.db.delete(stagedUploads).where(eq(stagedUploads.projectId, current.id));
  await ctx.db.delete(projectLabels).where(eq(projectLabels.projectId, current.id));
  // Direct grants go too; the recorded audience is what still reaches former readers.
  await ctx.db.delete(members).where(eq(members.projectId, current.id));
  await dropProjectFromInvitations(ctx, current);
  await changed(ctx, {
    deletedAt: new Date(),
    publicReadEnabled: false,
    image: null,
    iconObjectId: null,
    background: null,
    backgroundObjectId: null,
  });
}
// A workspace's projects, archived ones included, each as the context its lifecycle checks expect.
async function workspaceProjects(ctx: Context) {
  const rows = await ctx.db
    .select()
    .from(projects)
    .where(and(eq(projects.workspaceId, workspace(ctx).id), isNull(projects.deletedAt)))
    .orderBy(asc(projects.key));
  return rows.map((row): Context => ({ ...ctx, project: toProject(row), role: "admin" }));
}
// Every project's deletion preview, summed; a blocker lists the tickets of every project it holds.
async function workspaceImpact(ctx: Context, scoped: Context[]): Promise<WorkspaceImpact> {
  const workspaceId = workspace(ctx).id;
  const totals: WorkspaceImpact = {
    projects: [],
    tickets: 0,
    comments: 0,
    attachments: 0,
    attachmentBytes: 0,
    events: 0,
    blockers: [],
    members: await ctx.db.$count(workspaceMembers, eq(workspaceMembers.workspaceId, workspaceId)),
    invitations: await ctx.db.$count(
      invitations,
      and(eq(invitations.workspaceId, workspaceId), eq(invitations.status, "pending")),
    ),
    labels: await ctx.db.$count(workspaceLabels, eq(workspaceLabels.workspaceId, workspaceId)),
    epics: await ctx.db.$count(epics, eq(epics.workspaceId, workspaceId)),
  };
  for (const inner of scoped) {
    const { id, key, name, archivedAt } = project(inner),
      impact = await projectImpact(inner);
    totals.projects.push({ id, key, name, archived: !!archivedAt, tickets: impact.tickets });
    totals.tickets += impact.tickets;
    totals.comments += impact.comments;
    totals.attachments += impact.attachments;
    totals.attachmentBytes += impact.attachmentBytes;
    totals.events += impact.events;
    for (const blocker of impact.blockers) {
      const same = totals.blockers.find((item) => item.code === blocker.code);
      if (same) same.tickets.push(...blocker.tickets);
      else totals.blockers.push({ ...blocker, tickets: [...blocker.tickets] });
    }
  }
  return totals;
}
const changed = async (ctx: Context, values: PgUpdateSetSource<typeof projects>) =>
  one(
    await ctx.db
      .update(projects)
      .set({ ...values, version: project(ctx).version + 1, updatedAt: new Date() })
      .where(eq(projects.id, project(ctx).id))
      .returning(),
  );

export const lifecycleHandlers: Pick<
  Handlers,
  | "archive_project"
  | "get_project_impact"
  | "transfer_project"
  | "delete_project"
  | "get_workspace_impact"
  | "delete_workspace"
> = {
  async archive_project(ctx, input) {
    const current: Project = project(ctx);
    assertVersion(
      current,
      input.expectedVersion,
      "project",
      input.archived ? "archiving" : "restoring",
    );
    if (!!current.archivedAt === input.archived) return current;
    if (input.archived) assertNoBlockers(await claimBlockers(ctx));
    else await assertRepositoriesFree(ctx, current.id, current.workspaceId, current.repositories);
    const row = await changed(ctx, { archivedAt: input.archived ? new Date() : null });
    await publish(ctx, input.archived ? "project.archived" : "project.restored", null, {
      version: row.version,
    });
    return row;
  },
  async get_project_impact(ctx, input) {
    if (input.workspaceId) await assertTransferable(ctx, input.workspaceId);
    return projectImpact(ctx, input.workspaceId);
  },
  async transfer_project(ctx, input) {
    const current = project(ctx);
    assertVersion(current, input.expectedVersion, "project", "moving");
    await assertTransferable(ctx, input.workspaceId);
    const impact = await projectImpact(ctx, input.workspaceId);
    assertNoBlockers(impact.blockers);
    const transfer = requireRow(impact.transfer ?? undefined);
    if (transfer.copiedLabels.length) {
      const copies = await ctx.db
        .select({ name: workspaceLabels.name, color: workspaceLabels.color })
        .from(workspaceLabels)
        .where(
          and(
            eq(workspaceLabels.workspaceId, current.workspaceId),
            inArray(workspaceLabels.name, transfer.copiedLabels),
          ),
        );
      await ctx.db
        .insert(projectLabels)
        .values(copies.map((label) => ({ ...label, projectId: current.id })))
        .onConflictDoNothing();
    }
    if (transfer.mergedLabels.length)
      await ctx.db
        .delete(projectLabels)
        .where(
          and(
            eq(projectLabels.projectId, current.id),
            inArray(projectLabels.name, transfer.mergedLabels),
          ),
        );
    const row = await changed(ctx, {
      workspaceId: input.workspaceId,
      position: endPosition(projectPositions, eq(projects.workspaceId, input.workspaceId)),
    });
    // Custom roles belong to the source workspace; direct members keep their seeded stand-in.
    await ctx.db.update(members).set({ roleId: null }).where(eq(members.projectId, current.id));
    // People who can no longer read the project stop following its tickets.
    if (transfer.losingAccess.length) {
      const losingUserIds = transfer.losingAccess.map((person) => person.userId);
      await ctx.db
        .delete(subscriptions)
        .where(
          and(
            eq(subscriptions.projectId, current.id),
            inArray(subscriptions.userId, losingUserIds),
          ),
        );
      await ctx.db
        .delete(discussionReads)
        .where(
          and(
            eq(discussionReads.projectId, current.id),
            inArray(discussionReads.userId, losingUserIds),
          ),
        );
    }
    await dropProjectFromInvitations(ctx, current);
    const moved = { ...ctx, project: toProject(row) };
    // Epics stay in the source workspace, so their tickets here leave the ones that keep to it.
    await leaveEpics(moved, endedByMove(ctx, current.id, input.workspaceId));
    const event = await publish(moved, "project.transferred", null, {
      version: row.version,
      fromWorkspaceId: current.workspaceId,
      workspaceId: row.workspaceId,
      copiedLabels: transfer.copiedLabels,
      mergedLabels: transfer.mergedLabels,
    });
    await recordAudience(
      ctx,
      event,
      transfer.losingAccess.map((person) => person.userId),
    );
    return row;
  },
  async delete_project(ctx, input) {
    const current = project(ctx);
    assertVersion(current, input.expectedVersion, "project", "deleting");
    if (input.confirmKey.trim().toUpperCase() !== current.key)
      fail(400, "validation_error", "Type the project prefix to confirm deletion");
    assertNoBlockers(await claimBlockers(ctx));
    await removeProject(ctx);
    return { ok: true };
  },
  async get_workspace_impact(ctx) {
    requireOwner(ctx);
    return workspaceImpact(ctx, await workspaceProjects(ctx));
  },
  // Each project goes as `delete_project` takes it, with its own events and audience. The
  // workspace row stays as a tombstone that keeps its URL key; accounts are never touched.
  async delete_workspace(ctx, input) {
    const current = requireOwner(ctx);
    requireRecentSignIn(ctx.actor, "Sign in again to delete this workspace");
    assertVersion(current, input.expectedVersion, "workspace", "deleting it");
    if (input.confirmSlug.trim().toLowerCase() !== current.slug)
      fail(400, "validation_error", "Type the workspace URL key to confirm deletion");
    const scoped = await workspaceProjects(ctx);
    assertNoBlockers((await workspaceImpact(ctx, scoped)).blockers);
    for (const inner of scoped) await removeProject(inner);
    await ctx.db.delete(invitations).where(eq(invitations.workspaceId, current.id));
    await ctx.db.delete(workspaceLabels).where(eq(workspaceLabels.workspaceId, current.id));
    // Tickets of other workspaces leave its Epics; its own went with its projects.
    await leaveEpics(
      ctx,
      inArray(
        ticketEpics.epicId,
        ctx.db.select({ id: epics.id }).from(epics).where(eq(epics.workspaceId, current.id)),
      ),
    );
    await ctx.db.delete(epics).where(eq(epics.workspaceId, current.id));
    await ctx.db.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, current.id));
    await ctx.db
      .update(workspaces)
      .set({ deletedAt: new Date(), version: current.version + 1, updatedAt: new Date() })
      .where(eq(workspaces.id, current.id));
    return { ok: true };
  },
};
