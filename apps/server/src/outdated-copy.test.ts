import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { errorSchema } from "@kanvil/contracts";
import { createApplication } from "./app.ts";
import { createFixture } from "./test-fixture.ts";

const failure = async (response: Response) => ({
  status: response.status,
  code: errorSchema.parse(await response.json()).error.code,
});
const outdated = { status: 421, code: "outdated_copy" };

// A newer copy migrates the shared database while this one still serves. Each case starts from
// that database: a column this build reads is gone, and a migration it does not ship is recorded.
describe("a copy that a newer version's migration has outdated", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>,
    application: Awaited<ReturnType<typeof createApplication>>,
    token: string,
    projectId: string,
    ticketId: string;

  const send = (method: string, path: string, body?: unknown) =>
    application.app.fetch(
      new Request(new URL(path, fixture.config.KANVIL_URL), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const call = (id: number, name: string, input: Record<string, unknown>) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: { projectId, ...input } },
  });
  const migrate = () =>
    fixture.database.pool.query(
      "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) SELECT 'newer', max(created_at) + 1 FROM drizzle.__drizzle_migrations",
    );
  const forget = () =>
    fixture.database.pool.query("DELETE FROM drizzle.__drizzle_migrations WHERE hash = 'newer'");
  const rename = (from: string, to: string) =>
    fixture.database.pool.query(`ALTER TABLE tickets RENAME COLUMN ${from} TO ${to}`);
  const written = async () =>
    (
      await fixture.database.pool.query(
        "SELECT (SELECT count(*) FROM tickets)::int AS tickets, (SELECT count(*) FROM events)::int AS events, (SELECT count(*) FROM mutation_receipts)::int AS receipts",
      )
    ).rows[0];

  beforeAll(async () => {
    fixture = await createFixture();
    application = await createApplication(fixture.database, fixture.config);
    const { user } = await fixture.auth.api.createUser({
      body: {
        name: "Update owner",
        email: `${crypto.randomUUID()}@example.test`,
        password: "Isolated update password 42!",
        role: "admin",
      },
    });
    const owner = await application.domain.actor(user.id);
    projectId = (
      await application.domain.execute("create_project", { key: "OLD", name: "Update" }, owner)
    ).id;
    ticketId = (
      await application.domain.execute("create_ticket", { projectId, title: "Before" }, owner)
    ).id;
    token = (
      await fixture.auth.api.createApiKey({
        body: {
          userId: user.id,
          name: "Update test",
          metadata: { projectIds: [projectId] },
          permissions: { kanvil: ["read", "write"] },
          expiresIn: 3600,
          rateLimitEnabled: false,
        },
      })
    ).key;
  });
  afterAll(async () => {
    await application?.close();
    await fixture?.close();
  });

  it("hands over HTTP and MCP requests, and a refused write succeeds once sent to a current copy", async () => {
    const path = `/api/v1/projects/${projectId}/tickets`,
      write = { title: "Sent during the update", requestId: crypto.randomUUID() },
      before = await written();
    await migrate();
    await rename("title", "headline");
    try {
      expect(await failure(await send("GET", `${path}/${ticketId}`))).toEqual(outdated);
      expect(await failure(await send("POST", path, write))).toEqual(outdated);
      const tool = call(1, "create_ticket", { ...write, requestId: crypto.randomUUID() });
      expect(await failure(await send("POST", "/mcp", tool))).toEqual(outdated);
      expect(await written()).toEqual(before);
    } finally {
      await rename("headline", "title");
      await forget();
    }
    // The caller is identified before an operation starts, from tables a migration can also change.
    await migrate();
    await fixture.database.pool.query('ALTER TABLE "user" RENAME COLUMN role TO duty');
    try {
      expect(await failure(await send("POST", path, write))).toEqual(outdated);
      const tool = call(1, "create_ticket", { ...write, requestId: crypto.randomUUID() });
      expect(await failure(await send("POST", "/mcp", tool))).toEqual(outdated);
    } finally {
      await fixture.database.pool.query('ALTER TABLE "user" RENAME COLUMN duty TO role');
      await forget();
    }
    expect(await written()).toEqual(before);
    expect((await send("POST", path, write)).status).toBe(200);
    expect(await written()).toMatchObject({ tickets: before.tickets + 1 });
  });

  it("keeps other errors, and the error of a failure that no newer migration explains", async () => {
    const path = `/api/v1/projects/${projectId}/tickets`;
    await rename("title", "headline");
    try {
      expect(await failure(await send("GET", `${path}/${ticketId}`))).toEqual({
        status: 500,
        code: "internal_error",
      });
      const reply = await send("POST", "/mcp", call(1, "get_ticket", { ticketId }));
      expect(reply.status).toBe(200);
      expect(await reply.text()).toContain("internal_error");
    } finally {
      await rename("headline", "title");
    }
    await migrate();
    try {
      expect(await failure(await send("GET", `${path}/${crypto.randomUUID()}`))).toEqual({
        status: 404,
        code: "not_found",
      });
      expect((await send("GET", `${path}/${ticketId}`)).status).toBe(200);
    } finally {
      await forget();
    }
  });

  it("does not hand over a request that may have committed something", async () => {
    await migrate();
    await rename("title", "headline");
    try {
      // One MCP request can carry several calls, and another of them can have succeeded.
      const batch = await send("POST", "/mcp", [
        call(1, "get_ticket", { ticketId }),
        call(2, "add_comment", { ticketId, body: "Two calls" }),
      ]);
      expect(batch.status).toBe(200);
      expect(await batch.text()).toContain("internal_error");
    } finally {
      await rename("headline", "title");
    }
    // A write route outside the operation registry does not run in one transaction.
    await fixture.database.pool.query('ALTER TABLE "user" RENAME TO account_holder');
    try {
      const setup = await send("POST", "/api/v1/setup", {
        token: fixture.config.KANVIL_SETUP_TOKEN,
        email: "second@example.test",
        name: "Second owner",
        password: "Isolated update password 42!",
      });
      expect(await failure(setup)).toEqual({ status: 500, code: "internal_error" });
    } finally {
      await fixture.database.pool.query('ALTER TABLE account_holder RENAME TO "user"');
      await forget();
    }
  });
});
