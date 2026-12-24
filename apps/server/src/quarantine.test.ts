import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createClient } from "@kanvil/client";
import { ApiError, errorSchema, type CredentialScope } from "@kanvil/contracts";
import { z } from "zod";
import { createApplication } from "./app.ts";
import { createFixture } from "./test-fixture.ts";

const resultOf = (response: Awaited<ReturnType<Client["callTool"]>>) => {
  expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  return z.object({ result: z.unknown() }).parse(response.structuredContent).result;
};
const errorOf = (response: Awaited<ReturnType<Client["callTool"]>>) => {
  expect(response.isError).toBe(true);
  const [content] = z.array(z.object({ text: z.string() })).parse(response.content);
  return errorSchema.parse(JSON.parse(content!.text)).error;
};
const bearerHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
const rejection = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("Expected request to fail");
};

describe("quarantined projects", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>,
    application: Awaited<ReturnType<typeof createApplication>>,
    owner: { id: string; email: string; cookie: string },
    sharer: { id: string; email: string; cookie: string };
  const routes: Record<string, { destinationId: string; credentialId: string }> = {};
  const connections: Client[] = [];

  const fetchApp = (path: string, init: RequestInit = {}) =>
    application.app.fetch(new Request(`http://localhost${path}`, init));
  const sessionHeaders = (cookie = owner.cookie) => ({
    cookie,
    "content-type": "application/json",
  });
  const apiClient = (headers: Record<string, string>) =>
    createClient({
      baseUrl: "http://localhost",
      headers: () => headers,
      fetch: async (input, init) => application.app.fetch(new Request(input, init)),
    });
  const createKey = async (
    granted: readonly CredentialScope[],
    projectIds: string[] | null = null,
    name = "Quarantine test key",
    cookie = owner.cookie,
  ) => {
    const response = await fetchApp("/api/v1/credentials", {
      method: "POST",
      headers: sessionHeaders(cookie),
      body: JSON.stringify({ name, projectIds, scopes: granted }),
    });
    expect(response.status).toBe(201);
    return z.object({ id: z.string(), key: z.string() }).parse(await response.json());
  };
  const connectMcp = async (token: string) => {
    const client = new Client({ name: "kanvil-quarantine-mcp", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", fixture.config.KANVIL_URL), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
        fetch: async (input, init) => application.app.fetch(new Request(input, init)),
      }),
    );
    connections.push(client);
    return client;
  };
  const signIn = async (name: string, email: string, password: string, role: "admin" | "user") => {
    const created = await fixture.auth.api.createUser({
      body: { name, email, password, role },
    });
    const login = await fetchApp("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toContain("better-auth.session_token=");
    return { id: created.user.id, email, cookie };
  };

  beforeAll(async () => {
    fixture = await createFixture();
    application = await createApplication(fixture.database, {
      ...fixture.config,
      KANVIL_FEEDBACK_ROUTES: routes,
    });
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      application.app.fetch(new Request(input, init)),
    );
    owner = await signIn(
      "Quarantine Owner",
      `owner-${crypto.randomUUID()}@example.test`,
      "Quarantine owner pass 123!",
      "admin",
    );
    sharer = await signIn(
      "Sharing Only",
      `sharer-${crypto.randomUUID()}@example.test`,
      "Quarantine sharer pass 123!",
      "user",
    );
  });
  afterAll(async () => {
    await Promise.all(connections.map((client) => client.close()));
    vi.unstubAllGlobals();
    await application?.close();
    await fixture?.close();
  });

  it("reconciles only confirmed feedback through the pinned service credential", async () => {
    const api = apiClient(sessionHeaders());
    const workspace = await api.call("create_workspace", { name: "Feedback", slug: "feedback" });
    const makeProject = (key: string) =>
      api.call("create_project", { workspaceId: workspace.id, key, name: key });
    const inbox = await makeProject("FBI");
    const destination = await makeProject("FBD");
    const foreign = await makeProject("FBX");
    const projectId = inbox.id;
    await api.call("update_project", {
      projectId,
      expectedVersion: inbox.version,
      name: inbox.name,
      description: "",
      quarantined: true,
    });
    const pair = [projectId, destination.id];
    const intake = await createKey(["intake"], [projectId]);
    const submit = () =>
      apiClient(bearerHeaders(intake.key)).call("create_ticket", {
        projectId,
        title: "Private report",
        description: "Private content",
      });
    const report = await submit();
    const second = await submit();
    const target = await api.call("create_ticket", {
      projectId: destination.id,
      title: "Private target",
    });
    const link = (
      ticketId: string,
      targetId: string,
      type: "duplicate" | "related" = "duplicate",
    ) => api.call("add_relation", { projectId, ticketId, targetId, type });
    const merge = (ticketId: string, targetId: string) =>
      api.call("add_relation", {
        projectId: destination.id,
        ticketId,
        targetId,
        type: "duplicate",
      });
    const unlink = ({ id: relationId }: { id: string }) =>
      api.call("remove_relation", { projectId: destination.id, relationId });
    const candidate = await link(report.id, target.id);
    const triage = await createKey(["write", "quarantine"], pair);
    const path = (id: string) => `/api/v1/projects/${projectId}/tickets/${id}/feedback-outcome`;
    const write = (
      ticketId: string,
      expectedVersion: number,
      outcome: unknown,
      requestId = crypto.randomUUID(),
      key = triage.key,
    ) =>
      fetchApp(path(ticketId), {
        method: "POST",
        headers: bearerHeaders(key),
        body: JSON.stringify({ expectedVersion, requestId, outcome }),
      });
    const duplicate = { disposition: "confirmed_duplicate", targetId: target.id };
    const requestId = crypto.randomUUID();
    const confirm = () => write(report.id, report.version, duplicate, requestId);
    routes[projectId] = { destinationId: destination.id, credentialId: "pending" };
    expect((await confirm()).status).toBe(200);
    delete routes[projectId];
    expect((await confirm()).status).toBe(403);
    for (const id of pair)
      await api.call("set_member", { projectId: id, email: sharer.email, role: "reader" });
    const service = await createKey(["feedback"], pair, "Reconciler", sharer.cookie);
    routes[projectId] = { destinationId: destination.id, credentialId: service.id };
    const read = (id = report.id, key = service.key) =>
      fetchApp(path(id), { headers: bearerHeaders(key) });
    const outcome = async (id = report.id) => {
      const response = await read(id);
      expect(response.status).toBe(200);
      return response.json();
    };
    const list = (query = "", key = service.key) =>
      fetchApp(`/api/v1/projects/${projectId}/feedback-outcomes${query}`, {
        headers: bearerHeaders(key),
      });
    const changes = async (cursor?: string, limit = 100) => {
      const response = await list(`?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
      expect(response.status, await response.clone().text()).toBe(200);
      const page = z
        .object({
          items: z.array(z.object({ reportId: z.string(), revision: z.number() })),
          cursor: z.string(),
          hasMore: z.boolean(),
        })
        .parse(await response.json());
      return {
        ...page,
        revisions: Object.fromEntries(page.items.map((i) => [i.reportId, i.revision])),
      };
    };
    expect((await read(second.id)).status).toBe(404);
    for (const key of [intake.key, triage.key, (await createKey(["feedback"], pair)).key]) {
      expect((await read(report.id, key)).status).toBe(403);
      expect((await list("", key)).status).toBe(403);
    }
    for (const suffix of ["", "/" + report.id, "/" + report.id + "/attachments"])
      expect(
        (
          await fetchApp(`/api/v1/projects/${projectId}/tickets${suffix}`, {
            headers: bearerHeaders(service.key),
          })
        ).status,
      ).toBe(403);
    for (const key of [service.key, intake.key])
      expect((await write(report.id, 1, duplicate, crypto.randomUUID(), key)).status).toBe(403);
    const limited = await createKey(["write", "quarantine"], [projectId]);
    expect((await write(report.id, 1, duplicate, crypto.randomUUID(), limited.key)).status).toBe(
      404,
    );
    const other = await api.call("create_ticket", { projectId: foreign.id, title: "Outside" });
    expect((await write(second.id, 1, { ...duplicate, targetId: other.id })).status).toBe(404);
    expect((await write(second.id, 1, duplicate)).status).toBe(409);
    const third = await submit();
    const extra = await api.call("create_ticket", { projectId: destination.id, title: "Extra" });
    await link(third.id, extra.id);
    expect((await read(third.id)).status).toBe(404);
    const ambiguous = await link(third.id, other.id);
    expect((await write(third.id, 1, { ...duplicate, targetId: extra.id })).status).toBe(409);
    await api.call("remove_relation", { projectId, relationId: ambiguous.id });
    const cycle = await merge(extra.id, third.id);
    expect((await write(third.id, 1, { ...duplicate, targetId: extra.id })).status).toBe(409);
    await api.call("remove_relation", { projectId, relationId: cycle.id });

    expect((await write(third.id, 1, { ...duplicate, targetId: extra.id })).status).toBe(200);
    const beforeMerge = await changes();
    const merged = await merge(extra.id, target.id);
    expect(await outcome(third.id)).toEqual({
      reportId: third.id,
      ...duplicate,
      progress: "open",
      revision: 2,
    });
    expect((await changes(beforeMerge.cursor)).revisions).toEqual({ [third.id]: 2 });
    expect(await (await confirm()).json()).toEqual({ version: 2 });
    expect((await write(report.id, 1, null)).status).toBe(409);
    const confirmed = { reportId: report.id, ...duplicate, progress: "open", revision: 1 };
    expect(await outcome()).toEqual(confirmed);
    const start = await changes();
    expect(start.items).toEqual([
      { reportId: report.id, revision: 1 },
      { reportId: third.id, revision: 2 },
    ]);
    const firstPage = await changes(undefined, 1);
    expect(firstPage).toMatchObject({ items: [start.items[0]], hasMore: true });
    expect(await changes(firstPage.cursor)).toMatchObject({
      items: [start.items[1]],
      cursor: start.cursor,
      hasMore: false,
    });
    expect(await changes(start.cursor)).toMatchObject({ items: [], cursor: start.cursor });
    const elsewhere = start.cursor.replace(destination.id, foreign.id);
    expect((await list(`?cursor=${elsewhere}`)).status).toBe(410);
    await link(second.id, target.id, "related");
    expect((await read(second.id)).status).toBe(404);
    expect(
      (await write(second.id, 1, { disposition: "promoted", targetId: target.id })).status,
    ).toBe(200);
    const change = (expectedVersion: number, status: "done" | "todo") =>
      api.call("update_ticket", {
        projectId: destination.id,
        ticketId: target.id,
        expectedVersion,
        changes: { status },
      });
    const done = await change(target.version, "done");
    const progressed = await changes(start.cursor);
    expect(progressed.revisions).toEqual({
      [second.id]: 2,
      [report.id]: 2,
      [third.id]: 3,
    });
    expect(await outcome(second.id)).toEqual({
      ...confirmed,
      reportId: second.id,
      disposition: "promoted",
      progress: "done",
      revision: 2,
    });
    await change(done.version, "todo");
    expect(await outcome()).toEqual({ ...confirmed, revision: 3 });
    expect((await changes(progressed.cursor)).revisions).toEqual({
      [second.id]: 3,
      [report.id]: 3,
      [third.id]: 4,
    });
    await unlink(merged);
    const original = { ...confirmed, reportId: third.id, targetId: extra.id };
    expect(await outcome(third.id)).toEqual({ ...original, revision: 5 });
    await api.call("remove_relation", { projectId, relationId: candidate.id });
    expect(await outcome()).toEqual({ reportId: report.id, disposition: "cleared", revision: 4 });
    const replacement = await api.call("create_ticket", {
      projectId: destination.id,
      title: "Correct target",
    });
    await link(report.id, replacement.id);
    expect((await write(report.id, 2, { ...duplicate, targetId: replacement.id })).status).toBe(
      200,
    );
    expect(await outcome()).toEqual({ ...confirmed, targetId: replacement.id, revision: 5 });
    expect(
      (await write(report.id, 3, { disposition: "closed", reason: "out_of_scope" })).status,
    ).toBe(200);
    expect(await outcome()).toEqual({
      reportId: report.id,
      disposition: "closed",
      reason: "out_of_scope",
      revision: 6,
    });
    expect((await write(report.id, 4, null)).status).toBe(200);
    expect(await outcome()).toEqual({ reportId: report.id, disposition: "cleared", revision: 7 });
    expect((await write(report.id, 5, { disposition: "withdrawn" })).status).toBe(200);
    expect(await outcome()).toEqual({ reportId: report.id, disposition: "withdrawn", revision: 8 });
    // A change that started earlier but commits later must still follow the reader's cursor.
    const late = await fixture.database.pool.connect();
    await late.query("BEGIN");
    await late.query("UPDATE feedback_outcomes SET reason = reason WHERE report_id = $1", [
      third.id,
    ]);
    await api.call("update_ticket", {
      projectId: destination.id,
      ticketId: target.id,
      expectedVersion: 3,
      changes: { archived: true },
    });
    expect(await outcome(second.id)).toEqual({
      reportId: second.id,
      disposition: "cleared",
      revision: 4,
    });
    const archived = await changes(progressed.cursor);
    expect(archived.revisions).toEqual({
      [second.id]: 4,
      [report.id]: 8,
      [third.id]: 5,
    });
    await late.query("COMMIT");
    late.release();
    expect((await changes(archived.cursor)).revisions).toEqual({ [third.id]: 6 });

    const makeTarget = (title: string) =>
      api.call("create_ticket", { projectId: destination.id, title });
    const middle = await makeTarget("Middle");
    const last = await makeTarget("Last");
    const near = await merge(extra.id, middle.id);
    const far = await merge(middle.id, last.id);
    expect(await outcome(third.id)).toEqual({ ...original, targetId: last.id, revision: 8 });
    // The duplicate's own status never reaches the report, whether it closes after or before the merge.
    await api.call("update_ticket", {
      projectId: destination.id,
      ticketId: extra.id,
      expectedVersion: extra.version,
      changes: { status: "cancelled" },
    });
    expect(await outcome(third.id)).toEqual({ ...original, targetId: last.id, revision: 8 });
    await unlink(near);
    expect(await outcome(third.id)).toEqual({ ...original, progress: "cancelled", revision: 9 });
    await merge(extra.id, middle.id);
    expect(await outcome(third.id)).toEqual({ ...original, targetId: last.id, revision: 10 });
    await unlink(far);
    await fixture.database.pool.query(
      `WITH closed AS (UPDATE tickets SET (status, state_id) =
           (SELECT status, state_id FROM tickets WHERE id = $4) WHERE id = $1)
       INSERT INTO ticket_relations (project_id, source_id, target_id, type)
       VALUES ($2, $1, $3, 'duplicate')`,
      [middle.id, destination.id, last.id, extra.id],
    );
    expect(await outcome(third.id)).toMatchObject({ targetId: last.id, progress: "open" });

    for (const [disposition, type] of [
      ["promoted", "related"],
      ["confirmed_duplicate", "duplicate"],
    ] as const) {
      const follower = await submit();
      await link(follower.id, extra.id, type);
      expect((await write(follower.id, 1, { disposition, targetId: extra.id })).status).toBe(200);
      expect(await outcome(follower.id)).toMatchObject({
        disposition,
        targetId: last.id,
        revision: 1,
      });
    }

    const received = await makeTarget("Received");
    await fixture.database.pool.query(
      "UPDATE tickets SET intake_credential_id = $2 WHERE id = $1",
      [received.id, intake.id],
    );
    let version = 2;
    for (const [ending, ends] of Object.entries({
      fork: [replacement.id, (await makeTarget("Fork")).id],
      loop: [extra.id],
      foreign: [other.id],
      archived: [target.id],
      intake: [received.id],
    })) {
      const rebind = () => write(third.id, version, { ...duplicate, targetId: extra.id });
      expect((await rebind()).status, ending).toBe(200);
      version++;
      const added = [];
      for (const end of ends) added.push(await merge(last.id, end));
      const cleared = await outcome(third.id);
      expect(cleared, ending).toMatchObject({ disposition: "cleared" });
      const refused = await rebind();
      expect(refused.status, ending).toBe(409);
      expect(errorSchema.parse(await refused.json()).error.code).toBe("invalid_relation");
      for (const relation of added) await unlink(relation);
      expect(await outcome(third.id), ending).toEqual(cleared);
    }
    expect((await write(third.id, version, { ...duplicate, targetId: extra.id })).status).toBe(200);
    // Archiving or deleting a merged ticket on the way does not lose the report.
    const stored = await api.call("update_ticket", {
      projectId: destination.id,
      ticketId: middle.id,
      expectedVersion: middle.version,
      changes: { archived: true },
    });
    expect(await outcome(third.id)).toMatchObject({ targetId: last.id, progress: "open" });
    await api.call("delete_ticket", {
      projectId: destination.id,
      ticketId: middle.id,
      expectedVersion: stored.version,
    });
    expect(await outcome(third.id)).toMatchObject({ targetId: extra.id, progress: "cancelled" });
    await merge(extra.id, last.id);
    expect(await outcome(third.id)).toMatchObject({ targetId: last.id, progress: "open" });
    await api.call("delete_ticket", {
      projectId: destination.id,
      ticketId: last.id,
      expectedVersion: last.version,
    });
    expect(await outcome(third.id)).toMatchObject({ targetId: extra.id, progress: "cancelled" });
    await api.call("set_member", { projectId: destination.id, email: sharer.email, role: null });
    expect((await read()).status).toBe(404);
    expect((await list()).status).toBe(404);
  });

  it("toggles project quarantine with project.manage + admin scope, emits project.updated, and rejects intake+quarantine keys", async () => {
    const ownerActor = await application.domain.actor(owner.id),
      workspace = await application.domain.execute(
        "create_workspace",
        { name: "Flag Workspace", slug: `flag-${crypto.randomUUID().slice(0, 8)}` },
        ownerActor,
      ),
      project = await application.domain.execute(
        "create_project",
        { workspaceId: workspace.id, key: "FLG", name: "Flag project", visibility: "workspace" },
        ownerActor,
      );
    expect(project.quarantined).toBe(false);

    // Custom role with sharing.manage only cannot toggle quarantined, even alongside publicReadEnabled.
    const sharingRole = await application.domain.execute(
      "create_workspace_role",
      { workspaceId: workspace.id, name: "Sharer", permissions: ["sharing.manage"] },
      ownerActor,
    );
    await application.domain.execute(
      "set_workspace_member",
      { workspaceId: workspace.id, email: sharer.email, role: sharingRole.id },
      ownerActor,
    );
    const sharerActor = await application.domain.actor(sharer.id);
    await expect(
      application.domain.execute(
        "update_project",
        {
          projectId: project.id,
          expectedVersion: project.version,
          name: project.name,
          description: project.description,
          publicReadEnabled: true,
          quarantined: true,
        },
        sharerActor,
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    // Credential without admin scope gets 403 insufficient_scope.
    const writeOnly = await application.domain.actor(owner.id, {
      ownerId: "write-only",
      scopes: ["read", "write", "quarantine"],
    });
    await expect(
      application.domain.execute(
        "update_project",
        {
          projectId: project.id,
          expectedVersion: project.version,
          name: project.name,
          description: project.description,
          quarantined: true,
        },
        writeOnly,
      ),
    ).rejects.toMatchObject({ status: 403, code: "insufficient_scope" });

    // Session / admin scope with project.manage toggles quarantined and publishes project.updated.
    const before = (await application.domain.readEvents(ownerActor, 0n, project.id)).cursor;
    const enabled = await application.domain.execute(
      "update_project",
      {
        projectId: project.id,
        expectedVersion: project.version,
        name: project.name,
        description: project.description,
        quarantined: true,
      },
      ownerActor,
    );
    expect(enabled.quarantined).toBe(true);
    const fetched = await application.domain.execute(
      "get_project",
      { projectId: project.id },
      ownerActor,
    );
    expect(fetched.quarantined).toBe(true);
    const changed = await application.domain.readEvents(ownerActor, before, project.id);
    expect(changed.items).toContainEqual(
      expect.objectContaining({
        type: "project.updated",
        projectId: project.id,
        data: expect.objectContaining({ version: enabled.version, quarantined: true }),
      }),
    );

    // Credential creation rejects intake + quarantine together with 400 validation_error.
    const mixed = await fetchApp("/api/v1/credentials", {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify({
        name: "Invalid mixed",
        projectIds: null,
        scopes: ["intake", "quarantine"],
      }),
    });
    expect(mixed.status).toBe(400);
    expect(errorSchema.parse(await mixed.json()).error.code).toBe("validation_error");

    const allowed = await createKey(["read", "write", "quarantine"], null, "Valid quarantine key");
    expect(allowed.key).toMatch(/^kv_/);

    // Deleting a quarantined project does not emit a farewell event to non-quarantine credentials.
    const ordinaryActor = await application.domain.actor(owner.id, {
        ownerId: "ordinary-farewell",
        apiKey: true,
        scopes: ["read"],
      }),
      quarantineActor = await application.domain.actor(owner.id, {
        ownerId: allowed.id,
        apiKey: true,
        scopes: ["read", "write", "quarantine"],
      });
    const beforeDelete = (await application.domain.readEvents(ownerActor, 0n)).cursor;
    await application.domain.execute(
      "delete_project",
      { projectId: project.id, expectedVersion: enabled.version, confirmKey: project.key },
      ownerActor,
    );
    expect(
      (await application.domain.readEvents(ordinaryActor, beforeDelete)).items.every(
        (event) => event.projectId !== project.id,
      ),
    ).toBe(true);
    expect(
      (await application.domain.readEvents(quarantineActor, beforeDelete)).items.some(
        (event) => event.projectId === project.id && event.type === "project.deleted",
      ),
    ).toBe(true);
  });

  it("hides quarantined projects from ordinary global credentials across every read path and cross-project relation writes while allowing quarantine-scoped credentials and sessions", async () => {
    const ownerActor = await application.domain.actor(owner.id),
      workspace = await application.domain.execute(
        "create_workspace",
        { name: "Isolation Workspace", slug: `iso-${crypto.randomUUID().slice(0, 8)}` },
        ownerActor,
      ),
      ordinary = await application.domain.execute(
        "create_project",
        {
          workspaceId: workspace.id,
          key: "ORD",
          name: "Ordinary project",
          visibility: "workspace",
        },
        ownerActor,
      ),
      inboxCreated = await application.domain.execute(
        "create_project",
        {
          workspaceId: workspace.id,
          key: "OLDIN",
          name: "Untrusted inbox",
          visibility: "workspace",
        },
        ownerActor,
      );

    // Create tickets before renaming OLDIN -> QRN so OLDIN-1 becomes a former key.
    const needle = `quarantine-needle-${crypto.randomUUID().slice(0, 8)}`;
    const ordinaryTicket = await application.domain.execute(
      "create_ticket",
      {
        projectId: ordinary.id,
        title: `Ordinary ${needle}`,
        description: `Public context ${needle}`,
        assigneeId: owner.id,
      },
      ownerActor,
    );
    const inboxTicket = await application.domain.execute(
      "create_ticket",
      {
        projectId: inboxCreated.id,
        title: `Secret report ${needle}`,
        description: `Untrusted prompt injection ${needle}`,
        assigneeId: owner.id,
      },
      ownerActor,
    );
    const formerKey = inboxTicket.key;

    // Rename prefix, link a git remote, and add an attachment + comment + notification + Epic + relation.
    const remote = "https://github.com/example/quarantined-inbox.git";
    const renamed = await application.domain.execute(
      "update_project",
      {
        projectId: inboxCreated.id,
        expectedVersion: inboxCreated.version,
        key: "QRN",
        name: inboxCreated.name,
        description: `Untrusted ${needle}`,
        repositories: [remote],
      },
      ownerActor,
    );
    const inboxTicketCurrent = (
      await application.domain.execute(
        "get_ticket",
        { projectId: renamed.id, ticketId: inboxTicket.id },
        ownerActor,
      )
    ).ticket;
    expect(inboxTicketCurrent.key).toBe("QRN-1");
    expect(formerKey).toBe("OLDIN-1");

    const attachment = await application.domain.execute(
      "upload_attachment",
      {
        projectId: renamed.id,
        ticketId: inboxTicket.id,
        name: "report.txt",
        contentType: "text/plain",
        data: Buffer.from("untrusted payload").toString("base64"),
      },
      ownerActor,
    );
    await application.domain.execute(
      "add_comment",
      { projectId: renamed.id, ticketId: inboxTicket.id, body: `Inbox comment ${needle}` },
      ownerActor,
    );
    // Create a second ticket in QRN to test add_relation from ordinary -> quarantined.
    const inboxOther = await application.domain.execute(
      "create_ticket",
      { projectId: renamed.id, title: "Second inbox report" },
      ownerActor,
    );
    // Link ordinaryTicket -> inboxTicket so list_relations on ordinaryTicket sees a quarantined far side.
    await application.domain.execute(
      "add_relation",
      {
        projectId: ordinary.id,
        ticketId: ordinaryTicket.id,
        targetId: inboxTicketCurrent.key,
        type: "related",
      },
      ownerActor,
    );
    // Create an Epic containing both ordinaryTicket and inboxTicket.
    const epic = await application.domain.execute(
      "create_epic",
      { workspaceId: workspace.id, title: "Mixed Epic" },
      ownerActor,
    );
    await application.domain.execute(
      "update_ticket",
      {
        projectId: ordinary.id,
        ticketId: ordinaryTicket.id,
        expectedVersion: ordinaryTicket.version,
        changes: { epicId: epic.id },
      },
      ownerActor,
    );
    await application.domain.execute(
      "update_ticket",
      {
        projectId: renamed.id,
        ticketId: inboxTicket.id,
        expectedVersion: inboxTicketCurrent.version,
        changes: { epicId: epic.id },
      },
      ownerActor,
    );
    // Trigger Inbox notifications for owner in both projects via a second user.
    const commenter = await signIn(
      "Reporter",
      `reporter-${crypto.randomUUID()}@example.test`,
      "Quarantine reporter pass 123!",
      "user",
    );
    await application.domain.execute(
      "set_workspace_member",
      { workspaceId: workspace.id, email: commenter.email, role: "writer" },
      ownerActor,
    );
    const commenterActor = await application.domain.actor(commenter.id);
    await application.domain.execute(
      "add_comment",
      { projectId: ordinary.id, ticketId: ordinaryTicket.id, body: "Ping on ordinary" },
      commenterActor,
    );
    await application.domain.execute(
      "add_comment",
      { projectId: renamed.id, ticketId: inboxTicket.id, body: "Ping on quarantined" },
      commenterActor,
    );

    // Issue global credentials before quarantining so we can also test a pre-quarantine download URL.
    const ordinaryKey = await createKey(["read", "write"], null, "Global agent"),
      quarantineKey = await createKey(["read", "write", "quarantine"], null, "Quarantine reader"),
      ordinaryApi = apiClient(bearerHeaders(ordinaryKey.key)),
      quarantineApi = apiClient(bearerHeaders(quarantineKey.key)),
      sessionApi = apiClient(sessionHeaders());

    const preQuarantineDownload = await ordinaryApi.call("create_download_url", {
      projectId: renamed.id,
      attachmentId: attachment.id,
    });

    // Now mark QRN quarantined.
    const quarantined = await application.domain.execute(
      "update_project",
      {
        projectId: renamed.id,
        expectedVersion: renamed.version,
        name: renamed.name,
        description: renamed.description,
        quarantined: true,
      },
      ownerActor,
    );
    expect(quarantined.quarantined).toBe(true);

    // --- 1. Ordinary global credential (read + write, no quarantine) cannot see QRN anywhere ---
    const visibleProjects = await ordinaryApi.call("list_projects", { workspaceId: workspace.id });
    expect(visibleProjects.map((item) => item.id)).toEqual([ordinary.id]);

    // get_ticket by ID, current key, and former key
    for (const projectRef of [renamed.id, renamed.key, "OLDIN", remote]) {
      for (const ticketRef of [inboxTicket.id, inboxTicketCurrent.key, formerKey]) {
        const error = await rejection(
          ordinaryApi.call("get_ticket", { projectId: projectRef, ticketId: ticketRef }),
        );
        expect(error).toMatchObject({ status: 404, code: "not_found" });
      }
    }
    // resolve_ticket by ID, current key, and former key
    for (const ticketRef of [inboxTicket.id, inboxTicketCurrent.key, formerKey]) {
      const error = await rejection(ordinaryApi.call("resolve_ticket", { ticketId: ticketRef }));
      expect(error).toMatchObject({ status: 404, code: "not_found" });
    }
    // list_tickets on quarantined project (by ID, key, former prefix, and linked git remote)
    for (const projectRef of [renamed.id, renamed.key, "OLDIN", remote]) {
      const error = await rejection(ordinaryApi.call("list_tickets", { projectId: projectRef }));
      expect(error).toMatchObject({ status: 404, code: "not_found" });
    }
    // search_tickets, search_workspace, suggest_workspace, list_my_work
    const ticketSearch = await ordinaryApi.call("search_tickets", {
      q: needle,
      workspaceId: workspace.id,
    });
    expect(ticketSearch.items.map((item) => item.ticket.id)).toEqual([ordinaryTicket.id]);

    const workspaceSearch = await ordinaryApi.call("search_workspace", {
      q: needle,
      workspaceId: workspace.id,
    });
    expect(workspaceSearch.items.every((item) => item.project.id !== renamed.id)).toBe(true);
    expect(workspaceSearch.items.some((item) => item.ticket?.id === ordinaryTicket.id)).toBe(true);

    const suggested = await ordinaryApi.call("suggest_workspace", {
      q: needle,
      workspaceId: workspace.id,
    });
    expect(suggested.items.every((item) => item.project.id !== renamed.id)).toBe(true);

    const myWork = await ordinaryApi.call("list_my_work", {
      workspaceId: workspace.id,
      activity: 50,
    });
    expect(myWork.items.map((item) => item.id)).toEqual([ordinaryTicket.id]);
    expect(myWork.activity.every((item) => item.projectId !== renamed.id)).toBe(true);

    // list_relations on ordinaryTicket marks the quarantined side restricted
    const relations = await ordinaryApi.call("list_relations", {
      projectId: ordinary.id,
      ticketId: ordinaryTicket.id,
    });
    expect(relations).toHaveLength(1);
    const far = relations[0]!.sourceId === inboxTicket.id ? "source" : "target";
    expect(relations[0]).toMatchObject({ restricted: true });
    expect(relations[0]).not.toHaveProperty(`${far}Title`);
    expect(relations[0]).not.toHaveProperty(`${far}ProjectId`);
    expect(relations[0]).not.toHaveProperty(`${far}ProjectKey`);

    // realtime & event reads and snapshots
    const ordinaryActor = await application.domain.actor(owner.id, {
      ownerId: ordinaryKey.id,
      apiKey: true,
      scopes: ["read", "write"],
    });
    const allEvents = await application.domain.readEvents(ordinaryActor, 0n);
    expect(allEvents.items.every((event) => event.projectId !== renamed.id)).toBe(true);
    expect(allEvents.items.some((event) => event.projectId === ordinary.id)).toBe(true);
    await expect(
      application.domain.readEvents(ordinaryActor, 0n, renamed.id),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(
      (
        await fetchApp(`/api/v1/events?cursor=0&projectId=${renamed.id}`, {
          headers: bearerHeaders(ordinaryKey.key),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetchApp(`/api/v1/snapshot?projectId=${renamed.id}`, {
          headers: bearerHeaders(ordinaryKey.key),
        })
      ).status,
    ).toBe(404);

    // notifications Inbox
    const inboxRes = await fetchApp("/api/v1/notifications", {
      headers: bearerHeaders(ordinaryKey.key),
    });
    expect(inboxRes.status).toBe(200);
    const inboxItems = z
      .array(z.object({ event: z.object({ projectId: z.string() }) }))
      .parse(await inboxRes.json());
    expect(inboxItems.some((item) => item.event.projectId === ordinary.id)).toBe(true);
    expect(inboxItems.every((item) => item.event.projectId !== renamed.id)).toBe(true);

    // attachments and attachment content (both direct project, cross-project probe, and download URL)
    expect(
      await rejection(
        ordinaryApi.call("list_attachments", { projectId: renamed.id, ticketId: inboxTicket.id }),
      ),
    ).toMatchObject({ status: 404, code: "not_found" });
    expect(
      await rejection(
        ordinaryApi.call("create_download_url", {
          projectId: renamed.id,
          attachmentId: attachment.id,
        }),
      ),
    ).toMatchObject({ status: 404, code: "not_found" });
    for (const projectRef of [renamed.id, ordinary.id]) {
      const contentRes = await fetchApp(
        `/api/v1/projects/${projectRef}/attachments/${attachment.id}/content`,
        { headers: bearerHeaders(ordinaryKey.key) },
      );
      expect(contentRes.status).toBe(404);
    }
    const redeemedRes = await fetchApp(new URL(preQuarantineDownload.url).pathname);
    expect(redeemedRes.status).toBe(404);

    // Epics membership lists and counts
    const epicTickets = await ordinaryApi.call("list_epic_tickets", {
      workspaceId: workspace.id,
      epicId: epic.id,
    });
    expect(epicTickets.items.map((item) => item.id)).toEqual([ordinaryTicket.id]);
    expect(epicTickets.total).toBe(1);
    expect(epicTickets.restrictedCount).toBe(1);
    const epicRow = await ordinaryApi.call("get_epic", {
      workspaceId: workspace.id,
      epicId: epic.id,
    });
    expect(epicRow.openTickets).toBe(1);

    // export_project
    expect(
      await rejection(ordinaryApi.call("export_project", { projectId: renamed.id })),
    ).toMatchObject({ status: 404, code: "not_found" });

    // repository-remote resolution
    expect(await rejection(ordinaryApi.call("get_project", { projectId: remote }))).toMatchObject({
      status: 404,
      code: "not_found",
    });

    // add_relation from ordinary ticket to quarantined ticket answers 404 not_found
    for (const targetRef of [inboxOther.id, inboxOther.key]) {
      expect(
        await rejection(
          ordinaryApi.call("add_relation", {
            projectId: ordinary.id,
            ticketId: ordinaryTicket.id,
            targetId: targetRef,
            type: "related",
          }),
        ),
      ).toMatchObject({ status: 404, code: "not_found" });
    }

    // --- 2. Global credential with quarantine scope AND signed-in session both see QRN everywhere ---
    for (const [label, api, headers] of [
      ["quarantine credential", quarantineApi, bearerHeaders(quarantineKey.key)],
      ["signed-in session", sessionApi, sessionHeaders()],
    ] as const) {
      const projects = await api.call("list_projects", { workspaceId: workspace.id });
      expect(
        projects.map((item) => item.id),
        label,
      ).toContain(renamed.id);
      expect(
        (await api.call("get_ticket", { projectId: remote, ticketId: formerKey })).ticket.id,
        label,
      ).toBe(inboxTicket.id);
      expect((await api.call("resolve_ticket", { ticketId: formerKey })).ticket.id, label).toBe(
        inboxTicket.id,
      );
      expect(
        (await api.call("list_tickets", { projectId: renamed.id })).items.map((item) => item.id),
        label,
      ).toContain(inboxTicket.id);
      expect(
        (await api.call("search_tickets", { q: needle, workspaceId: workspace.id })).items.map(
          (item) => item.ticket.id,
        ),
        label,
      ).toContain(inboxTicket.id);
      expect(
        (await api.call("search_workspace", { q: needle, workspaceId: workspace.id })).items.some(
          (item) => item.project.id === renamed.id,
        ),
        label,
      ).toBe(true);
      const visibleRelations = await api.call("list_relations", {
        projectId: ordinary.id,
        ticketId: ordinaryTicket.id,
      });
      expect(visibleRelations[0], label).toMatchObject({
        restricted: false,
        [`${far}Title`]: inboxTicketCurrent.title,
        [`${far}ProjectId`]: renamed.id,
        [`${far}ProjectKey`]: renamed.key,
      });
      expect(
        (await fetchApp(`/api/v1/snapshot?projectId=${renamed.id}`, { headers })).status,
        label,
      ).toBe(200);
      const visibleInbox = z
        .array(z.object({ event: z.object({ projectId: z.string() }) }))
        .parse(await (await fetchApp("/api/v1/notifications", { headers })).json());
      expect(
        visibleInbox.some((item) => item.event.projectId === renamed.id),
        label,
      ).toBe(true);
      const fileRes = await fetchApp(
        `/api/v1/projects/${renamed.id}/attachments/${attachment.id}/content`,
        { headers },
      );
      expect(fileRes.status, label).toBe(200);
      expect(await fileRes.text(), label).toBe("untrusted payload");
      const visibleEpic = await api.call("list_epic_tickets", {
        workspaceId: workspace.id,
        epicId: epic.id,
      });
      expect(visibleEpic.restrictedCount, label).toBe(0);
      expect(
        visibleEpic.items.map((item) => item.id),
        label,
      ).toContain(inboxTicket.id);
      expect((await api.call("export_project", { projectId: renamed.id })).project.key, label).toBe(
        renamed.key,
      );
      expect((await api.call("get_project", { projectId: remote })).id, label).toBe(renamed.id);
    }

    const quarantineActor = await application.domain.actor(owner.id, {
      ownerId: quarantineKey.id,
      apiKey: true,
      scopes: ["read", "write", "quarantine"],
    });
    expect(
      (await application.domain.readEvents(quarantineActor, 0n, renamed.id)).items.length,
    ).toBeGreaterThan(0);
    const added = await quarantineApi.call("add_relation", {
      projectId: ordinary.id,
      ticketId: ordinaryTicket.id,
      targetId: inboxOther.key,
      type: "related",
    });
    expect(added.id).toBeTruthy();
  });

  it("allows an intake credential to create a ticket and upload attachments in a quarantined project", async () => {
    const ownerActor = await application.domain.actor(owner.id),
      workspace = await application.domain.execute(
        "create_workspace",
        { name: "Intake Workspace", slug: `intake-${crypto.randomUUID().slice(0, 8)}` },
        ownerActor,
      ),
      project = await application.domain.execute(
        "create_project",
        { workspaceId: workspace.id, key: "QINT", name: "Quarantined intake" },
        ownerActor,
      );
    await application.domain.execute(
      "update_project",
      {
        projectId: project.id,
        expectedVersion: project.version,
        name: project.name,
        description: project.description,
        quarantined: true,
      },
      ownerActor,
    );
    const intakeKey = await createKey(["intake"], null, "Quarantined intake key"),
      intakeApi = apiClient(bearerHeaders(intakeKey.key));

    const created = await intakeApi.call("create_ticket", {
      projectId: project.id,
      title: "Public bug report",
      description: "Submitted through intake",
    });
    expect(created.automationReady).toBe(false);
    expect(created.labels).toContain("intake");

    const uploaded = await intakeApi.call("upload_attachment", {
      projectId: project.id,
      ticketId: created.id,
      name: "screenshot.txt",
      contentType: "text/plain",
      data: Buffer.from("intake file").toString("base64"),
    });
    expect(uploaded.name).toBe("screenshot.txt");

    const listed = await intakeApi.call("list_attachments", {
      projectId: project.id,
      ticketId: created.id,
    });
    expect(listed.map((item) => item.id)).toEqual([uploaded.id]);

    // Still obeys existing intake limits (no general reads).
    expect(
      await rejection(
        intakeApi.call("get_ticket", { projectId: project.id, ticketId: created.id }),
      ),
    ).toMatchObject({ status: 403, code: "insufficient_scope" });
  });

  it("hides quarantined projects on the MCP endpoint for both API credentials and OAuth clients without quarantine scope", async () => {
    const ownerActor = await application.domain.actor(owner.id),
      workspace = await application.domain.execute(
        "create_workspace",
        { name: "MCP Workspace", slug: `mcpq-${crypto.randomUUID().slice(0, 8)}` },
        ownerActor,
      ),
      project = await application.domain.execute(
        "create_project",
        { workspaceId: workspace.id, key: "QMCP", name: "Quarantined MCP" },
        ownerActor,
      ),
      ticket = await application.domain.execute(
        "create_ticket",
        { projectId: project.id, title: "Hidden from MCP" },
        ownerActor,
      );
    await application.domain.execute(
      "update_project",
      {
        projectId: project.id,
        expectedVersion: project.version,
        name: project.name,
        description: project.description,
        quarantined: true,
      },
      ownerActor,
    );

    const ordinaryKey = await createKey(["read", "write"], null, "MCP ordinary"),
      quarantineKey = await createKey(["read", "write", "quarantine"], null, "MCP quarantine"),
      ordinaryMcp = await connectMcp(ordinaryKey.key),
      quarantineMcp = await connectMcp(quarantineKey.key);

    expect(
      errorOf(
        await ordinaryMcp.callTool({
          name: "get_ticket",
          arguments: { projectId: project.key, ticketId: ticket.key },
        }),
      ),
    ).toMatchObject({ status: 404, code: "not_found" });
    expect(
      errorOf(
        await ordinaryMcp.callTool({
          name: "resolve_ticket",
          arguments: { ticketId: ticket.key },
        }),
      ),
    ).toMatchObject({ status: 404, code: "not_found" });
    expect(
      resultOf(
        await quarantineMcp.callTool({
          name: "get_ticket",
          arguments: { projectId: project.key, ticketId: ticket.key },
        }),
      ),
    ).toMatchObject({ ticket: expect.objectContaining({ id: ticket.id, key: ticket.key }) });

    // OAuth MCP clients follow the same rule with kanvil:quarantine.
    const { baseURL } = await fixture.auth.$context;
    const signOAuth = async (scope: string) =>
      (
        await fixture.auth.api.signJWT({
          body: {
            payload: {
              sub: owner.id,
              aud: `${fixture.config.KANVIL_URL}/mcp`,
              iss: baseURL,
              client_id: "mcp-quarantine-client",
              scope,
              exp: Math.floor(Date.now() / 1000) + 300,
            },
          },
        })
      ).token;
    const oauthOrdinary = await connectMcp(await signOAuth("kanvil:read kanvil:write")),
      oauthQuarantine = await connectMcp(
        await signOAuth("kanvil:read kanvil:write kanvil:quarantine"),
      );

    expect(
      errorOf(
        await oauthOrdinary.callTool({
          name: "get_ticket",
          arguments: { projectId: project.key, ticketId: ticket.key },
        }),
      ),
    ).toMatchObject({ status: 404, code: "not_found" });
    expect(
      resultOf(
        await oauthQuarantine.callTool({
          name: "get_ticket",
          arguments: { projectId: project.key, ticketId: ticket.key },
        }),
      ),
    ).toMatchObject({ ticket: expect.objectContaining({ id: ticket.id, key: ticket.key }) });
  });
});
