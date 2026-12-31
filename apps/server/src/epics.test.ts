import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Workspace } from "@kanvil/contracts";
import { z } from "zod";
import { createApplication } from "./app.ts";
import { requireRow, type Actor } from "./domain.ts";
import { createFixture, migrateBefore } from "./test-fixture.ts";

const resultOf = (response: Awaited<ReturnType<Client["callTool"]>>) => {
  expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  return z.object({ result: z.unknown() }).parse(response.structuredContent).result;
};
const uuid = () => crypto.randomUUID();
// A project as an Epic names it.
const reference = ({ id, key, name }: { id: string; key: string; name: string }) => ({
  id,
  key,
  name,
});
const announced = (rows: object[]) =>
  rows.map((data) => String(Reflect.get(data, "epicId"))).toSorted();
const projectKey = () => `E${uuid().slice(0, 8).toUpperCase()}`;

describe("Epics", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>,
    application: Awaited<ReturnType<typeof createApplication>>,
    owner: Actor,
    colleague: Actor,
    guest: Actor,
    colleagueEmail: string,
    guestEmail: string;
  const execute: typeof application.domain.execute = (...call) =>
    application.domain.execute(...call);

  beforeAll(async () => {
    fixture = await createFixture();
    application = await createApplication(fixture.database, fixture.config);
    // An OAuth token is verified against the issuer's published keys, which this application serves.
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      application.app.fetch(new Request(input, init)),
    );
    const people = await Promise.all(
      ["owner", "colleague", "guest"].map((name) =>
        fixture.auth.api.createUser({
          body: {
            name,
            email: `${name}-${uuid()}@epics.test`,
            password: "Isolated epic password 42!",
            role: "user",
          },
        }),
      ),
    );
    owner = await application.domain.actor(requireRow(people[0]).user.id);
    colleague = await application.domain.actor(requireRow(people[1]).user.id);
    guest = await application.domain.actor(requireRow(people[2]).user.id);
    colleagueEmail = requireRow(people[1]).user.email;
    guestEmail = requireRow(people[2]).user.email;
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await application?.close();
    await fixture?.close();
  });

  const newWorkspace = () =>
    execute("create_workspace", { name: "Epic workspace", slug: `e-${uuid()}` }, owner);
  const newProject = (workspace: Workspace, visibility: "workspace" | "private" = "workspace") =>
    execute(
      "create_project",
      { workspaceId: workspace.id, visibility, key: projectKey(), name: "Epic project" },
      owner,
    );
  const newEpic = (workspace: Workspace, title = "Launch") =>
    execute("create_epic", { workspaceId: workspace.id, title }, owner);
  const newTicket = (projectId: string, epicId: string | null = null, fields: object = {}) =>
    execute(
      "create_ticket",
      { projectId, title: "Member", ...(epicId && { epicId }), ...fields },
      owner,
    );
  const events = async (projectId: string, type: string) =>
    (
      await fixture.database.pool.query<{ ticket_id: string | null; data: object }>(
        `SELECT ticket_id, data FROM events WHERE project_id = $1 AND type = $2 ORDER BY id`,
        [projectId, type],
      )
    ).rows;

  it("persists ticket-style Epic fields with workspace assignees and version checks, separately from tickets", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace);
    const defaults = await newEpic(workspace);
    expect(defaults).toMatchObject({
      status: "todo",
      priority: "none",
      assigneeId: null,
      acceptanceCriteria: "",
    });
    const fields = {
      status: "in_progress",
      priority: "high",
      assigneeId: owner.id,
      description: "Coordinate the launch",
      acceptanceCriteria: "- [ ] Ship the whole outcome",
    };
    const epic = await execute(
      "create_epic",
      { workspaceId: workspace.id, title: "A real outcome", ...fields },
      owner,
    );
    const detail = await execute("get_epic", { workspaceId: workspace.id, epicId: epic.id }, owner);
    const { description: _description, acceptanceCriteria: _criteria, ...summary } = detail;
    expect(detail).toMatchObject({
      ...epic,
      ...fields,
      openTickets: 0,
      closedTickets: 0,
      projects: [],
    });
    const list = async (options: { view?: "summary" | "full" } = {}) =>
      (await execute("list_epics", { workspaceId: workspace.id, ...options }, owner)).items.find(
        (row) => row.id === epic.id,
      );
    expect(await list()).toStrictEqual(summary);
    expect(await list({ view: "summary" })).toStrictEqual(summary);
    expect(await list({ view: "full" })).toStrictEqual(detail);
    const changed = await execute(
      "update_epic",
      {
        workspaceId: workspace.id,
        epicId: epic.id,
        expectedVersion: epic.version,
        status: "done",
        priority: "low",
        acceptanceCriteria: "Complete",
        assigneeId: null,
      },
      owner,
    );
    expect(changed).toMatchObject({
      status: "done",
      priority: "low",
      acceptanceCriteria: "Complete",
      assigneeId: null,
      version: epic.version + 1,
    });
    await expect(
      execute(
        "update_epic",
        {
          workspaceId: workspace.id,
          epicId: epic.id,
          expectedVersion: epic.version,
          status: "todo",
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    for (const assigneeId of [colleague.id, "missing-user"]) {
      await expect(
        execute(
          "update_epic",
          {
            workspaceId: workspace.id,
            epicId: epic.id,
            expectedVersion: changed.version,
            assigneeId,
          },
          owner,
        ),
      ).rejects.toMatchObject({ code: "invalid_assignee" });
    }
    const ticket = await newTicket(project.id, epic.id, {
      title: "Actual work",
      description: "Implement",
      acceptanceCriteria: "Verified",
      automationReady: true,
      difficulty: "low",
      assigneeId: owner.id,
    });
    expect(
      (await execute("list_tickets", { projectId: project.id }, owner)).items.map((row) => row.id),
    ).toEqual([ticket.id]);
    expect((await execute("search_tickets", { q: "A real outcome" }, owner)).items).toEqual([]);
    expect(
      (await execute("list_my_work", { workspaceId: workspace.id }, owner)).items.map(
        (row) => row.id,
      ),
    ).toEqual([ticket.id]);
    expect(
      (await execute("list_eligible_tickets", { projectId: project.id }, owner)).items.map(
        (row) => row.ticket.id,
      ),
    ).toEqual([ticket.id]);
  });

  it("labels an Epic only with workspace labels and keeps them until an update names others", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      scope = { workspaceId: workspace.id };
    for (const name of ["Web", "Relay"])
      await execute("create_workspace_label", { ...scope, name, color: "blue" }, owner);
    await execute(
      "create_project_label",
      { projectId: project.id, name: "Local", color: "red" },
      owner,
    );
    const definitions = () => execute("list_project_labels", { projectId: project.id }, owner);
    const before = await definitions();
    expect((await newEpic(workspace)).labels).toEqual([]);
    const epic = await execute(
      "create_epic",
      { ...scope, title: "Labelled", labels: ["Web", "Relay", "Web"] },
      owner,
    );
    expect(epic.labels).toEqual(["Web", "Relay"]);
    const update = (expectedVersion: number, changes: object) =>
      execute("update_epic", { ...scope, epicId: epic.id, expectedVersion, ...changes }, owner);
    for (const name of ["Local", "Unknown"]) {
      const refusal = {
        status: 400,
        code: "invalid_request",
        message: expect.stringContaining(name),
      };
      await expect(update(epic.version, { labels: ["Web", name] })).rejects.toMatchObject(refusal);
      await expect(
        execute("create_epic", { ...scope, title: "Refused", labels: [name] }, owner),
      ).rejects.toMatchObject(refusal);
    }
    expect(await definitions()).toEqual(before);
    const renamed = await update(epic.version, { title: "Renamed" });
    expect(renamed).toMatchObject({ labels: ["Web", "Relay"], version: epic.version + 1 });
    await expect(update(epic.version, { labels: [] })).rejects.toMatchObject({
      code: "version_conflict",
    });
    for (const view of ["summary", "full"] as const)
      expect(
        (await execute("list_epics", { ...scope, view }, owner)).items.map((row) => row.labels),
      ).toEqual([[], ["Web", "Relay"]]);
    await update(renamed.version, { labels: [] });
    expect((await execute("get_epic", { ...scope, epicId: epic.id }, owner)).labels).toEqual([]);
  });

  it("carries a workspace label's rename and deletion to that workspace's Epics", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      other = await newWorkspace(),
      scope = { workspaceId: workspace.id };
    const label = await execute(
      "create_workspace_label",
      { ...scope, name: "Old", color: "blue" },
      owner,
    );
    await execute("create_workspace_label", { ...scope, name: "Kept", color: "red" }, owner);
    await execute(
      "create_workspace_label",
      { workspaceId: other.id, name: "Old", color: "blue" },
      owner,
    );
    const create = (workspaceId: string, title: string, labels: string[]) =>
      execute("create_epic", { workspaceId, title, labels }, owner);
    const active = await create(workspace.id, "Active", ["Old", "Kept"]),
      archived = await create(workspace.id, "Archived", ["Old"]),
      untouched = await create(workspace.id, "Untouched", ["Kept"]),
      elsewhere = await create(other.id, "Elsewhere", ["Old"]),
      doubled = await create(workspace.id, "Doubled", ["Kept"]);
    await execute(
      "update_epic",
      { ...scope, epicId: archived.id, expectedVersion: archived.version, archived: true },
      owner,
    );
    // No operation can store a name the workspace does not define; a rename still leaves one copy.
    await fixture.database.pool.query(`UPDATE epics SET labels = '{Old,New,Kept}' WHERE id = $1`, [
      doubled.id,
    ]);
    const read = async (workspaceId: string, epicId: string) => {
      const { labels, version } = await execute("get_epic", { workspaceId, epicId }, owner);
      return { labels, version };
    };
    const changes = async () =>
      (await events(project.id, "epic.updated")).flatMap(({ data }) =>
        "changedFields" in data && JSON.stringify(data.changedFields) === '["labels"]'
          ? [data]
          : [],
      );
    const renamed = await execute(
      "update_workspace_label",
      { ...scope, labelId: label.id, expectedVersion: label.version, name: "New", color: "blue" },
      owner,
    );
    const expectEpics = async (name: string[], bump: number) => {
      expect(await read(workspace.id, active.id)).toEqual({
        labels: [...name, "Kept"],
        version: active.version + bump,
      });
      // Archiving took one version of its own.
      expect(await read(workspace.id, archived.id)).toEqual({
        labels: name,
        version: archived.version + 1 + bump,
      });
      expect(await read(workspace.id, doubled.id)).toEqual({
        labels: [...name, "Kept"],
        version: doubled.version + bump,
      });
      expect(await read(workspace.id, untouched.id)).toEqual({
        labels: ["Kept"],
        version: untouched.version,
      });
      expect(await read(other.id, elsewhere.id)).toEqual({
        labels: ["Old"],
        version: elsewhere.version,
      });
    };
    await expectEpics(["New"], 1);
    const affected = [active, archived, doubled].map((epic) => epic.id).toSorted();
    const first = await changes();
    expect(announced(first)).toEqual(affected);
    expect(first).toContainEqual(
      expect.objectContaining({
        workspaceId: workspace.id,
        epicId: active.id,
        version: active.version + 1,
      }),
    );
    await execute(
      "delete_workspace_label",
      { ...scope, labelId: label.id, expectedVersion: renamed.version },
      owner,
    );
    await expectEpics([], 2);
    expect(announced((await changes()).slice(first.length))).toEqual(affected);
  });

  it("keeps Epic discussion workspace-authorized, attributed, versioned, idempotent and durable", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      epic = await newEpic(workspace);
    await execute(
      "set_workspace_member",
      { workspaceId: workspace.id, email: colleagueEmail, role: "writer" },
      owner,
    );
    const scope = { workspaceId: workspace.id, epicId: epic.id };
    const input = { ...scope, body: "Discuss the outcome", requestId: uuid() };
    const { key } = await fixture.auth.api.createApiKey({
      body: {
        userId: colleague.id,
        name: "Epic discussion",
        metadata: { projectIds: null },
        permissions: { kanvil: ["read", "write"] },
        expiresIn: 3600,
        rateLimitEnabled: false,
      },
    });
    const response = await application.app.fetch(
      new Request(
        new URL(
          `/api/v1/workspaces/${workspace.id}/epics/${epic.id}/comments`,
          fixture.config.KANVIL_URL,
        ),
        {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ body: input.body, requestId: input.requestId }),
        },
      ),
    );
    expect(response.status).toBe(200);
    const comment = await execute("add_epic_comment", input, colleague);
    expect(await response.json()).toEqual(comment);
    expect(await execute("add_epic_comment", input, colleague)).toEqual(comment);
    expect(comment).toMatchObject({
      ...scope,
      actorId: colleague.id,
      body: input.body,
      version: 1,
    });
    expect((await execute("list_epic_comments", scope, owner)).items).toEqual([comment]);
    await expect(execute("list_epic_comments", scope, guest)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      execute("add_epic_comment", { ...scope, body: "Intrusion" }, guest),
    ).rejects.toMatchObject({ status: 404 });
    const own = await execute("add_epic_comment", { ...scope, body: "Owner note" }, owner);
    await expect(
      execute(
        "update_epic_comment",
        { ...scope, commentId: own.id, expectedVersion: own.version, body: "Impersonation" },
        colleague,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    const edited = await execute(
      "update_epic_comment",
      { ...scope, commentId: comment.id, expectedVersion: comment.version, body: "Revised" },
      colleague,
    );
    expect(edited).toMatchObject({ body: "Revised", version: 2 });
    await expect(
      execute(
        "delete_epic_comment",
        { ...scope, commentId: edited.id, expectedVersion: 1 },
        colleague,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    const other = await newWorkspace();
    await expect(
      execute(
        "update_epic_comment",
        {
          workspaceId: other.id,
          epicId: epic.id,
          commentId: edited.id,
          expectedVersion: edited.version,
          body: "Wrong workspace",
        },
        owner,
      ),
    ).rejects.toMatchObject({ status: 404 });
    await execute(
      "delete_epic_comment",
      { ...scope, commentId: edited.id, expectedVersion: edited.version },
      owner,
    );
    const writes = await events(project.id, "epic.updated");
    expect(
      writes
        .filter((row) => Reflect.get(row.data, "commentId") === comment.id)
        .map((row) => Reflect.get(row.data, "change")),
    ).toEqual(["created", "updated", "deleted"]);
    expect((await execute("list_epic_comments", scope, owner)).items.map((row) => row.id)).toEqual([
      own.id,
    ]);
    await execute(
      "set_workspace_member",
      { workspaceId: workspace.id, email: colleagueEmail, role: "reader" },
      owner,
    );
    await expect(
      execute("add_epic_comment", { ...scope, body: "Read only" }, colleague),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("lets an MCP client create an Epic, add tickets from two projects, and read them back", async () => {
    const workspace = await newWorkspace(),
      first = await newProject(workspace),
      second = await newProject(workspace),
      elsewhere = await newTicket(second.id);
    const { key } = await fixture.auth.api.createApiKey({
      body: {
        userId: owner.id,
        name: "Epic agent",
        metadata: { projectIds: null },
        permissions: { kanvil: ["read", "write"] },
        expiresIn: 3600,
        rateLimitEnabled: false,
      },
    });
    const agent = new Client({ name: "kanvil-epic-test", version: "1.0.0" });
    await agent.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", fixture.config.KANVIL_URL), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
        fetch: async (input, init) => application.app.fetch(new Request(input, init)),
      }),
    );
    try {
      const run = async (tool: string, name: string, input: Record<string, unknown>) =>
        resultOf(await agent.callTool({ name: tool, arguments: { name, input } }));
      await execute(
        "create_workspace_label",
        { workspaceId: workspace.id, name: "Web", color: "blue" },
        owner,
      );
      const epic = z
        .object({
          id: z.uuid(),
          workspaceId: z.uuid(),
          title: z.string(),
          labels: z.string().array(),
        })
        .parse(
          await run("run_operation", "create_epic", {
            workspaceId: workspace.id,
            title: "Launch",
            description: "Everything launch needs.",
            labels: ["Web"],
          }),
        );
      expect(epic).toMatchObject({ workspaceId: workspace.id, title: "Launch", labels: ["Web"] });
      const created = z.object({ id: z.uuid() }).parse(
        resultOf(
          await agent.callTool({
            name: "create_ticket",
            arguments: { projectId: first.id, title: "Inside at birth", epicId: epic.id },
          }),
        ),
      );
      resultOf(
        await agent.callTool({
          name: "update_ticket",
          arguments: {
            projectId: second.id,
            ticketId: elsewhere.id,
            expectedVersion: elsewhere.version,
            changes: { epicId: epic.id },
          },
        }),
      );
      expect(
        await run("read_operation", "list_epics", { workspaceId: workspace.id }),
      ).toMatchObject({
        items: [
          {
            id: epic.id,
            labels: ["Web"],
            projects: [first, second].map(reference),
          },
        ],
      });
      const page = z
        .object({
          items: z.array(z.object({ id: z.uuid(), projectId: z.uuid(), epicId: z.uuid() }).loose()),
          total: z.number(),
          restrictedCount: z.number().optional(),
        })
        .parse(
          await run("read_operation", "list_epic_tickets", {
            workspaceId: workspace.id,
            epicId: epic.id,
          }),
        );
      expect(page.total).toBe(2);
      expect(page.restrictedCount ?? 0).toBe(0);
      expect(page.items.map((row) => row.id).toSorted()).toEqual(
        [created.id, elsewhere.id].toSorted(),
      );
      expect(new Set(page.items.map((row) => row.projectId))).toEqual(
        new Set([first.id, second.id]),
      );
      // MCP lists answer summary rows, which still carry the membership.
      expect(page.items[0]).not.toHaveProperty("description");
      expect(page.items.every((row) => row.epicId === epic.id)).toBe(true);
    } finally {
      await agent.close();
    }
  });

  it("filters ticket lists by Epic and accepts it through bulk edits and summary rows", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      epic = await newEpic(workspace),
      inside = await newTicket(project.id, epic.id),
      moved = await newTicket(project.id),
      outside = await newTicket(project.id);
    expect(inside.epicId).toBe(epic.id);
    expect(outside.epicId).toBeNull();
    await execute(
      "bulk_update_tickets",
      {
        projectId: project.id,
        tickets: [{ ticketId: moved.id, expectedVersion: moved.version }],
        changes: { epicId: epic.id },
      },
      owner,
    );
    const filtered = await execute(
      "list_tickets",
      { projectId: project.id, epicId: epic.id, view: "summary" },
      owner,
    );
    expect(filtered.total).toBe(2);
    expect(filtered.items.map((row) => row.id).toSorted()).toEqual(
      [inside.id, moved.id].toSorted(),
    );
    expect(filtered.items.map((row) => row.epicId)).toEqual([epic.id, epic.id]);
    // Setting epicId replaces every Epic a ticket holds, and null leaves it in none.
    const other = await newEpic(workspace, "Other");
    const replaced = await execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: inside.id,
        expectedVersion: inside.version,
        changes: { epicId: other.id },
      },
      owner,
    );
    expect(replaced.epicId).toBe(other.id);
    expect(
      (await execute("list_tickets", { projectId: project.id, epicId: epic.id }, owner)).items.map(
        (row) => row.id,
      ),
    ).toEqual([moved.id]);
    const cleared = await execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: replaced.id,
        expectedVersion: replaced.version,
        changes: { epicId: null },
      },
      owner,
    );
    expect(cleared.epicId).toBeNull();
    // The change is an ordinary ticket update in the ticket's own project feed.
    expect((await events(project.id, "ticket.updated")).at(-1)).toMatchObject({
      ticket_id: inside.id,
      data: {
        changedFields: ["epicIds", "epicId"],
        epicIds: [],
        epicId: null,
        version: cleared.version,
      },
    });
  });

  it("keeps a ticket in every Epic it joins, first joined first", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      [first, second, third] = [
        await newEpic(workspace, "First"),
        await newEpic(workspace, "Second"),
        await newEpic(workspace, "Third"),
      ];
    const created = newTicket(project.id, null, { epicIds: [second.id, first.id] });
    await expect(created).resolves.toMatchObject({
      epicIds: [second.id, first.id],
      epicId: second.id,
    });
    let ticket = await created;
    // Every Epic lists the ticket and counts it, and the filter finds it under each.
    for (const epic of [first, second]) {
      const scope = { workspaceId: workspace.id, epicId: epic.id };
      expect((await execute("list_epic_tickets", scope, owner)).items).toMatchObject([
        { id: ticket.id, epicIds: [second.id, first.id] },
      ]);
      expect(await execute("get_epic", scope, owner)).toMatchObject({ openTickets: 1 });
      expect(
        await execute("list_tickets", { projectId: project.id, epicId: epic.id }, owner),
      ).toMatchObject({ total: 1 });
    }
    const save = async (epicIds: string[]) => {
      ticket = await execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: ticket.id,
          expectedVersion: ticket.version,
          changes: { epicIds },
        },
        owner,
      );
      return (await events(project.id, "ticket.updated")).at(-1)?.data;
    };
    // Joining keeps the earlier memberships in place, whatever order the write names them in.
    const joined = [second.id, first.id, third.id];
    expect(await save([third.id, first.id, second.id])).toMatchObject({
      changedFields: ["epicIds"],
      epicIds: joined,
      epicId: second.id,
    });
    expect(ticket).toMatchObject({ epicIds: joined, epicId: second.id });
    expect(await save([first.id, third.id])).toMatchObject({
      changedFields: ["epicIds", "epicId"],
      epicIds: [first.id, third.id],
      epicId: first.id,
    });
    expect(
      await execute("get_epic", { workspaceId: workspace.id, epicId: second.id }, owner),
    ).toMatchObject({ openTickets: 0 });
  });

  it("refuses an Epic the caller cannot read or another workspace owns as not found", async () => {
    const workspace = await newWorkspace(),
      foreignWorkspace = await newWorkspace(),
      privateProject = await newProject(workspace, "private"),
      epic = await newEpic(workspace),
      foreign = await newEpic(foreignWorkspace);
    const notFound = { status: 404, code: "not_found" };
    await expect(newTicket(privateProject.id, foreign.id)).rejects.toMatchObject(notFound);
    await expect(newTicket(privateProject.id, uuid())).rejects.toMatchObject(notFound);
    // A direct project writer outside the workspace can write the ticket but cannot read its Epics.
    await execute(
      "set_member",
      { projectId: privateProject.id, email: guestEmail, role: "writer" },
      owner,
    );
    await expect(
      execute(
        "create_ticket",
        { projectId: privateProject.id, title: "Guest", epicId: epic.id },
        guest,
      ),
    ).rejects.toMatchObject(notFound);
    // So does a credential bound to the project, whoever owns it.
    const bound = await application.domain.actor(owner.id, {
      ownerId: "bound",
      scopes: ["write"],
      projectIds: [privateProject.id],
    });
    const ticket = await execute(
      "create_ticket",
      { projectId: privateProject.id, title: "Bound" },
      bound,
    );
    await expect(
      execute(
        "update_ticket",
        {
          projectId: privateProject.id,
          ticketId: ticket.id,
          expectedVersion: ticket.version,
          changes: { epicId: epic.id },
        },
        bound,
      ),
    ).rejects.toMatchObject(notFound);
    await expect(execute("list_epics", { workspaceId: workspace.id }, bound)).rejects.toMatchObject(
      { status: 403, code: "workspace_scope_required" },
    );
    await expect(
      execute("get_epic", { workspaceId: foreignWorkspace.id, epicId: epic.id }, owner),
    ).rejects.toMatchObject(notFound);
    // Reading needs membership; creating needs ticket.write in the workspace.
    await expect(execute("list_epics", { workspaceId: workspace.id }, guest)).rejects.toMatchObject(
      { status: 404 },
    );
    await execute(
      "set_workspace_member",
      { workspaceId: workspace.id, email: colleagueEmail, role: "reader" },
      owner,
    );
    expect((await execute("list_epics", { workspaceId: workspace.id }, colleague)).total).toBe(1);
    await expect(
      execute("create_epic", { workspaceId: workspace.id, title: "Mine" }, colleague),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      execute(
        "update_epic",
        { workspaceId: workspace.id, epicId: epic.id, expectedVersion: 1, archived: true },
        colleague,
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("adds tickets from other workspaces only to an Epic that allows them, for its workspace's members", async () => {
    const home = await newWorkspace(),
      away = await newWorkspace(),
      shared = await newProject(away),
      hidden = await newProject(away, "private"),
      epic = await newEpic(home);
    expect(epic.allowOtherWorkspaces).toBe(false);
    const notFound = { status: 404, code: "not_found" };
    const join = (actor: Actor, ticket: { id: string; projectId: string; version: number }) =>
      execute(
        "update_ticket",
        {
          projectId: ticket.projectId,
          ticketId: ticket.id,
          expectedVersion: ticket.version,
          changes: { epicId: epic.id },
        },
        actor,
      );
    const joined = await newTicket(shared.id),
      later = await newTicket(shared.id);
    await expect(join(owner, joined)).rejects.toMatchObject(notFound);
    await expect(newTicket(shared.id, epic.id)).rejects.toMatchObject(notFound);
    const open = await execute(
      "update_epic",
      {
        workspaceId: home.id,
        epicId: epic.id,
        expectedVersion: epic.version,
        allowOtherWorkspaces: true,
      },
      owner,
    );
    expect(open).toMatchObject({ allowOtherWorkspaces: true, version: epic.version + 1 });
    expect((await join(owner, joined)).epicId).toBe(epic.id);
    const born = await newTicket(shared.id, epic.id),
      secret = await newTicket(hidden.id, epic.id, { title: "Secret title" });
    // A writer of the ticket's project outside the Epic's workspace cannot see the Epic.
    await execute(
      "set_workspace_member",
      { workspaceId: away.id, email: colleagueEmail, role: "writer" },
      owner,
    );
    await expect(join(colleague, later)).rejects.toMatchObject(notFound);
    // Nor can a credential bound to the ticket's project.
    const bound = await application.domain.actor(owner.id, {
      ownerId: "bound",
      scopes: ["write"],
      projectIds: [shared.id],
    });
    await expect(join(bound, later)).rejects.toMatchObject(notFound);
    // Membership of the Epic's workspace with write on the ticket is enough.
    await execute(
      "set_workspace_member",
      { workspaceId: home.id, email: colleagueEmail, role: "reader" },
      owner,
    );
    expect((await join(colleague, later)).epicId).toBe(epic.id);
    // Reads cover every workspace, and members of projects the caller cannot read stay unnamed.
    const scope = { workspaceId: home.id, epicId: epic.id };
    const seen = await execute("list_epic_tickets", scope, colleague);
    expect(seen.items.map((row) => row.id).toSorted()).toEqual(
      [joined.id, born.id, later.id].toSorted(),
    );
    const first = await execute(
      "list_epic_tickets",
      { ...scope, limit: 2, continuation: "start" },
      colleague,
    );
    const remaining = await execute(
      "list_epic_tickets",
      { ...scope, limit: 2, offset: 2, continuation: first.continuations?.[0] },
      colleague,
    );
    expect(remaining).toEqual({ total: 3, restrictedCount: 1, items: seen.items.slice(2) });
    expect(seen).toMatchObject({ total: 3, restrictedCount: 1 });
    expect(JSON.stringify(seen)).not.toContain("Secret title");
    expect(await execute("get_epic", scope, colleague)).toMatchObject({ openTickets: 3 });
    expect(
      (await execute("list_epics", { workspaceId: home.id }, owner)).items.find(
        (row) => row.id === epic.id,
      ),
    ).toMatchObject({ openTickets: 4 });
    expect(await execute("list_epic_tickets", scope, owner)).toMatchObject({
      total: 4,
      restrictedCount: 0,
    });
    expect(secret.epicId).toBe(epic.id);
  });

  it("refuses to stop allowing other workspaces while their tickets remain members", async () => {
    const home = await newWorkspace(),
      local = await newProject(home),
      away = await newProject(await newWorkspace()),
      epic = await execute(
        "create_epic",
        { workspaceId: home.id, title: "Open", allowOtherWorkspaces: true },
        owner,
      );
    expect(epic.allowOtherWorkspaces).toBe(true);
    await newTicket(local.id, epic.id);
    const visitors = [await newTicket(away.id, epic.id), await newTicket(away.id, epic.id)];
    const close = (expectedVersion: number) =>
      execute(
        "update_epic",
        { workspaceId: home.id, epicId: epic.id, expectedVersion, allowOtherWorkspaces: false },
        owner,
      );
    await expect(close(epic.version)).rejects.toMatchObject({
      status: 409,
      code: "epic_spans_workspaces",
      details: { count: 2 },
      message: expect.stringContaining("2 tickets"),
    });
    expect(
      await execute("get_epic", { workspaceId: home.id, epicId: epic.id }, owner),
    ).toMatchObject({ allowOtherWorkspaces: true, version: epic.version });
    for (const visitor of visitors)
      await execute(
        "update_ticket",
        {
          projectId: away.id,
          ticketId: visitor.id,
          expectedVersion: visitor.version,
          changes: { epicId: null },
        },
        owner,
      );
    expect(await close(epic.version)).toMatchObject({
      allowOtherWorkspaces: false,
      version: epic.version + 1,
    });
  });

  it("keeps an archived Epic's members and refuses new ones", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      epic = await newEpic(workspace),
      member = await newTicket(project.id, epic.id),
      other = await newTicket(project.id);
    const archived = await execute(
      "update_epic",
      { workspaceId: workspace.id, epicId: epic.id, expectedVersion: epic.version, archived: true },
      owner,
    );
    expect(archived).toMatchObject({ archived: true, version: epic.version + 1 });
    const refused = { status: 400, code: "validation_error" };
    await expect(newTicket(project.id, epic.id)).rejects.toMatchObject(refused);
    await expect(
      execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: other.id,
          expectedVersion: other.version,
          changes: { epicId: epic.id },
        },
        owner,
      ),
    ).rejects.toMatchObject(refused);
    // An existing member stays, and saving it with the same value is not a new membership.
    const saved = await execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: member.id,
        expectedVersion: member.version,
        changes: { title: "Renamed", epicId: epic.id },
      },
      owner,
    );
    expect(saved.epicId).toBe(epic.id);
    // Joining another Epic keeps the archived one.
    const live = await newEpic(workspace, "Live");
    const both = await execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: member.id,
        expectedVersion: saved.version,
        changes: { epicIds: [epic.id, live.id] },
      },
      owner,
    );
    expect(both.epicIds).toEqual([epic.id, live.id]);
    // A copy would be a new member, so it leaves the archived Epic behind rather than failing.
    const copy = await execute(
      "duplicate_ticket",
      { projectId: project.id, ticketId: saved.id },
      owner,
    );
    expect(copy.epicIds).toEqual([live.id]);
    // The archived Epic can still be left on its own.
    const left = await execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: member.id,
        expectedVersion: both.version,
        changes: { epicIds: [live.id] },
      },
      owner,
    );
    expect(left.epicIds).toEqual([live.id]);
    const listed = async (archivedFilter?: "include" | "only") =>
      (
        await execute(
          "list_epics",
          { workspaceId: workspace.id, ...(archivedFilter && { archived: archivedFilter }) },
          owner,
        )
      ).items.map((row) => row.id);
    expect(await listed()).toEqual([live.id]);
    expect(await listed("only")).toEqual([epic.id]);
    expect((await listed("include")).toSorted()).toEqual([epic.id, live.id].toSorted());
  });

  it("shows only tickets of readable projects, counting the rest without naming them", async () => {
    const workspace = await newWorkspace(),
      shared = await newProject(workspace),
      hidden = await newProject(workspace, "private"),
      epic = await newEpic(workspace);
    const open = await newTicket(shared.id, epic.id),
      closed = await newTicket(shared.id, epic.id, { status: "done" }),
      secret = await newTicket(hidden.id, epic.id, { title: "Secret title" });
    await newTicket(shared.id, epic.id, { status: "cancelled", archived: true });
    await execute(
      "set_workspace_member",
      { workspaceId: workspace.id, email: colleagueEmail, role: "writer" },
      owner,
    );
    const seen = await execute(
      "list_epic_tickets",
      { workspaceId: workspace.id, epicId: epic.id },
      colleague,
    );
    expect(seen.items.map((row) => row.id).toSorted()).toEqual([open.id, closed.id].toSorted());
    expect(seen).toMatchObject({ total: 2, restrictedCount: 1 });
    expect(JSON.stringify(seen)).not.toContain(secret.key);
    expect(JSON.stringify(seen)).not.toContain("Secret title");
    const everything = await execute(
      "list_epic_tickets",
      { workspaceId: workspace.id, epicId: epic.id },
      owner,
    );
    expect(everything).toMatchObject({ total: 3, restrictedCount: 0 });
    const paged = await execute(
      "list_epic_tickets",
      { workspaceId: workspace.id, epicId: epic.id, limit: 1, offset: 1, view: "summary" },
      owner,
    );
    expect(paged.total).toBe(3);
    expect(paged.items).toHaveLength(1);
    expect(paged.items[0]).not.toHaveProperty("description");
    // Rollups follow the same access; archived tickets stay out of them, as in list_projects.
    const counts = async (actor: Actor) =>
      (await execute("list_epics", { workspaceId: workspace.id }, actor)).items[0];
    // Nor does a project whose only member ticket is archived count as one of the Epic's.
    const retired = await newProject(workspace);
    await newTicket(retired.id, epic.id, { archived: true });
    expect(await counts(colleague)).toMatchObject({
      openTickets: 1,
      closedTickets: 1,
      projects: [shared].map(reference),
    });
    expect(await counts(owner)).toMatchObject({
      openTickets: 2,
      closedTickets: 1,
      projects: [shared, hidden].map(reference),
    });
    expect(
      await execute("get_epic", { workspaceId: workspace.id, epicId: epic.id }, colleague),
    ).toMatchObject({
      id: epic.id,
      openTickets: 1,
      closedTickets: 1,
      projects: [shared].map(reference),
    });
  });

  it("publishes writes atomically to every project and honors requestId and expectedVersion", async () => {
    const workspace = await newWorkspace(),
      first = await newProject(workspace),
      second = await newProject(workspace);
    const requestId = uuid(),
      input = { workspaceId: workspace.id, title: "Launch", requestId };
    const epic = await execute("create_epic", input, owner);
    expect(await execute("create_epic", input, owner)).toEqual(epic);
    for (const project of [first, second])
      expect(await events(project.id, "epic.created")).toMatchObject([
        {
          ticket_id: null,
          data: { workspaceId: workspace.id, epicId: epic.id, version: epic.version },
        },
      ]);
    await expect(
      execute("create_epic", { ...input, title: "Different" }, owner),
    ).rejects.toMatchObject({ status: 409, code: "idempotency_conflict" });
    const updated = await execute(
      "update_epic",
      { workspaceId: workspace.id, epicId: epic.id, expectedVersion: epic.version, title: "Moved" },
      owner,
    );
    expect(updated).toMatchObject({ title: "Moved", version: epic.version + 1 });
    await expect(
      execute(
        "update_epic",
        { workspaceId: workspace.id, epicId: epic.id, expectedVersion: epic.version, title: "No" },
        owner,
      ),
    ).rejects.toMatchObject({ status: 409, code: "version_conflict" });
    // The refused write left neither a change nor an event.
    expect((await events(first.id, "epic.updated")).length).toBe(1);
    expect(
      await execute("get_epic", { workspaceId: workspace.id, epicId: epic.id }, owner),
    ).toMatchObject({ title: "Moved" });
  });

  it("follows a ticket through a move and a copy, and drops out with a project transfer", async () => {
    const workspace = await newWorkspace(),
      destination = await newWorkspace(),
      project = await newProject(workspace),
      neighbor = await newProject(workspace),
      epic = await newEpic(workspace),
      open = await execute(
        "create_epic",
        { workspaceId: workspace.id, title: "Open", allowOtherWorkspaces: true },
        owner,
      );
    const second = await newEpic(workspace, "Second");
    const staying = await newTicket(project.id, null, {
        epicIds: [epic.id, open.id, second.id],
      }),
      outside = await newTicket(project.id),
      keeping = await newTicket(project.id, open.id);
    const copy = await execute(
      "duplicate_ticket",
      { projectId: project.id, ticketId: staying.id },
      owner,
    );
    expect(copy.epicIds).toEqual([epic.id, open.id, second.id]);
    const moving = await newTicket(project.id, epic.id);
    const moved = await execute(
      "relocate_ticket",
      {
        projectId: project.id,
        ticketId: moving.id,
        expectedVersion: moving.version,
        destinationProjectId: neighbor.id,
      },
      owner,
    );
    expect(moved).toMatchObject({ projectId: neighbor.id, epicId: epic.id });

    const preview = await execute(
      "get_project_impact",
      { projectId: project.id, workspaceId: destination.id },
      owner,
    );
    // The ticket and its copy each leave two Epics and count once.
    expect(preview.transfer?.epicTickets).toBe(2);
    await execute(
      "transfer_project",
      { projectId: project.id, expectedVersion: project.version, workspaceId: destination.id },
      owner,
    );
    const after = await execute(
      "get_ticket",
      { projectId: project.id, ticketId: staying.id },
      owner,
    );
    expect(after.ticket).toMatchObject({ epicIds: [open.id], version: staying.version + 1 });
    // A ticket that held no Epic, or one that allows other workspaces, is not touched.
    for (const untouched of [outside, keeping])
      expect(
        (await execute("get_ticket", { projectId: project.id, ticketId: untouched.id }, owner))
          .ticket,
      ).toMatchObject({ epicId: untouched.epicId, version: untouched.version });
    expect(
      (
        await execute("list_epic_tickets", { workspaceId: workspace.id, epicId: open.id }, owner)
      ).items
        .map((row) => row.id)
        .toSorted(),
    ).toEqual([staying.id, copy.id, keeping.id].toSorted());
    expect((await events(project.id, "ticket.updated")).at(-1)).toMatchObject({
      data: { changedFields: ["epicIds", "epicId"], epicIds: [open.id], epicId: open.id },
    });
    // What stayed in the workspace keeps its Epic.
    expect(
      (
        await execute("list_epic_tickets", { workspaceId: workspace.id, epicId: epic.id }, owner)
      ).items.map((row) => row.id),
    ).toEqual([moved.id]);
  });

  it("counts Epics as omitted from exports and removes them with their workspace", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      epic = await newEpic(workspace),
      other = await execute(
        "create_epic",
        { workspaceId: workspace.id, title: "Other", allowOtherWorkspaces: true },
        owner,
      ),
      away = await newProject(await newWorkspace()),
      visitor = await newTicket(away.id, other.id);
    await newTicket(project.id, epic.id);
    await newTicket(project.id, epic.id);
    await newTicket(project.id, other.id);
    const bundle = await execute("export_project", { projectId: project.id }, owner);
    expect(bundle.completeness.omitted).toContainEqual(
      expect.objectContaining({ content: "epics", count: 2 }),
    );
    expect(JSON.stringify(bundle.tickets)).not.toContain(epic.id);
    expect(
      (await execute("get_workspace_impact", { workspaceId: workspace.id }, owner)).epics,
    ).toBe(2);
    const { slug, version } = workspace;
    await execute(
      "delete_workspace",
      { workspaceId: workspace.id, expectedVersion: version, confirmSlug: slug },
      { ...owner, signedInAt: new Date() },
    );
    const { rows } = await fixture.database.pool.query(
      `SELECT id FROM epics WHERE workspace_id = $1`,
      [workspace.id],
    );
    expect(rows).toEqual([]);
    // A member from another workspace leaves the Epic with a version and an event of its own.
    expect(
      (await execute("get_ticket", { projectId: away.id, ticketId: visitor.id }, owner)).ticket,
    ).toMatchObject({ epicId: null, version: visitor.version + 1 });
    expect((await events(away.id, "ticket.updated")).at(-1)).toMatchObject({
      ticket_id: visitor.id,
      data: {
        changedFields: ["epicIds", "epicId"],
        epicIds: [],
        epicId: null,
        version: visitor.version + 1,
      },
    });
  });

  it("leaves readiness, eligibility, and claims unchanged", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      epic = await newEpic(workspace);
    const ready = {
      description: "Ready work",
      acceptanceCriteria: "It works",
      difficulty: "low",
      automationReady: true,
    };
    const member = await newTicket(project.id, epic.id, ready),
      plain = await newTicket(project.id, null, ready);
    const readiness = async (ticketId: string) =>
      (await execute("get_ticket", { projectId: project.id, ticketId }, owner)).readiness;
    expect(await readiness(member.id)).toEqual(await readiness(plain.id));
    const eligible = await execute("list_eligible_tickets", { projectId: project.id }, owner);
    expect(
      eligible.items
        .filter((row) => row.readiness.ready)
        .map((row) => row.ticket.id)
        .toSorted(),
    ).toEqual([member.id, plain.id].toSorted());
    expect(
      await execute(
        "claim_ticket",
        { projectId: project.id, ticketId: member.id, workerId: "epic-worker" },
        owner,
      ),
    ).toMatchObject({ ticket: { status: "in_progress", epicId: epic.id } });
  });

  it("keeps Epics out of public project reads", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace),
      epic = await newEpic(workspace),
      member = await newTicket(project.id, epic.id);
    await execute(
      "update_project",
      {
        projectId: project.id,
        expectedVersion: project.version,
        name: project.name,
        description: project.description,
        publicReadEnabled: true,
      },
      owner,
    );
    for (const path of ["/tickets", `/tickets/${member.id}`]) {
      const response = await application.app.fetch(
        new Request(
          new URL(`/api/public/projects/${project.id}${path}`, fixture.config.KANVIL_URL),
        ),
      );
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain(member.key);
      expect(body).not.toContain("epicId");
      expect(body).not.toContain(epic.id);
    }
  });

  it("serves the Epic operations and the ticket filter over HTTP", async () => {
    const workspace = await newWorkspace(),
      project = await newProject(workspace);
    const { key } = await fixture.auth.api.createApiKey({
      body: {
        userId: owner.id,
        name: "Epic HTTP",
        metadata: { projectIds: null },
        permissions: { kanvil: ["read", "write"] },
        expiresIn: 3600,
        rateLimitEnabled: false,
      },
    });
    const call = (method: string, path: string, body?: object) =>
      application.app.fetch(
        new Request(new URL(`/api/v1${path}`, fixture.config.KANVIL_URL), {
          method,
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          ...(body && { body: JSON.stringify(body) }),
        }),
      );
    const base = `/workspaces/${workspace.id}/epics`;
    await execute(
      "create_workspace_label",
      { workspaceId: workspace.id, name: "Web", color: "blue" },
      owner,
    );
    const created = await call("POST", base, { title: "Over HTTP", labels: ["Web"] });
    expect(created.status).toBe(200);
    const epic = z.object({ id: z.uuid(), version: z.number() }).parse(await created.json());
    const ticket = z.object({ id: z.uuid() }).parse(
      await (
        await call("POST", `/projects/${project.id}/tickets`, {
          title: "Member over HTTP",
          epicId: epic.id,
        })
      ).json(),
    );
    const stale = await call("PATCH", `${base}/${epic.id}`, {
      expectedVersion: epic.version + 5,
      title: "Late",
    });
    expect(stale.status).toBe(409);
    const list = z
      .object({
        items: z.array(
          z.object({ id: z.uuid(), openTickets: z.number(), labels: z.string().array() }),
        ),
      })
      .parse(await (await call("GET", base)).json());
    expect(list.items).toEqual([{ id: epic.id, openTickets: 1, labels: ["Web"] }]);
    const members = z
      .object({ items: z.array(z.object({ id: z.uuid() })), restrictedCount: z.number() })
      .parse(await (await call("GET", `${base}/${epic.id}/tickets`)).json());
    expect(members.items.map((row) => row.id)).toEqual([ticket.id]);
    const filtered = z
      .object({ total: z.number() })
      .parse(await (await call("GET", `/projects/${project.id}/tickets?epicId=${uuid()}`)).json());
    expect(filtered.total).toBe(0);
  });
});

