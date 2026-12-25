import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { errorSchema, isOperation, operations } from "@kanvil/contracts";
import { eventAgent } from "@kanvil/contracts/agents";
import { z } from "zod";
import { createApplication } from "./app.ts";
import { createFixture } from "./test-fixture.ts";

const core = [
  "add_comment",
  "add_evidence",
  "claim_ticket",
  "create_ticket",
  "get_ticket",
  "list_eligible_tickets",
  "list_my_work",
  "release_claim",
  "renew_claim",
  "resolve_ticket",
  "search_tickets",
  "update_ticket",
];
const discovery = ["find_operation", "read_operation", "run_operation"];
const writeLimit = 2;

const resultOf = (response: Awaited<ReturnType<Client["callTool"]>>) => {
  expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  // Clients that read only `content` get the same result as `structuredContent`.
  const content = z.array(z.object({ type: z.literal("text"), text: z.string() }));
  const [text] = content.length(1).parse(response.content);
  expect(text!.text).not.toMatch(/completed\.$/);
  expect(JSON.parse(text!.text)).toEqual(response.structuredContent);
  return z.object({ result: z.unknown() }).parse(response.structuredContent).result;
};
const errorOf = (response: Awaited<ReturnType<Client["callTool"]>>) => {
  expect(response.isError).toBe(true);
  const [content] = z.array(z.object({ text: z.string() })).parse(response.content);
  return errorSchema.parse(JSON.parse(content!.text)).error;
};

const rowsOf = (result: unknown) =>
  z.object({ items: z.array(z.record(z.string(), z.unknown())) }).parse(result).items;
// The paths of keys holding null, [], or {}, at any depth.
const emptyKeys = (value: unknown, path = "result"): string[] => {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, field]: [string, unknown]) => {
    const empty = field === null || (typeof field === "object" && Object.keys(field).length === 0);
    return empty && !Array.isArray(value) ? [`${path}.${key}`] : emptyKeys(field, `${path}.${key}`);
  });
};

const run = (client: Client, tool: string, name: string, input: Record<string, unknown>) =>
  client.callTool({ name: tool, arguments: { name, input } });

