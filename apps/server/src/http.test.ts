import { createHash } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createClient } from "@kanvil/client";
import { z } from "zod";
import {
  ApiError,
  attachmentLimit,
  attachmentPath,
  attachmentSchema,
  errorSchema,
  operations,
  ticketSchema,
  timeEntrySchema,
  snapshotSchema,
  type ChangeEvent,
  type Operation,
} from "@kanvil/contracts";
import { createApplication } from "./app.ts";
import { createDatabase } from "./database.ts";
import { createAuth } from "./auth.ts";
import { createFixture } from "./test-fixture.ts";
import { startImportSources } from "./import-source-fixture.ts";

async function readSseUntil(reader: ReadableStreamDefaultReader<Uint8Array>, value: string) {
  let received = "";
  const decoder = new TextDecoder();
  while (!received.includes(value)) {
    const part = await reader.read();
    if (part.done) throw new Error("Stream ended before the expected event");
    received += decoder.decode(part.value, { stream: true });
    if (!received.includes(value) && /event:\s*error/.test(received)) throw new Error(received);
  }
  return received;
}

// Calls an operation the way an MCP agent does: its own tool if it is in the core, else a runner.
function mcpCall(mcp: Client, name: Operation, args: Record<string, unknown>) {
  const spec = operations[name];
  if (spec.mcp === "core") return mcp.callTool({ name, arguments: args });
  return mcp.callTool({
    name: spec.method === "GET" ? "read_operation" : "run_operation",
    arguments: { name, input: args },
  });
}
// Reads a rejected tool call's error envelope, and the same fields from a rejected HTTP call.
async function mcpRejection(mcp: Client, name: Operation, args: Record<string, unknown>) {
  const response = await mcpCall(mcp, name, args);
  expect(response.isError).toBe(true);
  expect(response.structuredContent).toBeUndefined();
  const [content] = z
    .array(z.object({ type: z.literal("text"), text: z.string() }))
    .parse(response.content);
  expect(content!.text, "the error content is the JSON error envelope").toMatch(/^\{/);
  return errorSchema.parse(JSON.parse(content!.text)).error;
}
function httpRejection(call: Promise<unknown>) {
  return call.then(
    () => expect.unreachable("The HTTP call should fail"),
    (error: unknown) => {
      if (!(error instanceof ApiError)) throw error;
      return {
        status: error.status,
        code: error.code,
        message: error.message,
        details: error.details,
      };
    },
  );
}
// The status and stable error code of a rejected raw response.
const failure = async (response: Response) => ({
  status: response.status,
  code: errorSchema.parse(await response.json()).error.code,
});

describe("HTTP, realtime, and MCP", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>,
    application: Awaited<ReturnType<typeof createApplication>>,
    cookie: string;
  const url = (path: string) => `${fixture.config.KANVIL_URL}${path}`;
  const request = (path: string, init?: RequestInit) =>
    application.app.fetch(new Request(new URL(path, fixture.config.KANVIL_URL), init));
  const sessionHeaders = () => ({
    Cookie: cookie,
    Origin: fixture.config.KANVIL_URL,
    "Content-Type": "application/json",
  });
  beforeAll(async () => {
    fixture = await createFixture();
    application = await createApplication(fixture.database, fixture.config);
    const input = {
      email: "owner@example.test",
      name: "Instance owner",
      password: "Isolated HTTP password 42!",
      token: fixture.config.KANVIL_SETUP_TOKEN,
    };
    const setup = await request("/api/v1/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fixture.config.KANVIL_URL },
      body: JSON.stringify(input),
    });
    expect(setup.status).toBe(201);
    const login = await request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fixture.config.KANVIL_URL },
      body: JSON.stringify({ email: input.email, password: input.password }),
    });
    expect(login.status).toBe(200);
    cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    await application.close();
  });
  // Keep process-local state, including request budgets, isolated between unrelated cases.
  beforeEach(async () => {
    application = await createApplication(fixture.database, fixture.config);
  });
  afterEach(async () => {
    await application?.close();
  });
  afterAll(async () => {
    await fixture?.close();
  });
  const client = (key?: string) =>
    createClient({
      baseUrl: fixture.config.KANVIL_URL,
      headers: key ? () => ({ Authorization: `Bearer ${key}` }) : sessionHeaders,
      fetch: async (input, init) => application.app.fetch(new Request(input, init)),
    });
  const mcpClient = async (key: string) => {
    const mcp = new Client({ name: "kanvil-error-test", version: "1.0.0" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(url("/mcp")), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
        fetch: async (input, init) => application.app.fetch(new Request(input, init)),
      }),
    );
    return mcp;
  };
  const listedProjects = async (query = "") =>
    z
      .array(z.object({ id: z.string() }))
      .parse(
        await (await request(`/api/v1/projects${query}`, { headers: sessionHeaders() })).json(),
      )
      .map((row) => row.id);
  const newProject = () =>
    client().call("create_project", {
      key: `H${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      name: "HTTP project",
    });
  async function credential(
    projectId: string | null,
    permissions: string[] = ["read", "write", "claim"],
  ) {
    const response = await request("/api/v1/credentials", {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify({
        name: "Test consumer",
        projectIds: projectId === null ? null : [projectId],
        scopes: permissions,
      }),
    });
    expect(response.status).toBe(201);
    return z.object({ id: z.string(), key: z.string() }).parse(await response.json());
  }
  it("closes setup after the first owner and rejects cross-origin writes", async () => {
    expect(
      (
        await request("/api/v1/setup", {
          method: "POST",
          headers: sessionHeaders(),
          body: JSON.stringify({
            token: fixture.config.KANVIL_SETUP_TOKEN,
            email: "other@example.test",
            name: "Other",
            password: "Isolated HTTP password 42!",
          }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request("/api/v1/projects", {
          method: "POST",
          headers: { ...sessionHeaders(), Origin: "https://untrusted.example.test" },
          body: JSON.stringify({ key: "BAD", name: "Blocked" }),
        })
      ).status,
    ).toBe(403);
    expect((await request("/api/v1/projects")).status).toBe(401);
  });
  it("serves typed ticket operations and schemas without permitting forged fields", async () => {
    const project = await newProject(),
      api = client();
    const created = await api.call("create_ticket", {
      projectId: project.id,
      title: "The complete title stays readable and searchable",
    });
    const listed = await api.call("list_tickets", { projectId: project.id, q: "readable" });
    expect(listed.items[0]?.id).toBe(created.id);
    expect(await api.call("list_ticket_labels", { projectId: project.id })).toEqual([]);
    const dependency = await api.call("create_ticket", {
      projectId: project.id,
      title: "Prerequisite",
      labels: ["backend"],
    });
    expect(await api.call("list_ticket_labels", { projectId: project.id })).toEqual([
      { name: "backend", count: 1 },
    ]);
    const relation = await api.call("add_relation", {
      projectId: project.id,
      ticketId: created.id,
      targetId: dependency.id,
      type: "blocks",
      direction: "incoming",
    });
    expect(relation.sourceId).toBe(dependency.id);
    expect(relation.targetId).toBe(created.id);
    expect(
      (
        await request(`/api/v1/projects/${project.id}/tickets`, {
          method: "POST",
          headers: sessionHeaders(),
          body: JSON.stringify({ title: "Forged", createdBy: "another-user" }),
        })
      ).status,
    ).toBe(400);
    const document = z
      .object({ paths: z.record(z.string(), z.unknown()) })
      .parse(await (await request("/api/openapi.json")).json());
    expect(document.paths["/api/v1/projects/{projectId}/tickets"]).toMatchObject({
      post: {
        requestBody: {
          content: {
            "application/json": { schema: { properties: { blockedBy: { maxItems: 200 } } } },
          },
        },
      },
    });
    const work = await request(`/api/v1/my-work?workspaceId=${project.workspaceId}&activity=5`, {
      headers: sessionHeaders(),
    });
    expect(work.status).toBe(200);
    expect(z.object({ total: z.number() }).parse(await work.json()).total).toBe(0);
    expect(document.paths["/api/v1/my-work"]).toBeDefined();
  });
  it("duplicates a ticket over HTTP and refuses read-only credentials", async () => {
    const project = await newProject();
    const original = await client().call("create_ticket", {
      projectId: project.id,
      title: "Copied over HTTP",
    });
    const path = `/api/v1/projects/${project.id}/tickets/${original.key}/duplicate`;
    const response = await request(path, { method: "POST", headers: sessionHeaders(), body: "{}" });
    expect(response.status).toBe(200);
    expect(ticketSchema.parse(await response.json())).toMatchObject({
      title: "Copied over HTTP (copy)",
      key: `${project.key}-2`,
    });
    const token = await credential(project.id, ["read"]);
    expect(
      (
        await request(path, {
          method: "POST",
          headers: { Authorization: `Bearer ${token.key}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
  });
  it("moves a ticket next to a neighbor and lists the manual order over HTTP", async () => {
    const project = await newProject(),
      api = client(),
      [first, second, third] = [
        await api.call("create_ticket", { projectId: project.id, title: "First" }),
        await api.call("create_ticket", { projectId: project.id, title: "Second" }),
        await api.call("create_ticket", { projectId: project.id, title: "Third" }),
      ];
    const moved = await request(`/api/v1/projects/${project.id}/tickets/${third.key}/move`, {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify({ expectedVersion: third.version, before: first.id }),
    });
    expect(moved.status).toBe(200);
    expect(ticketSchema.parse(await moved.json()).version).toBe(third.version + 1);
    const listed = await request(`/api/v1/projects/${project.id}/tickets?sort=manual`, {
      headers: sessionHeaders(),
    });
    expect(listed.status).toBe(200);
    expect(
      z
        .object({ items: z.array(z.object({ key: z.string() })) })
        .parse(await listed.json())
        .items.map((item) => item.key),
    ).toEqual([third.key, first.key, second.key]);
  });
  it("defines typed custom fields and validates, stores, and filters ticket values over HTTP", async () => {
    const project = await newProject();
    const post = (path: string, body: unknown) =>
      request(`/api/v1/projects/${project.id}${path}`, {
        method: "POST",
        headers: sessionHeaders(),
        body: JSON.stringify(body),
      });
    const defined = await post("/custom-fields", {
      name: "Severity",
      type: "select",
      options: [{ name: "High" }, { name: "Low" }],
      required: true,
    });
    expect(defined.status).toBe(200);
    const field = z
      .object({ id: z.string(), options: z.array(z.object({ id: z.string() })) })
      .parse(await defined.json());
    const [high, low] = field.options;
    const missing = await post("/tickets", { title: "No severity" });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({
      error: { code: "validation_error", details: [{ path: `customFields.${field.id}` }] },
    });
    expect(
      (await post("/tickets", { title: "Wrong type", customFields: { [field.id]: 3 } })).status,
    ).toBe(400);
    const created = await post("/tickets", {
      title: "Severe",
      customFields: { [field.id]: high?.id },
    });
    expect(created.status).toBe(200);
    const ticket = ticketSchema.parse(await created.json());
    expect(ticket.customFields).toEqual({ [field.id]: high?.id });
    const matching = async (option: string | undefined) =>
      z
        .object({ items: z.array(ticketSchema) })
        .parse(
          await (
            await request(
              `/api/v1/projects/${project.id}/tickets?customField=${field.id}:${option}`,
              { headers: sessionHeaders() },
            )
          ).json(),
        )
        .items.map((item) => item.id);
    expect(await matching(high?.id)).toEqual([ticket.id]);
    expect(await matching(low?.id)).toEqual([]);
  });
  it("moves a ticket to another project over HTTP while old keys, prefixes, and files resolve", async () => {
    const [source, destination] = [await newProject(), await newProject()],
      api = client(),
      ticket = await api.call("create_ticket", { projectId: source.id, title: "Relocated" }),
      uploaded = await api.call("upload_attachment", {
        projectId: source.id,
        ticketId: ticket.id,
        name: "diagram.bin",
        data: Buffer.from([1, 2, 3]).toString("base64"),
      }),
      embedded = `/api/v1/projects/${source.id}/attachments/${uploaded.id}/content`,
      bound = await credential(source.id);
    const moved = await request(`/api/v1/projects/${source.key}/tickets/${ticket.key}/relocate`, {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify({
        expectedVersion: ticket.version,
        destinationProjectId: destination.id,
      }),
    });
    expect(moved.status).toBe(200);
    const relocated = ticketSchema.parse(await moved.json());
    expect(relocated).toMatchObject({ id: ticket.id, key: `${destination.key}-1` });
    // A file embedded in the description before the move still loads from its old address.
    const content = await request(embedded, { headers: sessionHeaders() });
    expect(content.status).toBe(200);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
    const resolved = await request(`/api/v1/tickets/resolve?ticketId=${ticket.key}`, {
      headers: sessionHeaders(),
    });
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({
      ticket: { id: ticket.id, key: relocated.key },
      project: { id: destination.id },
    });
    // A key bound to the source neither follows the ticket nor its file.
    const asBound = { Authorization: `Bearer ${bound.key}` };
    expect(
      (await request(`/api/v1/tickets/resolve?ticketId=${ticket.key}`, { headers: asBound }))
        .status,
    ).toBe(404);
    expect((await request(embedded, { headers: asBound })).status).toBe(404);
    const renamed = await api.call("update_project", {
      projectId: destination.id,
      expectedVersion: destination.version,
      name: destination.name,
      description: destination.description,
      key: `R${destination.key.slice(1)}`,
    });
    const byOldPrefix = await request(
      `/api/v1/projects/${destination.key}/tickets/${relocated.key}`,
      { headers: sessionHeaders() },
    );
    expect(byOldPrefix.status).toBe(200);
    expect(await byOldPrefix.json()).toMatchObject({
      ticket: { id: ticket.id, key: `${renamed.key}-1` },
    });
  });
  it("names a project by its git remote in a URL path, a query, and an MCP tool call", async () => {
    const api = client(),
      project = await newProject(),
      name = crypto.randomUUID(),
      linked = await api.call("update_project", {
        projectId: project.id,
        expectedVersion: project.version,
        name: project.name,
        description: "",
        repositories: [`git@github.com:acme/${name}.git`],
      }),
      remote = `https://github.com/Acme/${name}.git`;
    expect(linked.repositories).toEqual([`github.com/acme/${name}`]);
    const byPath = await request(`/api/v1/projects/${encodeURIComponent(remote)}`, {
      headers: sessionHeaders(),
    });
    expect(byPath.status).toBe(200);
    expect(await byPath.json()).toMatchObject({ id: project.id });
    expect((await api.call("get_project", { projectId: remote })).id).toBe(project.id);
    const ticket = await api.call("create_ticket", { projectId: remote, title: "By remote" });
    expect(ticket.projectId).toBe(project.id);
    const snapshot = await request(`/api/v1/snapshot?projectId=${encodeURIComponent(remote)}`, {
      headers: sessionHeaders(),
    });
    expect(snapshot.status).toBe(200);
    const { key } = await credential(project.id),
      mcp = await mcpClient(key);
    try {
      const result = await mcp.callTool({
        name: "get_ticket",
        arguments: { projectId: remote, ticketId: ticket.id },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ result: { ticket: { id: ticket.id } } });
    } finally {
      await mcp.close();
    }
  });

  it("evaluates repeated filter parameters over HTTP", async () => {
    const project = await newProject(),
      api = client(),
      token = `h${crypto.randomUUID().slice(0, 8)}`;
    for (const status of ["todo", "in_progress", "done"] as const)
      await api.call("create_ticket", {
        projectId: project.id,
        title: `${token} ${status}`,
        status,
      });
    const total = async (query: string) => {
      const response = await request(`/api/v1/projects/${project.id}/tickets?${query}`, {
        headers: sessionHeaders(),
      });
      return response.ok
        ? z.object({ total: z.number() }).parse(await response.json()).total
        : response.status;
    };
    expect(await total("status=todo&status=in_progress")).toBe(2);
    expect(await total("status=todo")).toBe(1);
    expect(await total("statusNot=done")).toBe(2);
    expect(await total("status=todo&statusNot=todo")).toBe(400);
    expect(
      (await api.call("list_tickets", { projectId: project.id, status: ["todo", "done"] })).total,
    ).toBe(2);
  });
  it("serves workspace search over HTTP with the shared filters", async () => {
    const project = await newProject(),
      api = client(),
      token = `w${crypto.randomUUID().slice(0, 8)}`;
    for (const status of ["todo", "in_progress", "done"] as const)
      await api.call("create_ticket", {
        projectId: project.id,
        title: `${token} ${status}`,
        status,
      });
    const search = await request(
      `/api/v1/search?q=${token}&workspaceId=${project.workspaceId}&statusNot=done`,
      { headers: sessionHeaders() },
    );
    expect(search.status).toBe(200);
    expect(
      z
        .object({ total: z.number(), counts: z.record(z.string(), z.number()) })
        .parse(await search.json()),
    ).toMatchObject({ total: 2, counts: { ticket: 2 } });
    expect((await api.call("search_workspace", { q: token, type: "ticket" })).total).toBe(3);
  });
  it("enforces project and operation scopes on credentials and allows revocation", async () => {
    const project = await newProject(),
      other = await newProject(),
      token = await credential(project.id, ["read"]);
    const headers = { Authorization: `Bearer ${token.key}`, "Content-Type": "application/json" };
    expect((await request(`/api/v1/projects/${project.id}/tickets`, { headers })).status).toBe(200);
    expect((await request(`/api/v1/projects/${other.id}/tickets`, { headers })).status).toBe(404);
    expect(
      (
        await request(`/api/v1/projects/${project.id}/tickets`, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Forbidden" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request("/api/auth/api-key/create", {
          method: "POST",
          headers: sessionHeaders(),
          body: "{}",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(`/api/v1/credentials/${token.id}`, {
          method: "DELETE",
          headers: sessionHeaders(),
        })
      ).status,
    ).toBe(200);
    expect((await request(`/api/v1/projects/${project.id}/tickets`, { headers })).status).toBe(401);
  });
  it("rejects intake credentials combined with another scope", async () => {
    const project = await newProject();
    for (const scope of ["read", "write", "claim", "admin", "quarantine"]) {
      const response = await request("/api/v1/credentials", {
        method: "POST",
        headers: sessionHeaders(),
        body: JSON.stringify({
          name: "Mixed intake",
          projectIds: [project.id],
          scopes: ["intake", scope],
        }),
      });
      expect(response.status).toBe(400);
      expect(errorSchema.parse(await response.json()).error.code).toBe("validation_error");
    }
  });
  it.each([false, true])("quarantines create-only intake tickets over MCP=%s", async (mcp) => {
    const project = await newProject(),
      other = await newProject(),
      human = client(),
      token = await credential(project.id, ["intake"]),
      api = client(token.key),
      sdk = await mcpClient(token.key);
    try {
      const trustedInput = {
        projectId: project.id,
        title: "Parent",
        requestId: crypto.randomUUID(),
      };
      const parent = await human.call("create_ticket", trustedInput);
      const replayError = mcp
        ? await mcpRejection(sdk, "create_ticket", trustedInput)
        : await httpRejection(api.call("create_ticket", trustedInput));
      expect(replayError).toMatchObject({ status: 409, code: "idempotency_conflict" });
      const field = await human.call("create_custom_field", {
        projectId: project.id,
        name: "Required default",
        type: "text",
        required: true,
        defaultValue: "trusted default",
      });
      await human.call("create_custom_field", {
        projectId: project.id,
        name: "Required without default",
        type: "text",
        required: true,
      });
      const state = (await human.call("list_workflow_states", { projectId: project.id })).find(
        (candidate) => candidate.category === "done",
      )!;
      const upload = await human.call("stage_upload", {
        projectId: project.id,
        name: "intake.txt",
        data: btoa("untrusted"),
      });
      const input = {
        projectId: project.id,
        requestId: crypto.randomUUID(),
        title: "Untrusted report",
        description: "User supplied text",
        acceptanceCriteria: "Human triage",
        difficulty: "med" as const,
        kind: "bug" as const,
        priority: "high" as const,
        labels: ["bug"],
        scopes: ["server"],
        automationReady: true,
        holdReason: null,
        status: "done" as const,
        stateId: state.id,
        assigneeId: "not-a-member",
        parentId: parent.id,
        archived: true,
        dueAt: "2030-01-02T00:00:00.000Z",
        startAt: "2030-01-01T00:00:00.000Z",
        customFields: { [field.id]: "untrusted" },
        uploads: [upload.id],
        blockedBy: [parent.id],
      };
      const create = async (args: typeof input) => {
        if (!mcp) return api.call("create_ticket", args);
        const result = await sdk.callTool({ name: "create_ticket", arguments: args });
        expect(result.isError).not.toBe(true);
        const { id } = z
          .object({ result: z.object({ id: z.string() }) })
          .parse(result.structuredContent).result;
        return (await human.call("get_ticket", { projectId: project.id, ticketId: id })).ticket;
      };
      const created = await create(input);
      expect(created).toMatchObject({
        title: input.title,
        description: input.description,
        kind: "bug",
        priority: "high",
        labels: ["bug", "intake"],
        scopes: ["server"],
        automationReady: false,
        holdReason: "Untrusted intake: human triage required",
        status: "todo",
        assigneeId: null,
        parentId: null,
        archived: false,
        dueAt: null,
        startAt: null,
        customFields: {},
      });
      expect(created.stateId).not.toBe(state.id);
      // Intake cannot write relationships, not even through creation.
      expect(
        await human.call("list_relations", { projectId: project.id, ticketId: created.id }),
      ).toEqual([]);
      expect(await create(input)).toEqual(created);
      expect((await human.call("list_tickets", { projectId: project.id })).total).toBe(2);
      const fullLabels = Array.from({ length: 30 }, (_, index) => `label-${index}`);
      await expect(
        api.call("create_ticket", {
          projectId: project.id,
          title: "Too many intake labels",
          labels: fullLabels,
        }),
      ).rejects.toMatchObject({ status: 400, code: "validation_error" });
      const labeled = await api.call("create_ticket", {
        projectId: project.id,
        title: "Existing intake label",
        labels: [...fullLabels.slice(0, 29), "intake"],
      });
      expect(labeled.labels).toHaveLength(30);
      expect(labeled.labels.filter((label) => label === "intake")).toHaveLength(1);
      expect(
        (await human.call("get_ticket", { projectId: project.id, ticketId: created.id })).ticket,
      ).toEqual(created);
      expect(
        await human.call("list_attachments", { projectId: project.id, ticketId: created.id }),
      ).toEqual([]);
      expect(
        (await request(attachmentPath(project.id, upload.id), { headers: sessionHeaders() }))
          .status,
      ).toBe(200);
      expect(
        (await human.call("list_eligible_tickets", { projectId: project.id })).items.filter(
          (row) => row.readiness.ready,
        ),
      ).toEqual([]);
      const ticket = { projectId: project.id, ticketId: created.id },
        versioned = { ...ticket, expectedVersion: created.version };
      const denied = [
        ["get_ticket", ticket],
        ["list_tickets", { projectId: project.id }],
        ["search_tickets", { q: "report" }],
        ["update_ticket", { ...versioned, changes: { automationReady: true } }],
        ["delete_ticket", versioned],
        ["relocate_ticket", { ...versioned, destinationProjectId: other.id }],
        ["add_comment", { ...ticket, body: "Intake comment" }],
        ["stage_upload", { projectId: project.id, name: "intake.txt", data: btoa("untrusted") }],
      ] as const;
      for (const [name, args] of denied) {
        const error = mcp
          ? await mcpRejection(sdk, name, args)
          : await httpRejection(api.call(name, args));
        expect(error, name).toMatchObject({ status: 403, code: "insufficient_scope" });
      }
      const headers = { Authorization: `Bearer ${token.key}` };
      for (const path of [
        "/api/v1/snapshot",
        "/api/v1/events",
        "/api/v1/me",
        "/api/v1/notifications/preferences",
        attachmentPath(project.id, upload.id),
      ]) {
        const response = await request(path, { headers });
        expect(response.status, path).toBe(403);
        expect(errorSchema.parse(await response.json()).error.code).toBe("insufficient_scope");
      }
      const foreign = { ...input, projectId: other.id, requestId: crypto.randomUUID() };
      const error = mcp
        ? await mcpRejection(sdk, "create_ticket", foreign)
        : await httpRejection(api.call("create_ticket", foreign));
      expect(error.status).toBe(404);
      const triaged = await human.call("update_ticket", {
        ...versioned,
        changes: { automationReady: true, holdReason: null },
      });
      expect(triaged.automationReady).toBe(true);
      expect(
        (await human.call("list_eligible_tickets", { projectId: project.id })).items
          .filter((row) => row.readiness.ready)
          .map((row) => row.ticket.id),
      ).toEqual([created.id]);
    } finally {
      await sdk.close();
    }
  });
  it("returns a current delivery receipt only to the submitting intake key while held", async () => {
    const project = await newProject(),
      other = await newProject(),
      human = client();
    const token = await credential(null, ["intake"]),
      api = client(token.key);
    const report = { projectId: project.id, title: "Web image", description: "Photos 📷" };
    const created = await api.call("create_ticket", report);
    const ticket = { projectId: project.id, ticketId: created.id };
    const receipt = (id: string, projectId = project.id, key = token.key) =>
      request(`/api/v1/projects/${projectId}/tickets/${id}/intake-receipt`, {
        headers: { Authorization: `Bearer ${key}` },
      });
    const verify = async (description: string) => {
      const response = await receipt(created.id);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        id: created.id,
        projectId: project.id,
        key: created.key,
        descriptionSha256: createHash("sha256").update(description).digest("hex"),
      });
    };
    await verify(report.description);
    const changed = await human.call("update_ticket", {
      ...ticket,
      expectedVersion: created.version,
      changes: { description: "Updated report" },
    });
    await verify("Updated report");
    const hidden = async (...args: Parameters<typeof receipt>) =>
      expect(await failure(await receipt(...args))).toEqual({ status: 404, code: "not_found" });
    await hidden(created.id, project.id, (await credential(null, ["intake"])).key);
    await hidden((await human.call("create_ticket", report)).id);
    await hidden(crypto.randomUUID());
    await hidden(created.id, other.id);
    await human.call("update_ticket", {
      ...ticket,
      expectedVersion: changed.version,
      changes: { holdReason: null },
    });
    await hidden(created.id);
    const archived = await api.call("create_ticket", report);
    await human.call("update_ticket", {
      projectId: project.id,
      ticketId: archived.id,
      expectedVersion: archived.version,
      changes: { archived: true },
    });
    await hidden(archived.id);
    const relocated = await api.call("create_ticket", report);
    const moved = await human.call("relocate_ticket", {
      projectId: project.id,
      ticketId: relocated.id,
      expectedVersion: relocated.version,
      destinationProjectId: other.id,
    });
    await hidden(moved.id, other.id);
    const deleted = await api.call("create_ticket", report);
    await human.call("delete_ticket", {
      projectId: project.id,
      ticketId: deleted.id,
      expectedVersion: deleted.version,
    });
    await hidden(deleted.id);
  });
  it.each([false, true])(
    "lets an intake key attach files only to its own quarantined tickets over MCP=%s",
    async (mcp) => {
      const project = await newProject(),
        human = client(),
        token = await credential(project.id, ["intake"]),
        otherToken = await credential(project.id, ["intake"]),
        api = client(token.key),
        sdk = await mcpClient(token.key),
        attachmentCap = 10;
      try {
        type Upload = { projectId: string; ticketId: string; name: string; data: string };
        type Ticket = { projectId: string; ticketId: string };
        const tool = async (name: Operation, args: Upload | Ticket) => {
          const result = await mcpCall(sdk, name, args);
          expect(result.isError, name).not.toBe(true);
          return z.object({ result: z.unknown() }).parse(result.structuredContent).result;
        };
        const attach = async (args: Upload) =>
          mcp
            ? attachmentSchema.parse(await tool("upload_attachment", args))
            : api.call("upload_attachment", args);
        const list = async (args: Ticket) =>
          mcp
            ? z.array(attachmentSchema).parse(await tool("list_attachments", args))
            : api.call("list_attachments", args);
        const refused = (args: Upload | Ticket) =>
          "data" in args
            ? mcp
              ? mcpRejection(sdk, "upload_attachment", args)
              : httpRejection(attach(args))
            : mcp
              ? mcpRejection(sdk, "list_attachments", args)
              : httpRejection(list(args));
        const created = await api.call("create_ticket", {
          projectId: project.id,
          title: "Report with screenshot",
        });
        const ticket = { projectId: project.id, ticketId: created.id },
          upload = (name: string) => ({ ...ticket, name, data: btoa(`bytes of ${name}`) });
        const first = await attach(upload("shot.png"));
        expect(first).toMatchObject({ ticketId: created.id, name: "shot.png" });
        expect(await list(ticket)).toEqual([first]);
        const content = await request(attachmentPath(project.id, first.id), {
          headers: sessionHeaders(),
        });
        expect(content.status).toBe(200);
        expect(await content.text()).toBe("bytes of shot.png");
        const elsewhere = [
          await human.call("create_ticket", { projectId: project.id, title: "Human ticket" }),
          await client(otherToken.key).call("create_ticket", {
            projectId: project.id,
            title: "Another intake key",
          }),
        ];
        for (const other of elsewhere) {
          const args = { projectId: project.id, ticketId: other.id };
          for (const input of [{ ...args, name: "probe.txt", data: btoa("probe") }, args])
            expect(await refused(input), other.title).toMatchObject({
              status: 404,
              code: "not_found",
            });
        }
        for (let index = 2; index <= attachmentCap; index++)
          await attach(upload(`shot-${index}.png`));
        expect(await refused(upload("one-too-many.png"))).toMatchObject({
          status: 409,
          code: "attachment_limit",
        });
        await human.call("upload_attachment", upload("triage.txt"));
        expect(await human.call("list_attachments", ticket)).toHaveLength(attachmentCap + 1);
        // The key's quarantined tickets share one byte quota; inflating a stored size fills it.
        const second = await api.call("create_ticket", {
          projectId: project.id,
          title: "Second report",
        });
        const secondUpload = {
          projectId: project.id,
          ticketId: second.id,
          name: "clip.mp4",
          data: btoa("clip"),
        };
        await fixture.database.pool.query("UPDATE attachments SET size = $1 WHERE id = $2", [
          1_000_000_000,
          first.id,
        ]);
        expect(await refused(secondUpload), "over the key's quota").toMatchObject({
          status: 409,
          code: "attachment_limit",
        });
        await human.call("update_ticket", {
          ...ticket,
          expectedVersion: created.version,
          changes: { holdReason: null },
        });
        for (const input of [upload("late.png"), ticket])
          expect(await refused(input), "after triage").toMatchObject({
            status: 404,
            code: "not_found",
          });
        // Triage releases the quota the triaged ticket held.
        expect(await attach(secondUpload)).toMatchObject({ ticketId: second.id });
      } finally {
        await sdk.close();
      }
    },
  );
  it("lets global credentials follow current account access while keeping machine and scope gates", async () => {
    const person = await fixture.auth.api.createUser({
      body: {
        name: "Global consumer",
        email: "global@example.test",
        password: "Global test password 42!",
        role: "user",
      },
    });
    const login = await request("/api/auth/sign-in/email", {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify({ email: person.user.email, password: "Global test password 42!" }),
    });
    const personHeaders = {
      ...sessionHeaders(),
      Cookie: login.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; "),
    };
    const create = async (permissions: string[]) => {
      const response = await request("/api/v1/credentials", {
        method: "POST",
        headers: personHeaders,
        body: JSON.stringify({ name: "Global consumer", projectIds: null, scopes: permissions }),
      });
      expect(response.status).toBe(201);
      return z.object({ id: z.string(), key: z.string() }).parse(await response.json());
    };
    // No projects exist for this account when its global keys are created.
    const token = await create(["read", "write"]),
      readOnly = await create(["read"]),
      administrator = await create(["admin"]);
    const machine = (key: string) =>
      createClient({
        baseUrl: fixture.config.KANVIL_URL,
        headers: () => ({ Authorization: `Bearer ${key}` }),
        fetch: async (input, init) => application.app.fetch(new Request(input, init)),
      });
    const api = machine(token.key),
      project = await newProject();
    expect(await api.call("list_projects", {})).toEqual([]);
    await expect(api.call("get_project", { projectId: project.id })).rejects.toMatchObject({
      status: 404,
    });
    await client().call("set_member", {
      projectId: project.id,
      email: person.user.email,
      role: "reader",
    });
    expect((await api.call("get_project", { projectId: project.id })).id).toBe(project.id);
    await expect(
      api.call("create_ticket", { projectId: project.id, title: "Role denied" }),
    ).rejects.toMatchObject({ status: 403 });
    await client().call("set_member", {
      projectId: project.id,
      email: person.user.email,
      role: "writer",
    });
    await api.call("create_ticket", { projectId: project.id, title: "Allowed after grant" });
    await expect(
      machine(readOnly.key).call("create_ticket", { projectId: project.id, title: "Scope denied" }),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      (await request("/api/v1/credentials", { headers: { Authorization: `Bearer ${token.key}` } }))
        .status,
    ).toBe(403);
    await expect(api.call("get_account_impact", { userId: person.user.id })).rejects.toMatchObject({
      code: "session_required",
    });
    await client().call("set_member", {
      projectId: project.id,
      email: person.user.email,
      role: null,
    });
    expect(await api.call("list_projects", {})).toEqual([]);
    await expect(api.call("get_project", { projectId: project.id })).rejects.toMatchObject({
      status: 404,
    });
    const space = await api.call("create_workspace", {
      name: "Global workspace",
      slug: `global-${crypto.randomUUID()}`,
    });
    const future = await api.call("create_project", {
      workspaceId: space.id,
      key: "GLBL",
      name: "Future global project",
    });
    const update = {
      workspaceId: space.id,
      expectedVersion: space.version,
      name: "Updated global workspace",
      description: space.description,
    };
    await expect(api.call("update_workspace", update)).rejects.toMatchObject({ status: 403 });
    expect((await machine(administrator.key).call("update_workspace", update)).name).toBe(
      update.name,
    );
    expect((await api.call("list_projects", {})).map((row) => row.id)).toEqual([future.id]);
    await expect(
      machine(readOnly.key).call("create_project", {
        workspaceId: space.id,
        key: "NOPE",
        name: "Scope denied",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await request(`/api/v1/credentials/${token.id}`, { method: "DELETE", headers: personHeaders });
    await expect(api.call("list_projects", {})).rejects.toMatchObject({ status: 401 });
    await fixture.database.pool.query('UPDATE "user" SET banned = true WHERE id = $1', [
      person.user.id,
    ]);
    await expect(machine(readOnly.key).call("list_projects", {})).rejects.toMatchObject({
      code: "account_disabled",
    });
  });
  it("applies deployment claim lease caps through HTTP clients and MCP", async () => {
    const api = client(),
      project = await newProject();
    const token = await credential(project.id, ["read", "claim"]);
    const claimApi = client(token.key);
    for (const maximum of [86400, 172800, 60]) {
      if (maximum !== 86400) {
        await application.close();
        application = await createApplication(fixture.database, {
          ...fixture.config,
          KANVIL_CLAIM_MAX_LEASE_SECONDS: maximum,
        });
      }
      const ticket = await api.call("create_ticket", {
        projectId: project.id,
        title: "Lease cap",
        description: "Exercise runtime claim policy",
        acceptanceCriteria: "Both transports honor the configured cap",
        difficulty: "med",
        automationReady: true,
      });
      const input = { projectId: project.id, ticketId: ticket.id };
      await expect(
        claimApi.call("claim_ticket", {
          ...input,
          expectedVersion: 1,
          workerId: "http-worker",
          leaseSeconds: maximum + 1,
        }),
      ).rejects.toMatchObject({ code: "validation_error" });
      const claim = await claimApi.call("claim_ticket", {
        ...input,
        expectedVersion: 1,
        workerId: "http-worker",
        leaseSeconds: maximum,
      });
      const sdk = new Client({ name: "claim-cap-test", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(url("/mcp")), {
        requestInit: { headers: { Authorization: `Bearer ${token.key}` } },
        fetch: async (requestInput, init) => application.app.fetch(new Request(requestInput, init)),
      });
      try {
        await sdk.connect(transport);
        const args = { ...input, claimId: claim.id };
        expect(
          (
            await sdk.callTool({
              name: "renew_claim",
              arguments: { ...args, leaseSeconds: maximum + 1 },
            })
          ).isError,
        ).toBe(true);
        const renewed = await sdk.callTool({
          name: "renew_claim",
          arguments: { ...args, leaseSeconds: maximum },
        });
        expect(renewed.isError).not.toBe(true);
        expect(renewed.structuredContent).toMatchObject({ result: { id: claim.id } });
      } finally {
        await sdk.close();
      }
    }
  });
  it("returns the HTTP error envelope from rejected MCP tool calls", async () => {
    const api = client(),
      project = await newProject(),
      other = await newProject();
    const token = await credential(project.id),
      readOnly = await credential(project.id, ["read"]),
      outsider = await credential(other.id);
    const unready = await api.call("create_ticket", { projectId: project.id, title: "Not ready" });
    const ready = await api.call("create_ticket", {
      projectId: project.id,
      title: "Ready",
      description: "Claimable work",
      acceptanceCriteria: "Errors keep their details",
      difficulty: "low",
      automationReady: true,
    });
    const worker = await mcpClient(token.key),
      reader = await mcpClient(readOnly.key),
      stranger = await mcpClient(outsider.key);
    try {
      const claim = { projectId: project.id, workerId: "envelope-worker", expectedVersion: 1 };
      const notReady = await mcpRejection(worker, "claim_ticket", {
        ...claim,
        ticketId: unready.id,
      });
      expect(notReady).toMatchObject({
        code: "not_ready",
        details: {
          ready: false,
          reasons: expect.arrayContaining([expect.objectContaining({ code: "not_enabled" })]),
        },
      });
      expect(notReady).toMatchObject(
        await httpRejection(
          client(token.key).call("claim_ticket", { ...claim, ticketId: unready.id }),
        ),
      );
      expect(
        await mcpRejection(worker, "claim_ticket", {
          ...claim,
          ticketId: ready.id,
          leaseSeconds: 86401,
        }),
      ).toMatchObject({
        code: "validation_error",
        details: { path: "leaseSeconds", maximum: 86400 },
      });
      expect(
        await mcpRejection(worker, "claim_ticket", {
          ...claim,
          ticketId: ready.id,
          expectedVersion: 9,
        }),
      ).toMatchObject({ code: "version_conflict", details: { currentVersion: 1 } });
      const recover = {
        projectId: project.id,
        ticketId: ready.id,
        claimId: crypto.randomUUID(),
        reason: "The worker process exited",
        confirmedStopped: true,
        reschedule: true,
      };
      const invalid = await mcpRejection(worker, "recover_claim", recover);
      expect(invalid).toEqual({
        code: "validation_error",
        message: "Invalid request",
        details: [
          {
            path: "expectedVersion",
            message: "expectedVersion is required to reschedule recovered work",
          },
        ],
      });
      const { projectId, ticketId, ...body } = recover;
      const http = await request(
        `/api/v1/projects/${projectId}/tickets/${ticketId}/claim/recover`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token.key}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(http.status).toBe(400);
      expect({ error: invalid }).toEqual(await http.json());
      const { claimId: _claimId, reschedule: _reschedule, ...claimless } = recover;
      expect(await mcpRejection(worker, "recover_claim", claimless)).toMatchObject({
        code: "validation_error",
        details: [
          {
            path: "expectedVersion",
            message: "expectedVersion is required to recover ownership without a claim",
          },
        ],
      });
      // Callers without claim access or project membership learn nothing about readiness.
      for (const [mcp, key] of [
        [reader, readOnly.key],
        [stranger, outsider.key],
      ] as const) {
        const denied = await mcpRejection(mcp, "claim_ticket", { ...claim, ticketId: unready.id });
        expect(denied.details).toBeUndefined();
        expect(denied).toEqual(
          await httpRejection(client(key).call("claim_ticket", { ...claim, ticketId: unready.id })),
        );
      }
      const execute = vi
        .spyOn(application.domain, "execute")
        .mockRejectedValueOnce(new Error("connection to 10.0.0.5 refused for kanvil_secret"));
      try {
        const internal = await mcpRejection(worker, "get_ticket", {
          projectId: project.id,
          ticketId: ready.id,
        });
        expect(internal).toEqual({
          code: "internal_error",
          message: "The request could not be completed",
        });
      } finally {
        execute.mockRestore();
      }
      const fetched = await worker.callTool({
        name: "get_ticket",
        arguments: { projectId: project.id, ticketId: ready.id },
      });
      expect(fetched.isError).not.toBe(true);
      expect(fetched.structuredContent).toMatchObject({ result: { ticket: { id: ready.id } } });
    } finally {
      await Promise.all([worker.close(), reader.close(), stranger.close()]);
    }
  });
  it("lets administrators cancel a revoked worker's live claim and fence its old claim ID", async () => {
    const api = client(),
      project = await newProject();
    const token = await credential(project.id),
      worker = client(token.key);
    const ticket = await api.call("create_ticket", {
      projectId: project.id,
      title: "Revoked worker",
      description: "Recover stopped ownership after credential revocation",
      acceptanceCriteria: "A live lease cannot strand the project after revocation",
      difficulty: "med",
      automationReady: true,
    });
    const input = { projectId: project.id, ticketId: ticket.id };
    const claim = await worker.call("claim_ticket", {
      ...input,
      expectedVersion: 1,
      workerId: "revoked-worker",
      leaseSeconds: 86400,
    });
    expect(
      (
        await request(`/api/v1/credentials/${token.id}`, {
          method: "DELETE",
          headers: sessionHeaders(),
        })
      ).status,
    ).toBe(200);
    await expect(worker.call("renew_claim", { ...input, claimId: claim.id })).rejects.toMatchObject(
      { status: 401 },
    );
    const recover = {
      claimId: claim.id,
      reason: "Revoked credential and confirmed the worker stopped",
      confirmedStopped: true as const,
    };
    await expect(api.call("recover_claim", { ...input, ...recover })).rejects.toMatchObject({
      code: "claim_not_expired",
    });
    const cancellation = await request(
      `/api/v1/projects/${project.id}/tickets/${ticket.id}/claim/recover`,
      {
        method: "POST",
        headers: sessionHeaders(),
        body: JSON.stringify({
          ...recover,
          cancelActive: true,
          reschedule: true,
          expectedVersion: 2,
        }),
      },
    );
    expect(cancellation.status, await cancellation.clone().text()).toBe(200);
    expect(await cancellation.json()).toEqual({ ok: true });
    const recovered = await api.call("get_ticket", input);
    expect(recovered.claim).toBeNull();
    expect(recovered.ticket).toMatchObject({ status: "todo", version: 3 });
    expect((await api.call("get_project_impact", { projectId: project.id })).blockers).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "claim_conflict" })]),
    );
    expect((await api.call("list_activity", input)).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "claim.recovered",
          data: expect.objectContaining({
            claimId: claim.id,
            cancelActive: true,
            confirmedStopped: true,
          }),
        }),
      ]),
    );
    const replacementToken = await credential(project.id),
      replacementWorker = client(replacementToken.key);
    const replacement = await replacementWorker.call("claim_ticket", {
      ...input,
      expectedVersion: 3,
      workerId: "replacement",
    });
    expect(replacement.id).not.toBe(claim.id);
    await expect(
      replacementWorker.call("update_ticket", {
        ...input,
        expectedVersion: 4,
        claimId: claim.id,
        changes: { title: "Stale ownership" },
      }),
    ).rejects.toMatchObject({ code: "claim_conflict" });
  });
  it.each([false, true])(
    "disables API-key rate limits for existing and new keys across HTTP and MCP, global=%s",
    async (global) => {
      const project = await newProject(),
        existing = await credential(global ? null : project.id);
      const read = (key: string) =>
        request("/api/v1/projects", { headers: { Authorization: `Bearer ${key}` } });
      const limit = async (id: string) => {
        await fixture.database.pool.query(
          "UPDATE apikey SET rate_limit_max = 1, request_count = 0 WHERE id = $1",
          [id],
        );
      };
      await limit(existing.id);
      expect((await read(existing.key)).status).toBe(200);
      expect((await read(existing.key)).status).toBe(401);

      await application.close();
      application = await createApplication(fixture.database, {
        ...fixture.config,
        KANVIL_API_KEY_RATE_LIMIT_ENABLED: false,
      });
      const created = await credential(global ? null : project.id);
      await limit(created.id);
      for (const token of [existing, created]) {
        expect((await read(token.key)).status).toBe(200);
        expect((await read(token.key)).status).toBe(200);
        const sdk = new Client({ name: "unlimited-key-test", version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL(url("/mcp")), {
          requestInit: { headers: { Authorization: `Bearer ${token.key}` } },
          fetch: async (input, init) => application.app.fetch(new Request(input, init)),
        });
        try {
          await sdk.connect(transport);
          const result = await mcpCall(sdk, "list_projects", {});
          expect(result.isError).not.toBe(true);
        } finally {
          await sdk.close();
        }
      }
      await request(`/api/v1/credentials/${existing.id}`, {
        method: "DELETE",
        headers: sessionHeaders(),
      });
      expect((await read(existing.key)).status).toBe(401);

      await application.close();
      application = await createApplication(fixture.database, fixture.config);
      expect((await read(created.key)).status).toBe(200);
      expect((await read(created.key)).status).toBe(401);
    },
  );
  it.each([false, true])(
    "authenticates concurrent HTTP and MCP requests without locking an unlimited key, global=%s",
    async (global) => {
      const project = await newProject();
      for (const instanceLimit of [false, true]) {
        const token = await credential(global ? null : project.id);
        if (instanceLimit)
          await fixture.database.pool.query(
            "UPDATE apikey SET rate_limit_enabled = false WHERE id = $1",
            [token.id],
          );
        const databaseUrl = new URL(fixture.config.DATABASE_URL);
        // Fail a credential-row write at PostgreSQL's lock boundary, without timing the response.
        databaseUrl.searchParams.set("options", "-c lock_timeout=100ms");
        const authDatabase = createDatabase({ ...fixture.config, DATABASE_URL: databaseUrl.href });
        // Probe only authentication: domain COMMIT/NOTIFY locks are unrelated to key-row writes.
        const unlimited = await createApplication(
          fixture.database,
          {
            ...fixture.config,
            KANVIL_API_KEY_RATE_LIMIT_ENABLED: instanceLimit,
          },
          {
            auth: (_database, config) => createAuth(authDatabase, config),
          },
        );
        const fetch = async (input: string | URL | Request, init?: RequestInit) =>
          unlimited.app.fetch(new Request(input, init));
        const sdk = new Client({ name: "locked-key-test", version: "1.0.0" });
        const locker = await fixture.database.pool.connect();
        const snapshot = async () =>
          (
            await locker.query("SELECT last_request, updated_at FROM apikey WHERE id = $1", [
              token.id,
            ])
          ).rows[0];
        try {
          await locker.query("BEGIN");
          await locker.query("SELECT id FROM apikey WHERE id = $1 FOR UPDATE", [token.id]);
          const before = await snapshot();
          const transport = new StreamableHTTPClientTransport(new URL(url("/mcp")), {
            requestInit: { headers: { Authorization: `Bearer ${token.key}` } },
            fetch,
          });
          const [reads, mcp] = await Promise.allSettled([
            Promise.all(
              Array.from({ length: 3 }, () =>
                fetch(url("/api/v1/projects"), {
                  headers: { Authorization: `Bearer ${token.key}` },
                }),
              ),
            ),
            sdk.connect(transport).then(async () => {
              const result = await mcpCall(sdk, "list_projects", {});
              expect(result.isError).not.toBe(true);
            }),
          ]);
          expect(reads.status).toBe("fulfilled");
          if (reads.status !== "fulfilled") throw reads.reason;
          expect(reads.value.map((response) => response.status)).toEqual([200, 200, 200]);
          expect(mcp.status).toBe("fulfilled");
          // Keep our own domain writes sequential: both take the global write lock, which
          // must not become a second target of the credential probe's 100 ms timeout.
          const created = await fetch(url(`/api/v1/projects/${project.id}/tickets`), {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token.key}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ title: "Created while the credential row is locked" }),
          });
          const tool = await sdk.callTool({
            name: "create_ticket",
            arguments: { projectId: project.id, title: "MCP creation with a locked credential" },
          });
          expect(created.status).toBe(200);
          expect(ticketSchema.parse(await created.json())).toMatchObject({
            projectId: project.id,
            title: "Created while the credential row is locked",
          });
          expect(tool.isError).not.toBe(true);
          expect(await snapshot()).toEqual(before);
        } finally {
          await locker.query("ROLLBACK");
          locker.release();
          await sdk.close();
          await unlimited.close();
          await authDatabase.pool.end();
        }
      }
    },
  );
  it("keeps rate limits and usage quotas atomic under concurrent authentication", async () => {
    const project = await newProject();
    for (const rateLimited of [false, true]) {
      const token = await credential(project.id);
      await fixture.database.pool.query(
        `UPDATE apikey SET rate_limit_enabled = $2, rate_limit_max = 2,
          request_count = 0, last_request = NULL, remaining = $3 WHERE id = $1`,
        [token.id, rateLimited, rateLimited ? null : 2],
      );
      const responses = await Promise.all(
        Array.from({ length: 6 }, async () =>
          request("/api/v1/projects", { headers: { Authorization: `Bearer ${token.key}` } }),
        ),
      );
      expect(responses.filter((response) => response.status === 200)).toHaveLength(2);
      expect(responses.filter((response) => response.status === 401)).toHaveLength(4);
    }
  });
  it.each([false, true])(
    "admits the request that took a key's last use while another deletes the exhausted key, rateLimited=%s",
    async (rateLimited) => {
      const project = await newProject(),
        token = await credential(project.id);
      await fixture.database.pool.query(
        `UPDATE apikey SET rate_limit_enabled = $2, rate_limit_max = 2,
          request_count = 0, last_request = NULL, remaining = 1 WHERE id = $1`,
        [token.id, rateLimited],
      );
      const { adapter } = await application.auth.$context;
      const incrementOne = adapter.incrementOne.bind(adapter);
      let decremented!: () => void, release!: () => void;
      const reached = new Promise<void>((resolve) => (decremented = resolve)),
        held = new Promise<void>((resolve) => (release = resolve));
      // Hold the admitted request between taking the last use and its following steps.
      const spy = vi.spyOn(adapter, "incrementOne").mockImplementation(async (input) => {
        const row = await incrementOne(input);
        if (input.increment.remaining === -1) {
          decremented();
          await held;
        }
        return row;
      });
      const read = () =>
        request("/api/v1/projects", { headers: { Authorization: `Bearer ${token.key}` } });
      try {
        const admitted = read();
        await reached;
        expect((await read()).status).toBe(401);
        expect(
          (await fixture.database.pool.query("SELECT 1 FROM apikey WHERE id = $1", [token.id]))
            .rowCount,
        ).toBe(0);
        release();
        expect((await admitted).status).toBe(200);
        expect((await read()).status).toBe(401);
      } finally {
        release();
        spy.mockRestore();
      }
    },
  );
  it("never treats missing or malformed credential project metadata as global access", async () => {
    const project = await newProject(),
      token = await credential(project.id);
    for (const metadata of [
      null,
      "not-json",
      {},
      { projectIds: "all" },
      { projectIds: ["invalid"] },
    ]) {
      await fixture.database.pool.query("UPDATE apikey SET metadata = $1 WHERE id = $2", [
        metadata === null ? null : JSON.stringify(metadata),
        token.id,
      ]);
      const response = await request(`/api/v1/projects/${project.id}/tickets`, {
        headers: { Authorization: `Bearer ${token.key}` },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_credential_scope" } });
    }
  });
  it("replays changes from a snapshot and streams new committed changes", async () => {
    const project = await newProject();
    const snapshot = snapshotSchema.parse(
      await (
        await request(`/api/v1/snapshot?projectId=${project.id}`, { headers: sessionHeaders() })
      ).json(),
    );
    const previous = await client().call("create_ticket", {
      projectId: project.id,
      title: "Replay this change",
    });
    const controller = new AbortController();
    const response = await request(
      `/api/v1/events?projectId=${project.id}&cursor=${snapshot.cursor}`,
      { headers: sessionHeaders(), signal: controller.signal },
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    try {
      expect(await readSseUntil(reader, "ticket.created")).toContain(previous.id);
      const next = await client().call("create_ticket", {
        projectId: project.id,
        title: "A new committed change",
      });
      expect(await readSseUntil(reader, next.id)).toContain("ticket.created");
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    const invalid = await request(`/api/v1/events?projectId=${project.id}&cursor=9999999999`, {
      headers: sessionHeaders(),
    });
    expect(invalid.status).toBe(410);
  });
  it.each([false, true])(
    "counts an SSE connection once while rechecking credential revocation for every batch, global=%s",
    async (global) => {
      const project = await newProject(),
        token = await credential(global ? null : project.id, ["read"]);
      await fixture.database.pool.query(
        "UPDATE apikey SET rate_limit_max = 1, request_count = 0 WHERE id = $1",
        [token.id],
      );
      const controller = new AbortController();
      const response = await request(`/api/v1/events?projectId=${project.id}`, {
        headers: { Authorization: `Bearer ${token.key}` },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      try {
        await readSseUntil(reader, "checkpoint");
        const ticket = await client().call("create_ticket", {
          projectId: project.id,
          title: "Rate-limited streaming",
        });
        await readSseUntil(reader, ticket.id);
        expect(
          (
            await fixture.database.pool.query("SELECT request_count FROM apikey WHERE id = $1", [
              token.id,
            ])
          ).rows[0]?.request_count,
        ).toBe(1);
        await request(`/api/v1/credentials/${token.id}`, {
          method: "DELETE",
          headers: sessionHeaders(),
        });
        await client().call("create_ticket", {
          projectId: project.id,
          title: "Wake revoked stream",
        });
        expect(await readSseUntil(reader, '"status":401')).toContain("unauthorized");
      } finally {
        controller.abort();
        await reader.cancel().catch(() => {});
      }
    },
  );
  function observePoolQueries() {
    const spy = vi.spyOn(fixture.database.pool, "query");
    const texts = () =>
      spy.mock.calls.map((call) => {
        const first: unknown = call[0];
        if (typeof first === "string") return first;
        if (
          typeof first === "object" &&
          first !== null &&
          "text" in first &&
          typeof first.text === "string"
        )
          return first.text;
        return "";
      });
    return {
      reset: () => spy.mockClear(),
      count: (pattern: RegExp) => texts().filter((sql) => pattern.test(sql)).length,
      restore: () => spy.mockRestore(),
    };
  }
  it("routes project wakeups narrowly, coalesces concurrent reads, and preserves visibility and revocation", async () => {
    const queries = observePoolQueries();
    const streams: {
      reader: ReadableStreamDefaultReader<Uint8Array>;
      close: () => Promise<void>;
    }[] = [];
    try {
      const projectA = await newProject(),
        projectB = await newProject(),
        oldAliasA = projectA.key;
      // Rename projectA so its original key becomes a historical prefix alias.
      const renamedA = await client().call("update_project", {
        projectId: projectA.id,
        expectedVersion: projectA.version,
        name: projectA.name,
        description: projectA.description,
        key: `A${crypto.randomUUID().slice(0, 7).toUpperCase()}`,
      });
      const password = "Isolated SSE reader password 42!";
      const signInUser = async (email: string) => {
        const created = await fixture.auth.api.createUser({
          body: { name: email, email, password, role: "user" },
        });
        const login = await request("/api/auth/sign-in/email", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: fixture.config.KANVIL_URL },
          body: JSON.stringify({ email, password }),
        });
        expect(login.status).toBe(200);
        const userCookie = login.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
        return {
          id: created.user.id,
          email,
          headers: { Cookie: userCookie, Origin: fixture.config.KANVIL_URL },
        };
      };
      const memberA = await signInUser(`member-a-${crypto.randomUUID()}@example.test`),
        memberB = await signInUser(`member-b-${crypto.randomUUID()}@example.test`);
      await client().call("set_member", {
        projectId: projectA.id,
        email: memberA.email,
        role: "reader",
      });
      await client().call("set_member", {
        projectId: projectB.id,
        email: memberB.email,
        role: "reader",
      });
      const apiKeyA = await credential(projectA.id, ["read"]);
      const open = async (path: string, headers: Record<string, string>) => {
        const controller = new AbortController();
        const response = await request(path, {
          headers,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        await readSseUntil(reader, "checkpoint");
        return {
          reader,
          close: async () => {
            controller.abort();
            await reader.cancel().catch(() => {});
          },
        };
      };
      streams.push(
        ...(await Promise.all([
          open(`/api/v1/events?projectId=${projectA.id}`, sessionHeaders()),
          open(`/api/v1/events?projectId=${projectA.id}`, sessionHeaders()),
          open(`/api/v1/events?projectId=${oldAliasA}`, memberA.headers),
          open(`/api/v1/events?projectId=${renamedA.key}`, {
            Authorization: `Bearer ${apiKeyA.key}`,
          }),
          open(`/api/v1/events?projectId=${projectB.id}`, memberB.headers),
          open(`/api/v1/events`, memberA.headers),
        ])),
      );

      // Unrelated project write (project B) must wake only project B's subscriber.
      queries.reset();
      const ticketB = await client().call("create_ticket", {
        projectId: projectB.id,
        title: "Unrelated project B change",
      });
      await readSseUntil(streams[4]!.reader, ticketB.id);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(queries.count(/\bfrom\s+"?events"?\b/i)).toBe(1);

      // Same-project burst on project A must coalesce across the 4 project-A subscribers
      // (2 same-user tabs + alias reader + API key reader) and leave project B untouched.
      queries.reset();
      const ticketA = await client().call("create_ticket", {
        projectId: projectA.id,
        title: "Burst on project A",
      });
      await Promise.all([
        readSseUntil(streams[0]!.reader, ticketA.id),
        readSseUntil(streams[1]!.reader, ticketA.id),
        readSseUntil(streams[2]!.reader, ticketA.id),
        readSseUntil(streams[3]!.reader, ticketA.id),
        readSseUntil(streams[5]!.reader, ticketA.id),
      ]);
      // At most 2 events queries: 1 coalesced for the 4 project-A readers + 1 for unfiltered memberA.
      expect(queries.count(/\bfrom\s+"?events"?\b/i)).toBeLessThanOrEqual(2);

      // Revoking apiKeyA terminates its stream promptly without leaking subsequent events.
      const revoked = await request(`/api/v1/credentials/${apiKeyA.id}`, {
        method: "DELETE",
        headers: sessionHeaders(),
      });
      expect(revoked.status).toBe(200);
      expect(await readSseUntil(streams[3]!.reader, '"status":401')).toContain("unauthorized");

      // Deleting project A closes project-filtered streams with 404 and delivers farewell to unfiltered memberA.
      await client().call("delete_project", {
        projectId: projectA.id,
        expectedVersion: renamedA.version,
        confirmKey: renamedA.key,
      });
      expect(await readSseUntil(streams[2]!.reader, '"status":404')).toContain("not_found");
      expect(await readSseUntil(streams[5]!.reader, "project.deleted")).toContain(projectA.id);
    } finally {
      queries.restore();
      await Promise.all(streams.map((stream) => stream.close()));
    }
  });
  it("separates protocol keepalive from replay scans and catches up after a dropped wakeup", async () => {
    const project = await newProject();
    const queries = observePoolQueries();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const controllers = [new AbortController(), new AbortController()];
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    try {
      for (const controller of controllers) {
        const response = await request(`/api/v1/events?projectId=${project.id}`, {
          headers: sessionHeaders(),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        readers.push(reader);
        await readSseUntil(reader, "checkpoint");
      }

      // A 15s keepalive tick writes SSE keepalive comments with zero database queries.
      queries.reset();
      await vi.advanceTimersByTimeAsync(15_000);
      const frames = await Promise.all(
        readers.map(async (reader) => {
          const part = await reader.read();
          return new TextDecoder().decode(part.value);
        }),
      );
      for (const frame of frames) expect(frame).toContain(": keepalive");
      expect(queries.count(/\bfrom\s+"?events"?\b/i)).toBe(0);
      expect(queries.count(/\bfrom\s+"?event_clock"?\b/i)).toBe(0);
      expect(queries.count(/\bfrom\s+"?projects"?\b/i)).toBe(0);

      // Simulate a dropped wakeup by committing an event row directly without pg_notify.
      const clock = await fixture.database.pool.query(
        "UPDATE event_clock SET value = value + 1 WHERE id = 1 RETURNING value",
      );
      const missedId = String(clock.rows[0].value);
      await fixture.database.pool.query(
        `INSERT INTO events (id, project_id, type, data) VALUES ($1, $2, 'ticket.updated', '{"dropped":true}'::jsonb)`,
        [missedId, project.id],
      );
      queries.reset();
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.all(readers.map((reader) => readSseUntil(reader, '"dropped":true')));
      // Both subscribers coalesce the catch-up events scan instead of running one per client.
      expect(queries.count(/\bfrom\s+"?events"?\b/i)).toBe(1);
    } finally {
      vi.useRealTimers();
      queries.restore();
      for (const controller of controllers) controller.abort();
      await Promise.all(readers.map((reader) => reader.cancel().catch(() => {})));
    }
  });
  it.each([false, true])(
    "supports discovery and tool calls with the official MCP client, global=%s",
    async (global) => {
      const project = await newProject(),
        token = await credential(global ? null : project.id);
      const sdk = new Client({ name: "kanvil-contract-test", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(url("/mcp")), {
        requestInit: { headers: { Authorization: `Bearer ${token.key}` } },
        fetch: async (input, init) => application.app.fetch(new Request(input, init)),
      });
      try {
        await sdk.connect(transport);
        const tools = await sdk.listTools();
        expect(tools.tools.some((tool) => tool.name === "claim_ticket")).toBe(true);
        const managedLabel = await client().call("create_project_label", {
          projectId: project.id,
          name: "MCP label",
          color: "blue",
        });
        const catalog = await mcpCall(sdk, "list_project_labels", { projectId: project.id });
        expect(catalog.structuredContent).toMatchObject({
          result: [{ id: managedLabel.id, name: "MCP label", color: "blue", count: 0 }],
        });
        const deniedLabel = await mcpCall(sdk, "create_project_label", {
          projectId: project.id,
          name: "Requires admin",
        });
        expect(deniedLabel.isError).toBe(true);
        // Relabeling one ticket is label administration: a write credential cannot, a session can.
        const labeled = await client().call("create_ticket", {
          projectId: project.id,
          title: "Relabeled over HTTP",
          labels: ["before"],
        });
        const deniedRelabel = await mcpCall(sdk, "update_ticket_labels", {
          projectId: project.id,
          ticketId: labeled.id,
          expectedVersion: labeled.version,
          labels: ["denied"],
        });
        expect(deniedRelabel.isError).toBe(true);
        expect(
          await client().call("update_ticket_labels", {
            projectId: project.id,
            ticketId: labeled.id,
            expectedVersion: labeled.version,
            labels: ["after"],
          }),
        ).toMatchObject({ labels: ["after"], version: labeled.version + 1 });
        const spaces = await mcpCall(sdk, "list_workspaces", {});
        const discovered = z
          .object({ result: z.array(z.object({ id: z.string(), role: z.string().optional() })) })
          .parse(spaces.structuredContent);
        if (global)
          expect(discovered.result).toContainEqual({ id: project.workspaceId, role: "admin" });
        else expect(discovered.result).toEqual([{ id: project.workspaceId }]);
        const forbidden = await mcpCall(sdk, "list_workspace_members", {
          workspaceId: project.workspaceId,
        });
        expect(forbidden.isError ?? false).toBe(!global);

        const response = await sdk.callTool({
          name: "create_ticket",
          arguments: { projectId: project.id, title: "Created through MCP" },
        });
        expect(response.isError).not.toBe(true);
        const result = z
          .object({ result: z.object({ id: z.string() }) })
          .parse(response.structuredContent).result;
        expect(
          (await client().call("get_ticket", { projectId: project.id, ticketId: result.id })).ticket
            .title,
        ).toBe("Created through MCP");
      } finally {
        await sdk.close();
      }
      const unauthorized = await request("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(unauthorized.status).toBe(401);
      expect(unauthorized.headers.get("www-authenticate")).toContain("resource_metadata");
      const metadataUrl = unauthorized.headers
        .get("www-authenticate")
        ?.match(/resource_metadata="([^"]+)"/)?.[1];
      expect(metadataUrl).toBeDefined();
      const metadata = await application.app.fetch(new Request(metadataUrl!));
      expect(metadata.status).toBe(200);
      const resource = z
        .object({ resource: z.url(), authorization_servers: z.array(z.url()).min(1) })
        .parse(await metadata.json());
      expect(resource.resource).toBe(url("/mcp"));
      const issuer = new URL(resource.authorization_servers[0]!);
      const discovery = await application.app.fetch(
        new Request(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`),
      );
      expect(discovery.status).toBe(200);
    },
  );
  it("serves editable ticket links over HTTP and MCP with versions and URL validation", async () => {
    const project = await newProject(),
      ticket = await client().call("create_ticket", { projectId: project.id, title: "Linked" });
    const base = `/api/v1/projects/${project.id}`;
    const send = (method: string, path: string, body?: unknown) =>
      request(`${base}${path}`, {
        method,
        headers: sessionHeaders(),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const created = await send("POST", `/tickets/${ticket.id}/resources`, {
      url: "https://gitlab.com/group/project/-/merge_requests/7",
      title: "Merge request",
    });
    expect(created.status).toBe(200);
    const resource = z
      .object({ id: z.uuid(), provider: z.string().nullable(), remoteState: z.null() })
      .parse(await created.json());
    expect(resource.provider).toBe("GitLab");
    expect(
      (await send("POST", `/tickets/${ticket.id}/resources`, { url: "javascript:alert(1)" }))
        .status,
    ).toBe(400);
    expect(
      (await send("PATCH", `/resources/${resource.id}`, { expectedVersion: 1, title: "Renamed" }))
        .status,
    ).toBe(200);
    const stale = await send("PATCH", `/resources/${resource.id}`, {
      expectedVersion: 1,
      title: "Stale",
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "version_conflict" } });

    const token = await credential(project.id, ["read"]);
    const sdk = new Client({ name: "kanvil-resource-test", version: "1.0.0" });
    await sdk.connect(
      new StreamableHTTPClientTransport(new URL(url("/mcp")), {
        requestInit: { headers: { Authorization: `Bearer ${token.key}` } },
        fetch: async (input, init) => application.app.fetch(new Request(input, init)),
      }),
    );
    try {
      const listed = await mcpCall(sdk, "list_resources", {
        projectId: project.id,
        ticketId: ticket.key,
      });
      expect(listed.structuredContent).toMatchObject({
        result: [{ id: resource.id, title: "Renamed", version: 2 }],
      });
      const denied = await mcpCall(sdk, "delete_resource", {
        projectId: project.id,
        resourceId: resource.id,
        expectedVersion: 2,
      });
      expect(denied.isError).toBe(true);
    } finally {
      await sdk.close();
    }
    expect((await send("DELETE", `/resources/${resource.id}`, { expectedVersion: 2 })).status).toBe(
      200,
    );
    expect(
      await client().call("list_resources", { projectId: project.id, ticketId: ticket.id }),
    ).toEqual([]);
  });
  it("records observed time ranges through the ticket HTTP API", async () => {
    const project = await newProject(),
      ticket = await client().call("create_ticket", {
        projectId: project.id,
        title: "Observed work",
      });
    const response = await request(
      `/api/v1/projects/${project.id}/tickets/${ticket.id}/time-entries`,
      {
        method: "POST",
        headers: sessionHeaders(),
        body: JSON.stringify({
          startAt: "2026-10-01T09:00:00.000Z",
          endAt: "2026-10-01T09:01:30.250Z",
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ticketId: ticket.id,
      version: 1,
      durationMs: 90_250,
      startAt: "2026-10-01T09:00:00.000Z",
      endAt: "2026-10-01T09:01:30.250Z",
    });
    let interrupted = false;
    const api = createClient({
      baseUrl: fixture.config.KANVIL_URL,
      headers: sessionHeaders,
      fetch: async (input, init) => {
        const result = await application.app.fetch(new Request(input, init));
        if (!interrupted && init?.method === "POST") {
          interrupted = true;
          throw new TypeError("Lost response after commit");
        }
        return result;
      },
    });
    const subject = { projectId: project.id, ticketId: ticket.id };
    const running = await api.call("create_time_entry", {
      ...subject,
      startAt: "2026-10-01T10:00:00.000Z",
    });
    expect(running).toMatchObject({ endAt: null, durationMs: null, version: 1 });
    expect((await api.call("list_time_entries", subject)).total).toBe(2);
    const ended = await api.call("update_time_entry", {
      ...subject,
      timeEntryId: running.id,
      expectedVersion: 1,
      endAt: "2026-10-01T10:00:20.000Z",
    });
    expect(ended.durationMs).toBe(20_000);
    const token = await credential(project.id);
    const sdk = new Client({ name: "kanvil-time-entry-test", version: "1.0.0" });
    await sdk.connect(
      new StreamableHTTPClientTransport(new URL(url("/mcp")), {
        requestInit: { headers: { Authorization: `Bearer ${token.key}` } },
        fetch: async (input, init) => application.app.fetch(new Request(input, init)),
      }),
    );
    try {
      const created = z
        .object({
          result: timeEntrySchema.partial({ durationMs: true, endAt: true }),
        })
        .parse(
          (
            await mcpCall(sdk, "create_time_entry", {
              ...subject,
              startAt: "2026-10-01T11:00:00.000Z",
            })
          ).structuredContent,
        ).result;
      expect(created).not.toHaveProperty("durationMs");
      expect(
        (
          await mcpCall(sdk, "update_time_entry", {
            ...subject,
            timeEntryId: created.id,
            expectedVersion: 1,
            endAt: "2026-10-01T11:00:30.000Z",
          })
        ).structuredContent,
      ).toMatchObject({
        result: { id: created.id, version: 2, durationMs: 30_000, actorId: created.actorId },
      });
      expect(
        (await mcpCall(sdk, "get_time_entry", { ...subject, timeEntryId: created.id }))
          .structuredContent,
      ).toMatchObject({ result: { version: 2, durationMs: 30_000 } });
      expect((await mcpCall(sdk, "list_time_entries", subject)).structuredContent).toMatchObject({
        result: { total: 3 },
      });
      expect(
        (
          await mcpCall(sdk, "delete_time_entry", {
            ...subject,
            timeEntryId: created.id,
            expectedVersion: 2,
          })
        ).structuredContent,
      ).toEqual({ result: { ok: true } });
    } finally {
      await sdk.close();
    }
    const readToken = await credential(project.id, ["read"]);
    expect(
      (
        await request(`/api/v1/projects/${project.id}/tickets/${ticket.id}/time-entries`, {
          method: "POST",
          headers: { Authorization: `Bearer ${readToken.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ startAt: "2026-10-01T12:00:00.000Z" }),
        })
      ).status,
    ).toBe(403);
    await api.call("delete_time_entry", {
      ...subject,
      timeEntryId: running.id,
      expectedVersion: 2,
    });
  });
  it("keeps binary content transactional and protects downloads and deletion", async () => {
    const project = await newProject(),
      api = client();
    const ticket = await api.call("create_ticket", {
      projectId: project.id,
      title: "Binary evidence",
    });
    const bytes = Buffer.from([0, 1, 2, 13, 10, 128, 255]);
    const input = {
      projectId: project.id,
      ticketId: ticket.id,
      name: "../../résumé.bin",
      data: bytes.toString("base64"),
    };
    const uploaded = await api.call("upload_attachment", input);
    const document = z
      .object({ paths: z.record(z.string(), z.unknown()) })
      .parse(await (await request("/api/openapi.json")).json());
    const template = attachmentPath("{projectId}", "{attachmentId}");
    expect(document.paths[template]).toMatchObject({
      get: {
        security: [{ bearerAuth: [] }],
        responses: {
          200: { content: { "*/*": { schema: { type: "string", format: "binary" } } } },
          401: expect.any(Object),
          404: expect.any(Object),
        },
      },
    });
    const path = template.replace("{projectId}", project.id).replace("{attachmentId}", uploaded.id);
    expect((await request(path)).status).toBe(401);
    const content = await request(path, { headers: sessionHeaders() });
    expect(content.status).toBe(200);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(bytes);
    expect(content.headers.get("content-disposition")).toContain("attachment;");
    for (const projectId of [project.id, null]) {
      const token = await credential(projectId, ["read"]);
      const download = await request(path, { headers: { Authorization: `Bearer ${token.key}` } });
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
    }
    await expect(
      api.call("upload_attachment", { ...input, data: "not base64!" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      api.call("upload_attachment", {
        ...input,
        data: Buffer.alloc(attachmentLimit + 1).toString("base64"),
      }),
    ).rejects.toMatchObject({ status: 400 });
    await api.call("delete_attachment", { projectId: project.id, attachmentId: uploaded.id });
    expect((await request(path, { headers: sessionHeaders() })).status).toBe(404);
    expect(
      (
        await fixture.database.pool.query("SELECT id FROM attachment_content WHERE id = $1", [
          uploaded.id,
        ])
      ).rowCount,
    ).toBe(0);
  });
  it("lets an MCP reader download an attachment once before its URL expires", async () => {
    const api = client(),
      project = await newProject(),
      other = await newProject(),
      bytes = Buffer.from([0, 13, 10, 255]);
    const attach = async (projectId: string) => {
      const ticket = await api.call("create_ticket", { projectId, title: "Has a design" });
      return api.call("upload_attachment", {
        projectId,
        ticketId: ticket.id,
        name: "design.png",
        contentType: "image/png",
        data: bytes.toString("base64"),
      });
    };
    const attachment = await attach(project.id),
      elsewhere = await attach(other.id),
      token = await credential(project.id, ["read"]),
      sdk = await mcpClient(token.key);
    try {
      expect(
        (
          await sdk.callTool({
            name: "find_operation",
            arguments: { query: "attachment download" },
          })
        ).structuredContent,
      ).toMatchObject({
        result: {
          operations: expect.arrayContaining([
            { name: "create_download_url", access: "read", description: expect.any(String) },
          ]),
        },
      });
      const issue = (input: { projectId: string; attachmentId: string }) =>
        sdk.callTool({ name: "read_operation", arguments: { name: "create_download_url", input } });
      for (const input of [
        { projectId: project.id, attachmentId: crypto.randomUUID() },
        { projectId: project.id, attachmentId: elsewhere.id },
        { projectId: other.id, attachmentId: elsewhere.id },
      ]) {
        const response = await issue(input);
        expect(response.isError).toBe(true);
        expect(response.content).toEqual([
          { type: "text", text: expect.stringContaining('"code":"not_found"') },
        ]);
      }
      const issueForAttachment = async () =>
        z
          .object({ result: z.object({ url: z.url(), expiresAt: z.iso.datetime() }) })
          .parse(
            (await issue({ projectId: project.id, attachmentId: attachment.id })).structuredContent,
          ).result;
      const once = await issueForAttachment();
      expect((await request(once.url, { method: "HEAD" })).status).toBe(405);
      // Both GETs race through the real handler and database. One receives bytes.
      const responses = await Promise.all([request(once.url), request(once.url)]);
      expect(responses.map(({ status }) => status)).toEqual(expect.arrayContaining([200, 410]));
      const content = responses.find(({ status }) => status === 200)!;
      expect(content.headers.get("content-type")).toBe("image/png");
      expect(content.headers.get("cache-control")).toBe("no-store");
      expect(Buffer.from(await content.arrayBuffer())).toEqual(bytes);

      vi.useFakeTimers({ toFake: ["Date"] });
      const issuedAt = Date.now(),
        late = await issueForAttachment();
      expect(Date.parse(late.expiresAt)).toBe(issuedAt + 15 * 60_000);
      vi.setSystemTime(issuedAt + 15 * 60_000);
      expect(await failure(await request(late.url))).toEqual({
        status: 410,
        code: "download_url_unavailable",
      });
      vi.useRealTimers();

      const revoked = await issueForAttachment();
      expect(
        (
          await request(`/api/v1/credentials/${token.id}`, {
            method: "DELETE",
            headers: sessionHeaders(),
          })
        ).status,
      ).toBe(200);
      expect(await failure(await request(revoked.url))).toEqual({
        status: 401,
        code: "unauthorized",
      });
    } finally {
      vi.useRealTimers();
      await sdk.close();
    }
  });
  it("serves a staged upload only to its uploader at the address it keeps once claimed", async () => {
    const project = await newProject(),
      api = client(),
      bytes = Buffer.from("staged inline image");
    const stage = () =>
      api.call("stage_upload", {
        projectId: project.id,
        name: "inline.png",
        contentType: "image/png",
        data: bytes.toString("base64"),
      });
    const [kept, dropped] = [await stage(), await stage()];
    const path = (id: string) => attachmentPath(project.id, id);
    expect((await request(path(kept.id))).status).toBe(401);
    const staged = await request(path(kept.id), { headers: sessionHeaders() });
    expect(staged.status).toBe(200);
    expect(Buffer.from(await staged.arrayBuffer())).toEqual(bytes);
    const ticket = await api.call("create_ticket", {
      projectId: project.id,
      title: "Composed with an inline image",
      uploads: [kept.id],
    });
    expect(
      await api.call("list_attachments", { projectId: project.id, ticketId: ticket.id }),
    ).toMatchObject([{ id: kept.id, name: "inline.png" }]);
    expect((await request(path(kept.id), { headers: sessionHeaders() })).status).toBe(200);
    await api.call("discard_upload", { projectId: project.id, uploadId: dropped.id });
    expect((await request(path(dropped.id), { headers: sessionHeaders() })).status).toBe(404);
  });
  const uploadUrlResult = z.object({ uploadId: z.uuid(), url: z.string(), expiresAt: z.string() });
  // The upload URL is the whole credential: the PUT carries no session or bearer token. Like
  // `curl --upload-file`, it announces the body's length unless a case says otherwise.
  const putUpload = (
    target: string,
    body: Uint8Array,
    length: string | null = String(body.length),
  ) =>
    application.app.fetch(
      new Request(target, {
        method: "PUT",
        body,
        headers: length === null ? {} : { "Content-Length": length },
      }),
    );
  it("lets an MCP agent PUT a file to a single-use upload URL instead of inlining base64", async () => {
    const project = await newProject(),
      ticket = await client().call("create_ticket", {
        projectId: project.id,
        title: "Has a recording",
      }),
      token = await credential(project.id),
      sdk = await mcpClient(token.key),
      bytes = Buffer.from(`screen recording ${crypto.randomUUID()}`);
    try {
      const uploadUrl = async (args: Record<string, unknown>) => {
        const response = await mcpCall(sdk, "create_upload_url", {
          projectId: project.id,
          name: "recording.mp4",
          contentType: "video/mp4",
          size: bytes.length,
          ...args,
        });
        expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
        return uploadUrlResult.parse(
          z.object({ result: z.unknown() }).parse(response.structuredContent).result,
        );
      };
      // Without a ticket, the PUT stages the file and create_ticket claims it like any staged upload.
      const staged = await uploadUrl({});
      expect(Date.parse(staged.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
      expect(Date.parse(staged.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
      const stored = await putUpload(staged.url, bytes);
      expect(stored.status).toBe(200);
      expect(await stored.json()).toMatchObject({
        id: staged.uploadId,
        projectId: project.id,
        name: "recording.mp4",
        contentType: "video/mp4",
        size: bytes.length,
      });
      const created = await client().call("create_ticket", {
        projectId: project.id,
        title: "Recorded",
        uploads: [staged.uploadId],
      });
      expect(
        await client().call("list_attachments", { projectId: project.id, ticketId: created.id }),
      ).toMatchObject([{ id: staged.uploadId, name: "recording.mp4", size: bytes.length }]);
      const content = await request(attachmentPath(project.id, staged.uploadId), {
        headers: sessionHeaders(),
      });
      expect(Buffer.from(await content.arrayBuffer())).toEqual(bytes);
      // With a ticket, the PUT attaches the file to it.
      const direct = await uploadUrl({ ticketId: ticket.key });
      const attached = await putUpload(direct.url, bytes);
      expect(attached.status).toBe(200);
      expect(await attached.json()).toMatchObject({ id: direct.uploadId, ticketId: ticket.id });
      expect(
        await client().call("list_attachments", { projectId: project.id, ticketId: ticket.id }),
      ).toMatchObject([{ id: direct.uploadId, name: "recording.mp4", size: bytes.length }]);
      for (const name of ["stage_upload", "upload_attachment"])
        expect(
          (await sdk.callTool({ name: "find_operation", arguments: { name } })).structuredContent,
        ).toMatchObject({ result: { description: expect.stringContaining("create_upload_url") } });
      // Revoking the credential that requested a URL stops the URL too.
      const orphaned = await uploadUrl({});
      expect(
        (
          await request(`/api/v1/credentials/${token.id}`, {
            method: "DELETE",
            headers: sessionHeaders(),
          })
        ).status,
      ).toBe(200);
      expect(await failure(await putUpload(orphaned.url, bytes))).toEqual({
        status: 401,
        code: "unauthorized",
      });
    } finally {
      await sdk.close();
    }
  });
  it("rejects reused, expired, mismatched, and cross-project upload URLs and grants no read", async () => {
    const project = await newProject(),
      other = await newProject(),
      elsewhere = await client().call("create_ticket", { projectId: other.id, title: "Elsewhere" }),
      bytes = Buffer.from("exact declared bytes");
    const create = (input: Record<string, unknown>) =>
      request(`/api/v1/projects/${project.id}/upload-urls`, {
        method: "POST",
        headers: sessionHeaders(),
        body: JSON.stringify({
          name: "log.txt",
          contentType: "text/plain",
          size: bytes.length,
          ...input,
        }),
      });
    const issue = async (input: Record<string, unknown> = {}) => {
      const response = await create(input);
      expect(response.status, await response.clone().text()).toBe(200);
      return uploadUrlResult.parse(await response.json());
    };
    const once = await issue();
    // The same limits as stage_upload, checked before any URL exists.
    expect(await failure(await create({ size: attachmentLimit + 1 }))).toEqual({
      status: 400,
      code: "validation_error",
    });
    expect(await failure(await create({ contentType: "not a type" }))).toEqual({
      status: 400,
      code: "validation_error",
    });
    // A ticket of another project is not reachable through this project.
    expect(await failure(await create({ ticketId: elsewhere.id }))).toEqual({
      status: 404,
      code: "not_found",
    });
    // A size mismatch, announced or not, stores nothing and leaves the URL usable.
    const longer = Buffer.concat([bytes, Buffer.from("!")]);
    for (const [wrong, length] of [
      [bytes.subarray(1), undefined],
      [longer, undefined],
      [longer, String(bytes.length)],
      [bytes, null],
    ] as const)
      expect(await failure(await putUpload(once.url, wrong, length))).toEqual({
        status: 400,
        code: "invalid_attachment",
      });
    expect((await putUpload(once.url, bytes)).status).toBe(200);
    expect(await failure(await putUpload(once.url, bytes))).toEqual({
      status: 410,
      code: "upload_url_unavailable",
    });
    // While one PUT streams its body, the URL is reserved: a concurrent PUT buffers nothing.
    const held = await issue();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const first = application.app.fetch(
      new Request(held.url, {
        method: "PUT",
        headers: { "Content-Length": String(bytes.length) },
        body: new ReadableStream<Uint8Array>({ start: (controller) => void (stream = controller) }),
        duplex: "half",
      }),
    );
    await vi.waitFor(async () =>
      expect(
        (
          await fixture.database.pool.query("SELECT used_at FROM upload_urls WHERE id = $1", [
            held.uploadId,
          ])
        ).rows[0]?.used_at,
      ).toBeTruthy(),
    );
    expect(await failure(await putUpload(held.url, bytes))).toEqual({
      status: 410,
      code: "upload_url_unavailable",
    });
    stream.enqueue(bytes);
    stream.close();
    expect((await first).status).toBe(200);
    const late = await issue();
    await fixture.database.pool.query(
      "UPDATE upload_urls SET expires_at = now() - interval '1 second' WHERE id = $1",
      [late.uploadId],
    );
    expect(await failure(await putUpload(late.url, bytes))).toEqual({
      status: 410,
      code: "upload_url_unavailable",
    });
    // The URL reads nothing, and an unknown token reaches no upload.
    expect((await application.app.fetch(new Request(once.url))).status).toBe(404);
    expect((await request(attachmentPath(project.id, once.uploadId))).status).toBe(401);
    expect(
      await failure(await putUpload(url(`/api/uploads/kvup_${"A".repeat(43)}`), bytes)),
    ).toEqual({ status: 404, code: "not_found" });
    // The upload belongs to its project: another project cannot claim it.
    expect(
      await httpRejection(
        client().call("create_ticket", {
          projectId: other.id,
          title: "Not here",
          uploads: [once.uploadId],
        }),
      ),
    ).toMatchObject({ status: 404, code: "not_found" });
  });
  it("archives, restores, previews, and deletes a project through HTTP", async () => {
    const project = await newProject();
    const send = (method: string, path: string, body?: unknown) =>
      request(`/api/v1/projects/${project.id}${path}`, {
        method,
        headers: sessionHeaders(),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

    const archived = await send("POST", "/archive", {
      expectedVersion: project.version,
      archived: true,
    });
    expect(archived.status).toBe(200);
    const { version } = z.object({ version: z.number() }).parse(await archived.json());
    expect(await listedProjects()).not.toContain(project.id);
    expect(await listedProjects("?archived=only")).toContain(project.id);
    const blocked = await send("POST", "/tickets", { title: "Not while archived" });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "project_archived" } });
    expect(
      (await send("POST", "/archive", { expectedVersion: version, archived: false })).status,
    ).toBe(200);
    expect(await listedProjects()).toContain(project.id);
    const impact = await send("GET", "/impact");
    expect(impact.status).toBe(200);
    expect(await impact.json()).toMatchObject({ tickets: 0, blockers: [], transfer: null });
    const current = z.object({ version: z.number() }).parse(await (await send("GET", "")).json());
    expect(
      (await send("DELETE", "", { expectedVersion: current.version, confirmKey: project.key }))
        .status,
    ).toBe(200);
    expect((await send("GET", "")).status).toBe(404);
  });
  it("retries a lost write response without creating duplicate work", async () => {
    const project = await newProject();
    let loseResponse = true;
    const api = createClient({
      baseUrl: fixture.config.KANVIL_URL,
      headers: sessionHeaders,
      fetch: async (input, init) => {
        const response = await application.app.fetch(new Request(input, init));
        if (loseResponse) {
          loseResponse = false;
          throw new TypeError("Connection lost after commit");
        }
        return response;
      },
    });
    await api.call("create_ticket", {
      projectId: project.id,
      title: "One ticket after a lost response",
    });
    expect((await client().call("list_tickets", { projectId: project.id })).total).toBe(1);
  });
  it("does not retry custom credential creation after losing its committed response", async () => {
    const project = await newProject();
    let attempts = 0;
    const api = createClient({
      baseUrl: fixture.config.KANVIL_URL,
      headers: sessionHeaders,
      fetch: async (input, init) => {
        attempts++;
        await application.app.fetch(new Request(input, init));
        throw new TypeError("Connection lost after credential creation");
      },
    });
    const name = `Lost response ${crypto.randomUUID()}`;
    await expect(
      api.request("/api/v1/credentials", z.unknown(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, projectIds: [project.id], scopes: ["read"], expiresIn: 3600 }),
      }),
    ).rejects.toThrow("Connection lost");
    expect(attempts).toBe(1);
    expect(
      (await fixture.database.pool.query("SELECT id FROM apikey WHERE name = $1", [name])).rowCount,
    ).toBe(1);
  });
  it("keeps a finite credential default and creates a key without expiry only when asked", async () => {
    const project = await newProject();
    const create = async (expiry: { expiresIn?: number | null }) => {
      const response = await request("/api/v1/credentials", {
        method: "POST",
        headers: sessionHeaders(),
        body: JSON.stringify({
          name: "Expiry consumer",
          projectIds: [project.id],
          scopes: ["read"],
          ...expiry,
        }),
      });
      expect(response.status).toBe(201);
      return z.object({ expiresAt: z.string().nullable() }).parse(await response.json());
    };
    const fallback = await create({});
    expect(fallback.expiresAt).not.toBeNull();
    expect(Number(new Date(fallback.expiresAt ?? 0)) - Date.now()).toBeGreaterThan(89 * 86400000);
    expect((await create({ expiresIn: null })).expiresAt).toBeNull();
  });
  it("provides an abortable parsed event consumer with processed checkpoints", async () => {
    const project = await newProject(),
      controller = new AbortController();
    let opened: (() => void) | undefined, receive: ((event: ChangeEvent) => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const received = new Promise<ChangeEvent>((resolve) => {
      receive = resolve;
    });
    const cursors: string[] = [];
    const consumer = client().subscribe({
      projectId: project.id,
      signal: controller.signal,
      onCursor: (cursor) => {
        cursors.push(cursor);
        opened?.();
      },
      onEvent: (event) => {
        if (event.type === "ticket.created") receive?.(event);
      },
    });
    try {
      await connected;
      const ticket = await client().call("create_ticket", {
        projectId: project.id,
        title: "SDK event delivery",
      });
      expect((await received).ticketId).toBe(ticket.id);
    } finally {
      controller.abort();
      await consumer;
    }
    expect(cursors.length).toBeGreaterThan(0);
  });
  it("notifies credential owners, records provenance, and respects account preferences", async () => {
    const project = await newProject(),
      human = client();
    const ticket = await human.call("create_ticket", {
      projectId: project.id,
      title: "Agent inbox context",
    });
    await human.call("set_subscription", {
      projectId: project.id,
      ticketId: ticket.id,
      enabled: true,
    });
    const before = await request("/api/v1/notifications", { headers: sessionHeaders() });
    const ids = z
      .array(z.object({ id: z.string() }))
      .parse(await before.json())
      .map((row) => row.id);
    await human.call("add_comment", {
      projectId: project.id,
      ticketId: ticket.id,
      body: "My own browser edit",
    });
    const issued = await credential(project.id);
    // Instance administrators retain project access without an explicit membership.
    await fixture.database.pool.query("DELETE FROM project_members WHERE project_id = $1", [
      project.id,
    ]);
    const machine = createClient({
      baseUrl: fixture.config.KANVIL_URL,
      headers: () => ({
        Authorization: `Bearer ${issued.key}`,
        "User-Agent": "codex-mcp-client/0.180.0",
      }),
      fetch: async (input, init) => application.app.fetch(new Request(input, init)),
    });
    await machine.call("add_comment", {
      projectId: project.id,
      ticketId: ticket.id,
      body: "Agent progress",
    });
    const inbox = await request("/api/v1/notifications", { headers: sessionHeaders() });
    const added = z
      .array(
        z.object({ id: z.string(), event: z.object({ data: z.record(z.string(), z.unknown()) }) }),
      )
      .parse(await inbox.json())
      .filter((row) => !ids.includes(row.id));
    expect(added).toHaveLength(1);
    expect(added[0]?.event.data).toMatchObject({
      key: ticket.key,
      title: ticket.title,
      source: { kind: "credential", id: issued.id, agent: "codex" },
    });
    expect(await human.notificationPreferences().queryFn()).toMatchObject({
      inApp: true,
      push: false,
    });
    await expect(machine.setNotificationPreferences({ inApp: false })).rejects.toMatchObject({
      status: 403,
    });
    expect(
      (
        await request("/api/v1/notifications/read", {
          method: "POST",
          headers: { Authorization: `Bearer ${issued.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ids: added.map((row) => row.id) }),
        })
      ).status,
    ).toBe(403);
    try {
      expect(await human.setNotificationPreferences({ inApp: false })).toMatchObject({
        inApp: false,
        push: false,
      });
      await machine.call("add_comment", {
        projectId: project.id,
        ticketId: ticket.id,
        body: "Muted progress",
      });
      const muted = await request("/api/v1/notifications", { headers: sessionHeaders() });
      expect(z.array(z.unknown()).parse(await muted.json())).toHaveLength(ids.length + 1);
    } finally {
      await human.setNotificationPreferences({ inApp: true });
    }
  });
  it("marks Inbox entries unread and dismisses them while keeping their event", async () => {
    const project = await newProject(),
      human = client();
    const ticket = await human.call("create_ticket", {
      projectId: project.id,
      title: "Inbox management",
    });
    await human.call("set_subscription", {
      projectId: project.id,
      ticketId: ticket.id,
      enabled: true,
    });
    const issued = await credential(project.id);
    const machine = createClient({
      baseUrl: fixture.config.KANVIL_URL,
      headers: () => ({ Authorization: `Bearer ${issued.key}` }),
      fetch: async (input, init) => application.app.fetch(new Request(input, init)),
    });
    for (const body of ["First update", "Second update"])
      await machine.call("add_comment", { projectId: project.id, ticketId: ticket.id, body });
    const inbox = async () =>
      (await human.notifications().queryFn()).filter((row) => row.event.ticketId === ticket.id);
    const [second, first] = await inbox();
    if (!first || !second) throw new Error("Both updates should reach the Inbox");
    await human.markNotifications({ ids: [first.id, second.id] });
    expect((await inbox()).every((row) => row.readAt)).toBe(true);
    await human.markNotifications({ ids: [first.id], read: false });
    expect((await inbox()).map((row) => [row.id, row.readAt === null])).toEqual([
      [second.id, false],
      [first.id, true],
    ]);
    const asMachine = (path: string) =>
      request(path, {
        method: "POST",
        headers: { Authorization: `Bearer ${issued.key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [second.id] }),
      });
    expect((await asMachine("/api/v1/notifications/dismiss")).status).toBe(403);
    await human.dismissNotifications({ ids: [second.id] });
    expect((await inbox()).map((row) => row.id)).toEqual([first.id]);
    const stored = await fixture.database.pool.query<{ event_id: string; dismissed: boolean }>(
      "SELECT event_id, dismissed_at IS NOT NULL AS dismissed FROM notifications WHERE id = $1",
      [second.id],
    );
    expect(stored.rows).toEqual([{ event_id: second.event.id, dismissed: true }]);
  });
  it("pages and filters the full accessible Inbox, reports exact totals, and scopes bulk actions with a cutoff", async () => {
    const ownerApi = client();
    const spaceA = await ownerApi.call("create_workspace", {
      name: "Inbox Space A",
      slug: `inbox-a-${crypto.randomUUID().slice(0, 8)}`,
    });
    const spaceB = await ownerApi.call("create_workspace", {
      name: "Inbox Space B",
      slug: `inbox-b-${crypto.randomUUID().slice(0, 8)}`,
    });
    const makeProject = (workspaceId: string, prefix: string) =>
      ownerApi.call("create_project", {
        workspaceId,
        key: `${prefix}${crypto.randomUUID().slice(0, 4).toUpperCase()}`,
        name: `Inbox ${prefix}`,
      });
    const projectA1 = await makeProject(spaceA.id, "A1"),
      projectA2 = await makeProject(spaceA.id, "A2"),
      projectB1 = await makeProject(spaceB.id, "B1");
    const password = "Isolated Inbox pagination password 42!";
    const signInMember = async (label: string) => {
      const email = `${label}-${crypto.randomUUID()}@example.test`;
      const created = await fixture.auth.api.createUser({
        body: { name: label, email, password, role: "user" },
      });
      const login = await request("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fixture.config.KANVIL_URL },
        body: JSON.stringify({ email, password }),
      });
      expect(login.status).toBe(200);
      const userCookie = login.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
      const headers = { Cookie: userCookie, Origin: fixture.config.KANVIL_URL };
      return {
        id: created.user.id,
        email,
        headers,
        api: createClient({
          baseUrl: fixture.config.KANVIL_URL,
          headers: () => headers,
          fetch: async (input, init) => application.app.fetch(new Request(input, init)),
        }),
      };
    };
    const member = await signInMember("inbox-member"),
      otherMember = await signInMember("inbox-other");
    for (const p of [projectA1, projectA2, projectB1]) {
      await ownerApi.call("set_member", {
        projectId: p.id,
        email: member.email,
        role: "writer",
      });
      await ownerApi.call("set_member", {
        projectId: p.id,
        email: otherMember.email,
        role: "writer",
      });
    }
    const ticketA1 = await ownerApi.call("create_ticket", {
        projectId: projectA1.id,
        title: "Mention behind 100 newer entries",
      }),
      ticketDeleted = await ownerApi.call("create_ticket", {
        projectId: projectA1.id,
        title: "Deleted ticket notice",
      }),
      ticketA2 = await ownerApi.call("create_ticket", {
        projectId: projectA2.id,
        title: "Revoked project notice",
      }),
      ticketB1 = await ownerApi.call("create_ticket", {
        projectId: projectB1.id,
        title: "Other workspace notice",
      });
    for (const [p, t] of [
      [projectA1, ticketA1],
      [projectA1, ticketDeleted],
      [projectA2, ticketA2],
      [projectB1, ticketB1],
    ] as const) {
      await member.api.call("set_subscription", {
        projectId: p.id,
        ticketId: t.id,
        enabled: true,
      });
      await otherMember.api.call("set_subscription", {
        projectId: p.id,
        ticketId: t.id,
        enabled: true,
      });
    }
    // 1) Oldest unread mention in Space A / Project A1.
    const mentionComment = await ownerApi.call("add_comment", {
      projectId: projectA1.id,
      ticketId: ticketA1.id,
      body: `[@inbox-member](mention:${member.id}) please review this older thread`,
    });
    const mentionRow = (
      await fixture.database.pool.query<{ id: string }>(
        "SELECT id FROM notifications WHERE user_id = $1 AND project_id = $2 AND category = 'mention'",
        [member.id, projectA1.id],
      )
    ).rows[0]!;
    expect(mentionRow).toBeDefined();

    // 2) Delete a subscribed ticket to generate a ticket.deleted notification in Space A / Project A1.
    await ownerApi.call("delete_ticket", {
      projectId: projectA1.id,
      ticketId: ticketDeleted.id,
      expectedVersion: ticketDeleted.version,
    });

    // 3) Notifications in Project A2 (later revoked) and Space B / Project B1 (read + unread).
    await ownerApi.call("add_comment", {
      projectId: projectA2.id,
      ticketId: ticketA2.id,
      body: "Update in project A2",
    });
    await ownerApi.call("add_comment", {
      projectId: projectB1.id,
      ticketId: ticketB1.id,
      body: "Unread in workspace B",
    });
    await ownerApi.call("add_comment", {
      projectId: projectB1.id,
      ticketId: ticketB1.id,
      body: "Read in workspace B",
    });

    // 4) Insert 105 newer read notifications in Space A / Project A1 with tied timestamps so the
    //    older unread mention sits behind >100 newer entries and paging crosses tied timestamps.
    const tiedAt = new Date(Date.now() + 60_000).toISOString();
    const clockResult = await fixture.database.pool.query<{ base_event: string }>(
      "UPDATE event_clock SET value = value + 105 WHERE id = 1 RETURNING (value - 104)::text AS base_event",
    );
    const startEvent = BigInt(clockResult.rows[0]!.base_event);
    for (let i = 0; i < 105; i++) {
      const eventId = (startEvent + BigInt(i)).toString();
      await fixture.database.pool.query(
        `INSERT INTO events (id, project_id, ticket_id, actor_id, type, data, created_at)
         VALUES ($1, $2, $3, NULL, 'ticket.updated', $4::jsonb, $5::timestamptz)`,
        [
          eventId,
          projectA1.id,
          ticketA1.id,
          JSON.stringify({
            key: ticketA1.key,
            title: ticketA1.title,
            changedFields: ["priority"],
            seq: i,
          }),
          tiedAt,
        ],
      );
      await fixture.database.pool.query(
        `INSERT INTO notifications (user_id, project_id, event_id, category, read_at, inbox, created_at)
         VALUES ($1, $2, $3, 'update', $4::timestamptz, true, $4::timestamptz)`,
        [member.id, projectA1.id, eventId, tiedAt],
      );
    }
    // Mark one workspace B notification read so Clear read in Space A must leave it alone.
    await fixture.database.pool.query(
      `UPDATE notifications SET read_at = now()
       WHERE id = (
         SELECT id FROM notifications WHERE user_id = $1 AND project_id = $2 ORDER BY event_id DESC LIMIT 1
       )`,
      [member.id, projectB1.id],
    );

    const pageEnvelope = z.object({
      items: z.array(
        z.object({
          id: z.string(),
          readAt: z.string().nullable(),
          category: z.string(),
          event: z.object({
            id: z.string(),
            projectId: z.string(),
            type: z.string(),
            data: z.record(z.string(), z.unknown()),
          }),
        }),
      ),
      nextCursor: z.string().nullable(),
      hasMore: z.boolean(),
      cutoff: z.string(),
      counts: z.object({
        matching: z.number(),
        all: z.number(),
        unread: z.number(),
        read: z.number(),
        mentions: z.number(),
        unreadMentions: z.number(),
      }),
    });
    const fetchPage = async (query: string) => {
      const res = await request(`/api/v1/notifications?${query}`, { headers: member.headers });
      expect(res.status).toBe(200);
      const raw: unknown = await res.json();
      expect(Array.isArray(raw)).toBe(false);
      return pageEnvelope.parse(raw);
    };

    // Legacy no-query request still returns a plain array of at most 100 entries.
    const legacy = await request("/api/v1/notifications", { headers: member.headers });
    expect(legacy.status).toBe(200);
    const legacyBody = z.array(z.unknown()).parse(await legacy.json());
    expect(legacyBody.length).toBeLessThanOrEqual(100);

    // Filtered mention + unread query finds the older mention behind 105 newer entries before limiting.
    const mentionPage = await fetchPage(
      `workspaceId=${spaceA.id}&mention=true&unread=true&limit=10`,
    );
    expect(mentionPage.items.map((item) => item.id)).toEqual([mentionRow.id]);
    expect(mentionPage.items[0]?.event.data.commentId).toBe(mentionComment.id);
    expect(mentionPage.counts).toEqual({
      matching: 1,
      all: 108, // 105 read updates + 1 mention + 1 deleted + 1 in A2
      unread: 3, // mention + deleted + A2
      read: 105,
      mentions: 1,
      unreadMentions: 1,
    });

    // Summary (limit=0) gives exact badge totals per workspace for web and native badges.
    const badgeA = await fetchPage(`workspaceId=${spaceA.id}&limit=0`);
    expect(badgeA.items).toEqual([]);
    expect(badgeA.counts.unread).toBe(3);
    const badgeB = await fetchPage(`workspaceId=${spaceB.id}&limit=0`);
    expect(badgeB.counts).toMatchObject({ all: 2, unread: 1, read: 1 });

    // Stable cursor paging across tied timestamps covers all 108 Space A entries with no duplicates or gaps.
    const seenIds: string[] = [];
    let cursor: string | null = null;
    let cutoff: string | undefined;
    do {
      const page = await fetchPage(
        `workspaceId=${spaceA.id}&limit=25${cutoff ? `&cutoff=${cutoff}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      cutoff ??= page.cutoff;
      for (const item of page.items) seenIds.push(item.id);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seenIds).toHaveLength(108);
    expect(new Set(seenIds).size).toBe(108);
    expect(seenIds).toContain(mentionRow.id);

    // Malformed cursor is rejected cleanly.
    const badCursor = await request(
      `/api/v1/notifications?workspaceId=${spaceA.id}&cursor=not-a-valid-cursor`,
      { headers: member.headers },
    );
    expect(badCursor.status).toBe(400);

    // Revoking membership in Project A2 immediately excludes A2 from items, totals, and mutations.
    const a2Row = (
      await fixture.database.pool.query<{ id: string }>(
        "SELECT id FROM notifications WHERE user_id = $1 AND project_id = $2",
        [member.id, projectA2.id],
      )
    ).rows[0]!;
    await ownerApi.call("set_member", {
      projectId: projectA2.id,
      email: member.email,
      role: null,
    });
    const afterRevoke = await fetchPage(`workspaceId=${spaceA.id}&limit=0`);
    expect(afterRevoke.counts).toMatchObject({ all: 107, unread: 2, read: 105 });
    const a2Filter = await fetchPage(`workspaceId=${spaceA.id}&projectId=${projectA2.id}&limit=10`);
    expect(a2Filter.items).toEqual([]);
    expect(a2Filter.counts.all).toBe(0);

    // Concurrent arrival after cutoff must be excluded from Mark all read and Clear read.
    const bulkCutoff = afterRevoke.cutoff;
    await ownerApi.call("add_comment", {
      projectId: projectA1.id,
      ticketId: ticketA1.id,
      body: "Concurrent arrival after cutoff",
    });
    const markAll = await request("/api/v1/notifications/read", {
      method: "POST",
      headers: { ...member.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { workspaceId: spaceA.id }, cutoff: bulkCutoff, read: true }),
    });
    expect(markAll.status).toBe(200);
    expect(await markAll.json()).toMatchObject({ ok: true, count: 2, cutoff: bulkCutoff });

    // Only the concurrent arrival remains unread in Space A; Space B, other account, and revoked A2 stay untouched.
    const afterMarkAll = await fetchPage(`workspaceId=${spaceA.id}&unread=true&limit=10`);
    expect(afterMarkAll.items).toHaveLength(1);
    expect(afterMarkAll.counts).toMatchObject({ all: 108, unread: 1, read: 107 });
    expect((await fetchPage(`workspaceId=${spaceB.id}&limit=0`)).counts.unread).toBe(1);
    const otherUnread = await request(`/api/v1/notifications?workspaceId=${spaceA.id}&limit=0`, {
      headers: otherMember.headers,
    });
    expect(pageEnvelope.parse(await otherUnread.json()).counts.unread).toBeGreaterThan(0);
    const a2DbAfterMark = await fixture.database.pool.query<{ read_at: string | null }>(
      "SELECT read_at FROM notifications WHERE id = $1",
      [a2Row.id],
    );
    expect(a2DbAfterMark.rows[0]?.read_at).toBeNull();

    // Clear read with cutoff dismisses all 107 pre-cutoff read entries (>100!) without dismissing
    // later arrivals, Workspace B, revoked A2, or deleting event history.
    const clearRead = await request("/api/v1/notifications/dismiss", {
      method: "POST",
      headers: { ...member.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: { workspaceId: spaceA.id, unread: false },
        cutoff: bulkCutoff,
      }),
    });
    expect(clearRead.status).toBe(200);
    expect(await clearRead.json()).toMatchObject({ ok: true, count: 107, cutoff: bulkCutoff });
    const afterClear = await fetchPage(`workspaceId=${spaceA.id}&limit=10`);
    expect(afterClear.items).toHaveLength(1);
    expect(afterClear.counts).toMatchObject({ all: 1, unread: 1, read: 0 });
    expect((await fetchPage(`workspaceId=${spaceB.id}&limit=0`)).counts).toMatchObject({
      all: 2,
      unread: 1,
      read: 1,
    });
    const mentionHistory = await fixture.database.pool.query<{
      dismissed: boolean;
      event_exists: boolean;
    }>(
      `SELECT n.dismissed_at IS NOT NULL AS dismissed,
              EXISTS (SELECT 1 FROM events e WHERE e.id = n.event_id) AS event_exists
       FROM notifications n WHERE n.id = $1`,
      [mentionRow.id],
    );
    expect(mentionHistory.rows).toEqual([{ dismissed: true, event_exists: true }]);
  });
  it("reads Linear for an import over HTTP without returning the credentials", async () => {
    const source = await startImportSources(),
      token = "lin_api_http_fixture_secret",
      linear = { provider: "linear", token };
    const sourced = await createApplication(fixture.database, {
      ...fixture.config,
      KANVIL_LINEAR_API_URL: source.linearUrl,
      KANVIL_DELIVERY_ALLOW_PRIVATE: true,
    });
    try {
      const { workspaceId } = await newProject();
      const call = (path: string, body: unknown) =>
        sourced.app.fetch(
          new Request(url(path), {
            method: "POST",
            headers: sessionHeaders(),
            body: JSON.stringify(body),
          }),
        );
      const listed = await call(`/api/v1/workspaces/${workspaceId}/import-sources/projects`, {
        source: linear,
      });
      expect(listed.status).toBe(200);
      const teams = await listed.text();
      expect(z.array(z.object({ key: z.string() })).parse(JSON.parse(teams))[0]?.key).toBe("ENG");
      expect(teams).not.toContain(token);
      const staged = await call(`/api/v1/workspaces/${workspaceId}/imports/source`, {
        key: "LINHTTP",
        name: "From Linear",
        source: linear,
        sourceProject: "lin-team",
        includeComments: false,
      });
      expect(staged.status).toBe(200);
      const run = await staged.text();
      expect(JSON.parse(run)).toMatchObject({ status: "previewed", counts: { tickets: 3 } });
      expect(run).not.toContain(token);
      expect(source.requests.every((sent) => sent.authorization === token)).toBe(true);
      const document = z
        .object({ paths: z.record(z.string(), z.unknown()) })
        .parse(await (await request("/api/openapi.json")).json());
      expect(document.paths["/api/v1/workspaces/{workspaceId}/imports/source"]).toBeDefined();
    } finally {
      await sourced.close();
      await source.close();
    }
  });

  it("creates ticket batches over HTTP, documents them in OpenAPI, and enforces validation", async () => {
    const project = await newProject();
    const document = z
      .object({ paths: z.record(z.string(), z.unknown()) })
      .parse(await (await request("/api/openapi.json")).json());
    expect(document.paths["/api/v1/projects/{projectId}/tickets/batch"]).toMatchObject({
      post: {
        operationId: "create_tickets",
        description: expect.stringContaining("{{ref:<ref>}}"),
        requestBody: {
          content: {
            "application/json": {
              schema: {
                properties: {
                  tickets: { maxItems: 50 },
                },
              },
            },
          },
        },
      },
    });

    const path = `/api/v1/projects/${project.id}/tickets/batch`;
    const requestId = crypto.randomUUID();
    const payload = {
      requestId,
      tickets: [
        {
          ref: "a",
          title: "First over HTTP",
          description: "Linked with {{ref:b}}",
          blockedBy: ["ref:b"],
        },
        {
          ref: "b",
          title: "Second over HTTP",
          acceptanceCriteria: "Unblocks {{ref:a}}",
        },
      ],
    };
    const first = await request(path, {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(200);
    const created = z
      .array(
        z.object({ ref: z.string(), id: z.uuid(), key: z.string(), version: z.number().int() }),
      )
      .parse(await first.json());
    expect(created.map((item) => item.ref)).toEqual(["a", "b"]);

    const retried = await request(path, {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify(payload),
    });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual(created);

    const invalid = await request(path, {
      method: "POST",
      headers: sessionHeaders(),
      body: JSON.stringify({
        tickets: [{ ref: "bad", title: "Unknown ref", description: "Missing {{ref:nope}}" }],
      }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      error: {
        code: "validation_error",
        details: expect.arrayContaining([
          expect.objectContaining({
            path: "tickets.0.description",
            message: expect.stringContaining("bad"),
          }),
        ]),
      },
    });
  });
});