it("keeps each ticket's Epic and starts an Epic without labels when upgrading", async () => {
  const projectId = uuid(),
    epicId = uuid();
  let fixture: Awaited<ReturnType<typeof createFixture>> | undefined;
  try {
    fixture = await createFixture({
      beforeMigrate: async (database) => {
        await migrateBefore(database, "0058_ticket_epics");
        const workspaceId = uuid();
        await database.pool.query(
          `INSERT INTO "user" (id, name, email, role) VALUES ('upgrader', 'Upgrader', 'upgrader@epics.test', 'user')`,
        );
        await database.pool.query(
          `INSERT INTO workspaces (id, slug, name) VALUES ($1, 'upgrade', 'Upgrade')`,
          [workspaceId],
        );
        await database.pool.query(
          `INSERT INTO projects (id, workspace_id, key, name) VALUES ($1, $2, 'UPG', 'Upgraded')`,
          [projectId, workspaceId],
        );
        await database.pool.query(
          `INSERT INTO epics (id, workspace_id, title, created_by) VALUES ($1, $2, 'Launch', 'upgrader')`,
          [epicId, workspaceId],
        );
        const stateId = uuid();
        await database.pool.query(
          `INSERT INTO workflow_states (id, project_id, slug, name, category, position)
            VALUES ($1, $2, 'todo', 'To do', 'todo', 0)`,
          [stateId, projectId],
        );
        await database.pool.query(
          `INSERT INTO tickets (project_id, key, number, title, status, state_id, epic_id, created_by) VALUES
            ($1, 'UPG-1', 1, 'Member', 'todo', $2, $3, 'upgrader'),
            ($1, 'UPG-2', 2, 'Outside', 'todo', $2, NULL, 'upgrader')`,
          [projectId, stateId, epicId],
        );
      },
    });
    const { rows } = await fixture.database.pool.query(
      `SELECT key, epic_id FROM tickets LEFT JOIN ticket_epics ON ticket_id = id ORDER BY number`,
    );
    expect(rows).toEqual([
      { key: "UPG-1", epic_id: epicId },
      { key: "UPG-2", epic_id: null },
    ]);
    expect((await fixture.database.pool.query(`SELECT labels FROM epics`)).rows).toEqual([
      { labels: [] },
    ]);
  } finally {
    await fixture?.close();
  }
});