describe("MCP tool list", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>,
    application: Awaited<ReturnType<typeof createApplication>>,
    owner: Awaited<ReturnType<typeof application.domain.actor>>,
    project: Awaited<ReturnType<typeof application.domain.execute<"create_project">>>,
    agent: Client,
    reader: Client;
  const connections: Client[] = [];

  const connect = async (token: string, headers: Record<string, string> = {}) => {
    const client = new Client({ name: "kanvil-mcp-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", fixture.config.KANVIL_URL), {
        requestInit: { headers: { ...headers, Authorization: `Bearer ${token}` } },
        fetch: async (input, init) => application.app.fetch(new Request(input, init)),
      }),
    );
    connections.push(client);
    return client;
  };
  const keyFor = async (permissions: string[]) =>
    (
      await fixture.auth.api.createApiKey({
        body: {
          userId: owner.id,
          name: "MCP test",
          metadata: { projectIds: [project.id] },
          permissions: { kanvil: permissions },
          expiresIn: 3600,
          rateLimitEnabled: false,
        },
      })
    ).key;
  // Each OAuth client has its own write budget.
  const tokenFor = async (clientId: string) =>
    (
      await fixture.auth.api.signJWT({
        body: {
          payload: {
            sub: owner.id,
            aud: `${fixture.config.KANVIL_URL}/mcp`,
            iss: (await fixture.auth.$context).baseURL,
            client_id: clientId,
            scope: "kanvil:read kanvil:write",
            exp: Math.floor(Date.now() / 1000) + 300,
          },
        },
      })
    ).token;
  const webUrl = (ticketId: unknown) =>
    `${fixture.config.KANVIL_URL}/projects/${project.id}/tickets/${String(ticketId)}`;
  beforeAll(async () => {
    fixture = await createFixture();
    application = await createApplication(fixture.database, {
      ...fixture.config,
      KANVIL_SESSION_WRITE_LIMIT: writeLimit,
    });
    // An OAuth token is verified against the issuer's published keys, which this application serves.
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      application.app.fetch(new Request(input, init)),
    );
    const created = await fixture.auth.api.createUser({
      body: {
        name: "MCP owner",
        email: `${crypto.randomUUID()}@example.test`,
        password: "Isolated MCP password 42!",
        role: "user",
      },
    });
    owner = await application.domain.actor(created.user.id);
    project = await application.domain.execute(
      "create_project",
      { key: `M${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "MCP project" },
      owner,
    );
    agent = await connect(await keyFor(["read", "write", "claim", "admin"]));
    reader = await connect(await keyFor(["read"]));
  });
  afterAll(async () => {
    await Promise.all(connections.map((client) => client.close()));
    vi.unstubAllGlobals();
    await application?.close();
    await fixture?.close();
  });

  it("lists only the core and discovery tools, without output schemas, in a bounded size", async () => {
    const { tools } = await agent.listTools();
    expect(tools.map((tool) => tool.name).toSorted()).toEqual([...core, ...discovery].toSorted());
    expect(tools.filter((tool) => tool.outputSchema).map((tool) => tool.name)).toEqual([]);
    expect(JSON.stringify(tools).length).toBeLessThan(25_000);
    expect(tools.find((tool) => tool.name === "create_ticket")).toMatchObject({
      description: expect.stringContaining("`blockedBy` lists up to 200"),
      inputSchema: { properties: { blockedBy: { maxItems: 200 } } },
    });
    for (const tool of tools)
      if (isOperation(tool.name))
        expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).toEqual(
          Object.keys(operations[tool.name].input.shape),
        );
    const annotations = new Map(tools.map((tool) => [tool.name, tool.annotations]));
    expect(annotations.get("find_operation")).toMatchObject({ readOnlyHint: true });
    const description = tools.find((tool) => tool.name === "find_operation")?.description;
    expect(description).toContain("15");
    expect(description).toContain("total");
    expect(description).toMatch(/narrow/i);
    expect(annotations.get("read_operation")).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
    });
    expect(annotations.get("run_operation")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it("claims a named ticket in one tool call by its keys", async () => {
    const created = await application.domain.execute(
      "create_ticket",
      {
        projectId: project.id,
        title: "One-call claim",
        description: "Claim without a lookup.",
        acceptanceCriteria: "The claim returns the ticket.",
        difficulty: "low",
        automationReady: true,
      },
      owner,
    );
    const claimed = resultOf(
      await agent.callTool({
        name: "claim_ticket",
        arguments: { projectId: project.key, ticketId: created.key, workerId: "mcp-worker" },
      }),
    );
    expect(claimed).toMatchObject({
      ticketId: created.id,
      ticket: {
        status: "in_progress",
        claimRequired: true,
        version: created.version + 1,
        description: created.description,
        acceptanceCriteria: created.acceptanceCriteria,
        url: webUrl(created.id),
      },
    });
    expect(claimed).not.toHaveProperty("url");
  });

  it("tells agents how to work a ticket and names only listed tools", async () => {
    const { tools } = await agent.listTools();
    const instructions = agent.getInstructions() ?? "";
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions.length).toBeLessThanOrEqual(600);
    const mentioned = instructions.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
    expect(mentioned).toEqual(expect.arrayContaining(discovery));
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(mentioned));
  });

  it("reads through read_operation with the result of a direct call, and refuses writes", async () => {
    const ticket = await application.domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Read through discovery" },
      owner,
    );
    expect(
      resultOf(
        await run(agent, "read_operation", "list_workflow_states", { projectId: project.id }),
      ),
    ).toEqual(
      await application.domain.execute("list_workflow_states", { projectId: project.id }, owner),
    );
    const subject = { projectId: project.id, ticketId: ticket.id };
    const direct = resultOf(await agent.callTool({ name: "get_ticket", arguments: subject }));
    expect(resultOf(await run(agent, "read_operation", "get_ticket", subject))).toEqual(direct);

    const write = { projectId: project.id, name: "Not created" };
    expect(
      errorOf(await run(agent, "read_operation", "create_project_label", write)),
    ).toMatchObject({
      status: 400,
      code: "invalid_request",
      message: expect.stringContaining("run_operation"),
    });
    expect(
      await application.domain.execute("list_project_labels", { projectId: project.id }, owner),
    ).toEqual([]);
  });

  it("writes through run_operation with the checks of a direct call, and refuses reads", async () => {
    const created = resultOf(
      await run(agent, "run_operation", "create_project_label", {
        projectId: project.id,
        name: "Discovered",
      }),
    );
    expect(created).toMatchObject({ name: "Discovered" });
    expect(
      await application.domain.execute("list_project_labels", { projectId: project.id }, owner),
    ).toMatchObject([{ name: "Discovered" }]);

    const input = { projectId: project.id, title: "Denied without write scope" };
    const denied = errorOf(await run(reader, "run_operation", "create_ticket", input));
    expect(denied).toMatchObject({ status: 403, code: "insufficient_scope" });
    expect(denied).toEqual(
      errorOf(await reader.callTool({ name: "create_ticket", arguments: input })),
    );
    expect(
      errorOf(await run(agent, "run_operation", "list_workflow_states", { projectId: project.id })),
    ).toMatchObject({
      status: 400,
      code: "invalid_request",
      message: expect.stringContaining("read_operation"),
    });
  });

  it("refuses input keys an operation does not take in every tool, and leaves HTTP's refusal alone", async () => {
    // `constructor` exists on every object, so a plain property lookup would accept it.
    for (const key of ["labels", "constructor"])
      expect(
        errorOf(
          await run(agent, "read_operation", "list_tickets", {
            projectId: project.id,
            [key]: ["none"],
          }),
        ),
      ).toMatchObject({
        status: 400,
        code: "invalid_request",
        message: expect.stringMatching(new RegExp(`take ${key}\\b.*\\blabel\\b`)),
      });

    const name = `Unwritten ${crypto.randomUUID()}`.slice(0, 40);
    expect(
      errorOf(
        await run(agent, "run_operation", "create_project_label", {
          projectId: project.id,
          name,
          colour: "red",
        }),
      ),
    ).toMatchObject({
      status: 400,
      code: "invalid_request",
      message: expect.stringMatching(/take colour\b.*\bcolor\b/),
    });
    expect(
      await application.domain.execute("list_project_labels", { projectId: project.id }, owner),
    ).not.toContainEqual(expect.objectContaining({ name }));

    // A direct tool refuses the same way, and its valid keys still arrive.
    expect(
      errorOf(
        await agent.callTool({
          name: "search_tickets",
          arguments: { q: "zzz", labels: ["none"] },
        }),
      ),
    ).toMatchObject({
      status: 400,
      code: "invalid_request",
      message: expect.stringMatching(/take labels\b.*\bq\b/),
    });
    const ticket = { projectId: project.id, title: `Unwritten ${crypto.randomUUID()}` };
    expect(
      errorOf(
        await agent.callTool({ name: "create_ticket", arguments: { ...ticket, labelz: ["x"] } }),
      ),
    ).toMatchObject({
      status: 400,
      code: "invalid_request",
      message: expect.stringMatching(/take labelz\b.*\blabels\b/),
    });
    expect(
      await application.domain.execute(
        "list_tickets",
        { projectId: project.id, q: ticket.title },
        owner,
      ),
    ).toMatchObject({ total: 0 });
    expect(
      resultOf(
        await agent.callTool({
          name: "create_ticket",
          arguments: { ...ticket, priority: "high" },
        }),
      ),
    ).toMatchObject({ title: ticket.title, priority: "high" });

    const response = await application.app.fetch(
      new Request(
        `${fixture.config.KANVIL_URL}/api/v1/projects/${project.id}/tickets?labels=none`,
        {
          headers: { Authorization: `Bearer ${await keyFor(["read"])}` },
        },
      ),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "validation_error" } });
  });

  it("answers an unknown name with not_found in every discovery tool", async () => {
    // `constructor` exists on every object, so a plain property lookup would find it.
    for (const name of ["no_such_operation", "constructor"]) {
      for (const response of [
        await run(agent, "read_operation", name, {}),
        await run(agent, "run_operation", name, {}),
        await agent.callTool({ name: "find_operation", arguments: { name } }),
      ])
        expect(errorOf(response)).toMatchObject({ status: 404, code: "not_found" });
    }
  });

  const search = async (query: string) => {
    const result = resultOf(await agent.callTool({ name: "find_operation", arguments: { query } }));
    return z
      .object({
        operations: z.array(z.object({ name: z.string(), access: z.string() })),
        total: z.number().optional(),
      })
      .parse(result);
  };

  it("describes every operation through find_operation", async () => {
    const setup = await search("workspace project list create");
    expect(setup.operations).toHaveLength(15);
    expect(setup.total).toBeGreaterThan(15);

    const found = await search("WORKFLOW state");
    expect(found.operations).toContainEqual(
      expect.objectContaining({ name: "list_workflow_states", access: "read" }),
    );
    expect(found.operations).toContainEqual(
      expect.objectContaining({ name: "create_workflow_state", access: "write" }),
    );
    expect(found.operations.map((row) => row.name)).not.toContain("get_ticket");

    for (const name of Object.keys(operations).filter(isOperation)) {
      const spec = operations[name];
      expect(
        resultOf(await agent.callTool({ name: "find_operation", arguments: { name } })),
        name,
      ).toMatchObject({
        name,
        description: spec.description,
        method: spec.method,
        scope: spec.scope,
        access: spec.method === "GET" ? "read" : "write",
        inputSchema: { type: "object" },
      });
    }
  });

  it("answers lists with summary rows unless asked for full ones, and leaves HTTP's default alone", async () => {
    const title = `Summary ${crypto.randomUUID()}`;
    const { id } = await application.domain.execute(
      "create_ticket",
      {
        projectId: project.id,
        title,
        assigneeId: owner.id,
        description: "Body",
        acceptanceCriteria: "Criteria",
      },
      owner,
    );
    const url = webUrl(id);
    const listInput = { projectId: project.id, q: title };
    const read = (view: object) => ({
      list: run(agent, "read_operation", "list_tickets", { ...listInput, ...view }),
      search: agent.callTool({ name: "search_tickets", arguments: { q: title, ...view } }),
      runnerSearch: run(agent, "read_operation", "search_tickets", { q: title, ...view }),
    });
    const summaries = read({}),
      full = read({ view: "full" });

    const [summaryRow] = rowsOf(resultOf(await summaries.list));
    expect(summaryRow).toMatchObject({ title, url });
    expect(summaryRow).not.toHaveProperty("description");
    expect(summaryRow).not.toHaveProperty("assigneeId");
    const [listRow] = rowsOf(
      resultOf(
        await run(agent, "read_operation", "list_tickets", {
          ...listInput,
          view: "list",
        }),
      ),
    );
    expect(listRow).toMatchObject({ title, assigneeId: owner.id, url });
    expect(listRow).not.toHaveProperty("description");
    // My work has always returned the full body to agents unless they opt in.
    const work = await agent.callTool({ name: "list_my_work", arguments: { q: title } });
    expect(rowsOf(resultOf(work))).toMatchObject([
      { title, description: "Body", acceptanceCriteria: "Criteria", url },
    ]);
    expect(rowsOf(resultOf(await full.list))).toMatchObject([
      { title, description: "Body", acceptanceCriteria: "Criteria", url },
    ]);
    for (const summary of [await summaries.search, await summaries.runnerSearch]) {
      const [row] = rowsOf(resultOf(summary));
      expect(row?.ticket).toMatchObject({ title, url });
      expect(row?.ticket).not.toHaveProperty("description");
    }
    for (const whole of [await full.search, await full.runnerSearch])
      expect(rowsOf(resultOf(whole))).toMatchObject([
        { ticket: { title, description: "Body", acceptanceCriteria: "Criteria", url } },
      ]);
    // search_workspace's summary row is the only one of its views with `number`.
    expect(
      rowsOf(resultOf(await run(agent, "read_operation", "search_workspace", { q: title }))),
    ).toMatchObject([{ ticket: { title, number: expect.any(Number), url } }]);

    // What a client reads about the default matches what the server does.
    const { tools } = await agent.listTools();
    expect(
      tools.find((tool) => tool.name === "search_tickets")?.inputSchema.properties?.view,
    ).toMatchObject({ default: "summary" });
    expect(
      resultOf(
        await agent.callTool({ name: "find_operation", arguments: { name: "list_tickets" } }),
      ),
    ).toMatchObject({ inputSchema: { properties: { view: { default: "summary" } } } });

    const response = await application.app.fetch(
      new Request(`${fixture.config.KANVIL_URL}/api/v1/projects/${project.id}/tickets?q=${title}`, {
        headers: { Authorization: `Bearer ${await keyFor(["read"])}` },
      }),
    );
    const httpRows = rowsOf(await response.json());
    expect(httpRows).toMatchObject([
      {
        title,
        description: "Body",
        acceptanceCriteria: "Criteria",
        assigneeId: owner.id,
        dueAt: null,
      },
    ]);
    expect(httpRows[0]).not.toHaveProperty("url");
  });

  it("leaves out the ticket bodies of a tool that takes them, and only those", async () => {
    const body = { description: "Sent body", acceptanceCriteria: "Sent criteria" };
    const created = z
      .object({ id: z.string(), version: z.number() })
      .loose()
      .parse(
        resultOf(
          await agent.callTool({
            name: "create_ticket",
            arguments: {
              projectId: project.id,
              title: "Echoless",
              labels: ["echo"],
              scopes: ["server"],
              holdReason: "Held",
              ...body,
            },
          }),
        ),
      );
    expect(created).toMatchObject({
      key: expect.any(String),
      projectId: project.id,
      version: 1,
      labels: ["echo"],
      scopes: ["server"],
      automationReady: false,
      holdReason: "Held",
      url: webUrl(created.id),
    });
    expect(created).not.toHaveProperty("description");
    expect(created).not.toHaveProperty("acceptanceCriteria");

    const subject = { projectId: project.id, ticketId: created.id };
    const updated = resultOf(
      await agent.callTool({
        name: "update_ticket",
        arguments: { ...subject, expectedVersion: 1, changes: { priority: "high" } },
      }),
    );
    expect(updated).toMatchObject({ priority: "high", version: 2, url: webUrl(created.id) });
    expect(updated).not.toHaveProperty("description");
    // Nested in an array, through a runner.
    const [bulk] = z.array(z.unknown()).parse(
      resultOf(
        await run(agent, "run_operation", "bulk_update_tickets", {
          projectId: project.id,
          tickets: [{ ticketId: created.id, expectedVersion: 2 }],
          changes: { priority: "low" },
        }),
      ),
    );
    expect(bulk).toMatchObject({ priority: "low", version: 3, url: webUrl(created.id) });
    expect(bulk).not.toHaveProperty("acceptanceCriteria");

    // Nothing the caller sent: the body stays, on tickets from reads and from other writes.
    const expected = { ticket: { ...body, url: webUrl(created.id) } };
    expect(
      resultOf(await agent.callTool({ name: "get_ticket", arguments: subject })),
    ).toMatchObject(expected);
    expect(resultOf(await run(agent, "read_operation", "get_ticket", subject))).toMatchObject(
      expected,
    );
    expect(resultOf(await run(agent, "run_operation", "duplicate_ticket", subject))).toMatchObject(
      body,
    );
    // A project's description is not a ticket body, though update_project takes it.
    expect(
      resultOf(
        await run(agent, "run_operation", "update_project", {
          projectId: project.id,
          expectedVersion: project.version,
          name: project.name,
          description: "Project text",
        }),
      ),
    ).toMatchObject({ description: "Project text" });
  });

  it("links tickets only, and keeps the address a resource already has", async () => {
    const { id } = await application.domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Linked" },
      owner,
    );
    const subject = { projectId: project.id, ticketId: id };
    const evidence = { kind: "test", title: "Run", url: "https://example.test/run" };
    expect(
      resultOf(
        await agent.callTool({ name: "add_evidence", arguments: { ...subject, ...evidence } }),
      ),
    ).toMatchObject(evidence);
    expect(
      resultOf(
        await agent.callTool({ name: "add_comment", arguments: { ...subject, body: "Note" } }),
      ),
    ).not.toHaveProperty("url");
    const activity = rowsOf(resultOf(await run(agent, "read_operation", "list_activity", subject)));
    expect(activity).toHaveLength(3);
    for (const event of activity) expect(event).not.toHaveProperty("url");
    const projects = z
      .array(z.record(z.string(), z.unknown()))
      .parse(resultOf(await run(agent, "read_operation", "list_projects", {})));
    expect(projects).toMatchObject([{ id: project.id }]);
    expect(projects[0]).not.toHaveProperty("url");
  });

  it("drops null and empty keys from operation results, and keeps false, 0, and empty strings", async () => {
    const { id } = await application.domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Sparse" },
      owner,
    );
    const subject = { projectId: project.id, ticketId: id };
    const replies = [
      await agent.callTool({ name: "get_ticket", arguments: subject }),
      await run(agent, "read_operation", "get_ticket", subject),
      await run(agent, "read_operation", "list_tickets", {
        projectId: project.id,
        view: "full",
      }),
    ].map(resultOf);
    for (const reply of replies) expect(emptyKeys(reply)).toEqual([]);
    const { ticket } = z.object({ ticket: z.record(z.string(), z.unknown()) }).parse(replies[0]);
    expect(ticket).toMatchObject({ archived: false, description: "", acceptanceCriteria: "" });
    expect(ticket).not.toHaveProperty("assigneeId");
    expect(replies[0]).not.toHaveProperty("claim");

    // An empty page keeps its count, and a write through the runner follows the same rule.
    expect(
      resultOf(
        await run(agent, "read_operation", "list_tickets", {
          projectId: project.id,
          q: crypto.randomUUID(),
        }),
      ),
    ).toEqual({ total: 0 });
    expect(
      emptyKeys(resultOf(await run(agent, "run_operation", "duplicate_ticket", subject))),
    ).toEqual([]);

    // An input schema is not a result: a default of null or [] is what a caller needs to read.
    expect(
      resultOf(
        await agent.callTool({ name: "find_operation", arguments: { name: "create_ticket" } }),
      ),
    ).toMatchObject({
      inputSchema: { properties: { assigneeId: { default: null }, labels: { default: [] } } },
    });
  });

  it("labels what an agent writes with the agent, and what its account writes with none", async () => {
    const claude = await connect(await keyFor(["read", "write"]), { "X-Kanvil-Agent": "Claude" }),
      codex = await connect(await tokenFor("mcp-agent-client"), {
        "User-Agent": "codex-mcp-client/0.180.0",
      }),
      target = { projectId: project.id };
    await claude.callTool({ name: "create_ticket", arguments: { ...target, title: "By Claude" } });
    const { tickets } = await application.domain.snapshot(owner, project.id),
      ticket = tickets.find((row) => row.title === "By Claude")!;
    const on = { ...target, ticketId: ticket.id };
    await claude.callTool({ name: "add_comment", arguments: { ...on, body: "Labelled note" } });
    await codex.callTool({
      name: "add_evidence",
      arguments: { ...on, kind: "test", title: "Run", url: "https://example.test/run" },
    });
    await application.domain.execute("add_comment", { ...on, body: "Labelled note" }, owner);

    expect(ticket).toMatchObject({ createdBy: owner.id, createdByAgent: "claude" });
    const comments = await application.domain.execute("list_comments", on, owner);
    expect(comments.items.map((row) => [row.actorId, row.agent])).toEqual([
      [owner.id, "claude"],
      [owner.id, null],
    ]);
    expect(await application.domain.execute("list_evidence", on, owner)).toMatchObject([
      { agent: "codex" },
    ]);
    const activity = await application.domain.execute("list_activity", on, owner);
    expect(activity.items.map((event) => [event.type, eventAgent(event)])).toEqual([
      ["comment.created", null],
      ["evidence.added", "codex"],
      ["comment.created", "claude"],
      ["ticket.created", "claude"],
    ]);
    const found = await application.domain.execute(
      "search_workspace",
      { q: "Labelled note", type: "comment" },
      owner,
    );
    expect(new Set(found.items.map((hit) => hit.agent))).toEqual(new Set(["claude", null]));
  });

  it("counts OAuth writes through run_operation, but not reads or refusals", async () => {
    const oauth = await connect(await tokenFor("mcp-test-client"));
    const write = () =>
      run(oauth, "run_operation", "add_relation", {
        projectId: project.id,
        ticketId: "not-a-ticket",
        targetId: "not-a-ticket",
        type: "related",
      });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      resultOf(await run(oauth, "read_operation", "list_projects", {}));
      expect(errorOf(await run(oauth, "run_operation", "no_such_operation", {})).code).toBe(
        "not_found",
      );
      expect(errorOf(await run(oauth, "run_operation", "list_projects", {})).code).toBe(
        "invalid_request",
      );
      expect(
        errorOf(await run(oauth, "run_operation", "add_relation", { misspelled: true })).code,
      ).toBe("invalid_request");
      expect(
        errorOf(
          await oauth.callTool({
            name: "create_ticket",
            arguments: { projectId: project.id, title: "Refused", labelz: ["x"] },
          }),
        ).code,
      ).toBe("invalid_request");
    }
    for (let attempt = 0; attempt < writeLimit; attempt += 1)
      expect(errorOf(await write()).code).toBe("not_found");
    expect(errorOf(await write())).toMatchObject({ status: 429, code: "rate_limited" });
  });

  it("discovers and runs create_tickets atomically with mutual refs, blockers, validation, and requestId retries", async () => {
    const listed = z
      .object({
        operations: z.array(z.object({ name: z.string(), access: z.string() })),
      })
      .parse(
        resultOf(
          await agent.callTool({ name: "find_operation", arguments: { query: "create_tickets" } }),
        ),
      );
    expect(listed.operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "create_tickets", access: "write" }),
      ]),
    );
    const described = resultOf(
      await agent.callTool({ name: "find_operation", arguments: { name: "create_tickets" } }),
    );
    expect(described).toMatchObject({
      name: "create_tickets",
      access: "write",
      method: "POST",
      scope: "write",
      description: expect.stringContaining("{{ref:"),
      inputSchema: {
        properties: {
          tickets: { maxItems: 50 },
        },
      },
    });
    expect(
      errorOf(await run(agent, "read_operation", "create_tickets", { projectId: project.id })),
    ).toMatchObject({ status: 400, code: "invalid_request" });

    const beforeTotal = (
      await application.domain.execute("list_tickets", { projectId: project.id }, owner)
    ).total;
    const requestId = crypto.randomUUID();
    const batchInput = {
      projectId: project.id,
      requestId,
      tickets: [
        {
          ref: "second",
          title: "Follow-up task",
          description: "Depends on {{ref:first}}.",
          acceptanceCriteria: "Verify {{ref:first}} before closing {{ref:second}}.",
          holdReason: "Waiting on {{ref:first}}",
          blockedBy: ["ref:first"],
        },
        {
          ref: "first",
          title: "Foundation task",
          description: "Unblocks {{ref:second}}.",
          acceptanceCriteria: "Referenced by {{ref:second}}.",
        },
      ],
    };
    const created = z
      .array(
        z.object({
          ref: z.string(),
          id: z.uuid(),
          key: z.string(),
          version: z.number().int(),
        }),
      )
      .parse(resultOf(await run(agent, "run_operation", "create_tickets", batchInput)));
    expect(created.map((item) => item.ref)).toEqual(["second", "first"]);
    const [secondRef, firstRef] = created;
    expect(secondRef!.version).toBe(1);
    expect(firstRef!.version).toBe(1);

    const secondTicket = await application.domain.execute(
      "get_ticket",
      { projectId: project.id, ticketId: secondRef!.id },
      owner,
    );
    const firstTicket = await application.domain.execute(
      "get_ticket",
      { projectId: project.id, ticketId: firstRef!.id },
      owner,
    );
    expect(secondTicket.ticket).toMatchObject({
      description: `Depends on ${firstRef!.key}.`,
      acceptanceCriteria: `Verify ${firstRef!.key} before closing ${secondRef!.key}.`,
      holdReason: `Waiting on ${firstRef!.key}`,
    });
    expect(firstTicket.ticket).toMatchObject({
      description: `Unblocks ${secondRef!.key}.`,
      acceptanceCriteria: `Referenced by ${secondRef!.key}.`,
    });
    const rels = await application.domain.execute(
      "list_relations",
      { projectId: project.id, ticketId: secondRef!.id },
      owner,
    );
    expect(rels).toEqual([
      expect.objectContaining({
        type: "blocks",
        sourceId: firstRef!.id,
        targetId: secondRef!.id,
      }),
    ]);

    // Retrying with the same requestId returns the same tickets without creating duplicates.
    const retried = resultOf(await run(agent, "run_operation", "create_tickets", batchInput));
    expect(retried).toEqual(created);
    expect(
      (await application.domain.execute("list_tickets", { projectId: project.id }, owner)).total,
    ).toBe(beforeTotal + 2);

    // Invalid batches reject with errors naming the item and create nothing.
    const unknownRefError = errorOf(
      await run(agent, "run_operation", "create_tickets", {
        projectId: project.id,
        tickets: [{ ref: "orphan", title: "Bad ref", description: "See {{ref:ghost}}" }],
      }),
    );
    expect(unknownRefError.code).toBe("validation_error");
    expect(JSON.stringify(unknownRefError)).toContain("orphan");
    expect(JSON.stringify(unknownRefError)).toContain("ghost");

    const duplicateRefError = errorOf(
      await run(agent, "run_operation", "create_tickets", {
        projectId: project.id,
        tickets: [
          { ref: "dup", title: "First" },
          { ref: "dup", title: "Second" },
        ],
      }),
    );
    expect(duplicateRefError.code).toBe("validation_error");
    expect(JSON.stringify(duplicateRefError)).toContain("dup");

    const tooManyError = errorOf(
      await run(agent, "run_operation", "create_tickets", {
        projectId: project.id,
        tickets: Array.from({ length: 51 }, (_, i) => ({ ref: `t${i}`, title: `Ticket ${i}` })),
      }),
    );
    expect(tooManyError.code).toBe("validation_error");

    const cycleError = errorOf(
      await run(agent, "run_operation", "create_tickets", {
        projectId: project.id,
        tickets: [
          { ref: "a", title: "A", blockedBy: ["ref:b"] },
          { ref: "b", title: "B", blockedBy: ["ref:a"] },
        ],
      }),
    );
    expect(cycleError.code).toBe("dependency_cycle");
    expect(JSON.stringify(cycleError)).toContain("a");
    expect(
      (await application.domain.execute("list_tickets", { projectId: project.id }, owner)).total,
    ).toBe(beforeTotal + 2);
  });
});
