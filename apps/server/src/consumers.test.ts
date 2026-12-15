import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFixture, holdTicketRow } from "./test-fixture.ts";
import { createApplication } from "./app.ts";
import { createClient } from "../../../packages/client/src/index.ts";
import { mirrorProject } from "../../../examples/mirror-project.ts";
import { inspectMcpProject } from "../../../examples/mcp-client.ts";
import { z } from "zod";
import { snapshotSchema } from "../../../packages/contracts/src/index.ts";

describe("reference consumers", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>,
    application: Awaited<ReturnType<typeof createApplication>>,
    directory: string;
  beforeAll(async () => {
    fixture = await createFixture();
    application = await createApplication(fixture.database, fixture.config);
    directory = await mkdtemp(join(tmpdir(), "kanvil-consumers-"));
  });
  afterAll(async () => {
    await application?.close();
    await fixture?.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function setup() {
    const created = await fixture.auth.api.createUser({
      body: {
        name: "Consumer owner",
        email: `${crypto.randomUUID()}@example.test`,
        password: "Isolated consumer password 42!",
        role: "user",
      },
    });
    const owner = await application.domain.actor(created.user.id);
    const project = await application.domain.execute(
      "create_project",
      { key: `R${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Consumer project" },
      owner,
    );
    const other = await application.domain.execute(
      "create_project",
      { key: `R${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Private other project" },
      owner,
    );
    const key = await fixture.auth.api.createApiKey({
      body: {
        userId: owner.id,
        name: "Reference consumer",
        metadata: { projectIds: [project.id] },
        permissions: { kanvil: ["read"] },
        expiresIn: 3600,
        rateLimitEnabled: true,
        rateLimitMax: 600,
        rateLimitTimeWindow: 60000,
      },
    });
    const fetch: typeof globalThis.fetch = async (input, init) =>
      application.app.fetch(new Request(input, init));
    const client = createClient({
      baseUrl: fixture.config.KANVIL_URL,
      headers: () => ({ Authorization: `Bearer ${key.key}` }),
      fetch,
    });
    return { owner, project, other, key, fetch, client };
  }
  it("reads scoped work through the official MCP transport", async () => {
    const { owner, project, other, key, fetch } = await setup();
    const ticket = await application.domain.execute(
      "create_ticket",
      { projectId: project.id, title: "MCP reference context" },
      owner,
    );
    const data = await inspectMcpProject({
      baseUrl: fixture.config.KANVIL_URL,
      key: key.key,
      projectId: project.key,
      fetch,
    });
    expect(data.projects.map((row) => row.id)).toEqual([project.id]);
    expect(data.tickets.items[0]?.id).toBe(ticket.id);
    await expect(
      inspectMcpProject({
        baseUrl: fixture.config.KANVIL_URL,
        key: key.key,
        projectId: other.id,
        fetch,
      }),
    ).rejects.toThrow("failed");
  });
  it("hands off a snapshot across an independent commit and a failed publication", async () => {
    const { owner, project, other, client } = await setup();
    const { domain } = application;
    const { pool } = fixture.database;
    const ticket = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Before" },
      owner,
    );
    const before = BigInt((await domain.snapshot(owner, project.id)).cursor);
    // Fail the receipt insert after event, notification and ticket writes, before commit.
    await pool.query(
      "ALTER TABLE mutation_receipts ADD CONSTRAINT refuse_edit CHECK (operation <> 'update_ticket') NOT VALID",
    );
    const held = await holdTicketRow(pool, ticket.id);
    const input = {
      projectId: project.key,
      ticketId: ticket.id,
      expectedVersion: 1,
      changes: { title: "After" },
      requestId: crypto.randomUUID(),
    };
    const edit = () => domain.execute("update_ticket", input, owner);
    const pending = edit().catch((error: unknown) => error);
    let independent: Promise<unknown> | undefined;
    try {
      await expect.poll(held.blocked).toBe(1);
      independent = domain.execute(
        "create_ticket",
        { projectId: other.id, title: "Independent" },
        owner,
      );
      await expect
        .poll(async () => (await domain.snapshot(owner, other.id)).tickets.length)
        .toBe(1);
      const snapshot = await client.request(
        `/api/v1/snapshot?projectId=${project.id}`,
        snapshotSchema,
      );
      expect(snapshot.tickets.map((item) => item.title)).toEqual(["Before"]);
      expect(BigInt(snapshot.cursor)).toBe(before + 1n);
    } finally {
      await held.release();
      await Promise.allSettled([pending, independent]);
      await pool.query("ALTER TABLE mutation_receipts DROP CONSTRAINT refuse_edit");
    }
    expect(await pending).toMatchObject({ cause: { constraint: "refuse_edit" } });
    await expect(edit()).resolves.toMatchObject({ version: 2, title: "After" });
    const replay = await domain.readEvents(owner, before);
    expect(replay.items.map((event) => [event.id, event.projectId, event.type])).toEqual([
      [before + 1n, other.id, "ticket.created"],
      [before + 2n, project.id, "ticket.updated"],
    ]);
    expect(
      (await domain.readEvents(owner, before + 1n, project.id)).items.map(
        (event) => event.ticketId,
      ),
    ).toEqual([ticket.id]);
  });
  it("persists a consistent mirror through writes, service restart, and an expired replay cursor", async () => {
    const { owner, project, other, client } = await setup();
    const first = await application.domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Initial mirror ticket" },
      owner,
    );
    const output = join(directory, "project.json"),
      failures: unknown[] = [];
    const read = async () =>
      z.object({ snapshot: snapshotSchema }).parse(JSON.parse(await readFile(output, "utf8")))
        .snapshot;
    const start = () => {
      const controller = new AbortController();
      const running = mirrorProject({
        client,
        baseUrl: fixture.config.KANVIL_URL,
        projectId: project.key,
        output,
        signal: controller.signal,
      }).catch((error: unknown) => {
        failures.push(error);
      });
      return async () => {
        controller.abort();
        await running;
      };
    };
    let stop = start();
    try {
      await expect
        .poll(async () => (await read()).tickets.map((row) => row.id))
        .toEqual([first.id]);
      expect((await stat(output)).mode & 0o777).toBe(0o600);
      const second = await application.domain.execute(
        "create_ticket",
        { projectId: project.id, title: "Live second ticket" },
        owner,
      );
      await application.domain.execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: first.id,
          expectedVersion: 1,
          changes: { title: "Updated live" },
        },
        owner,
      );
      await expect
        .poll(async () => (await read()).tickets.find((row) => row.id === first.id)?.version)
        .toBe(2);
      await stop();
      await application.domain.execute(
        "delete_ticket",
        { projectId: project.id, ticketId: second.id, expectedVersion: 1 },
        owner,
      );
      await application.close();
      application = await createApplication(fixture.database, fixture.config);
      stop = start();
      await expect
        .poll(async () => (await read()).tickets.map((row) => row.id))
        .toEqual([first.id]);
      await stop();
      const missed = await application.domain.execute(
        "create_ticket",
        { projectId: project.id, title: "Written beyond retained cursor" },
        owner,
      );
      await fixture.database.pool.query("UPDATE event_clock SET floor = value");
      stop = start();
      await expect
        .poll(async () => (await read()).tickets.map((row) => row.id))
        .toEqual([first.id, missed.id]);
      await expect(
        mirrorProject({
          client,
          baseUrl: fixture.config.KANVIL_URL,
          projectId: other.id,
          output,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("different output file");
    } finally {
      await stop();
    }
    expect(failures).toEqual([]);
  });
  it("drains >200 ordered events without slow-subscriber blocking and never publishes rolled-back writes", async () => {
    const { owner, project, key, fetch, client } = await setup();
    const { domain } = application;
    const { pool } = fixture.database;
    const seed = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Rollback target" },
      owner,
    );
    const startCursor = (await domain.snapshot(owner, project.id)).cursor;

    // Open a slow reader that never pulls from its ReadableStream alongside a fast SDK subscriber.
    const slowController = new AbortController();
    const slowResponse = await fetch(
      `${fixture.config.KANVIL_URL}/api/v1/events?projectId=${project.id}&cursor=${startCursor}`,
      { headers: { Authorization: `Bearer ${key.key}` }, signal: slowController.signal },
    );
    expect(slowResponse.status).toBe(200);
    const slowReader = slowResponse.body!.getReader();

    const fastController = new AbortController();
    const seenIds: bigint[] = [];
    const seenTypes: string[] = [];
    const seenCursors: string[] = [];
    let connected!: () => void;
    const ready = new Promise<void>((resolve) => {
      connected = resolve;
    });
    const fastTask = client.subscribe({
      projectId: project.id,
      cursor: startCursor,
      signal: fastController.signal,
      onCursor: (cursor) => {
        seenCursors.push(cursor);
        connected();
      },
      onEvent: (event) => {
        seenIds.push(BigInt(event.id));
        seenTypes.push(event.type);
      },
    });
    try {
      await ready;
      // Force a rollback after appendEvents inside a write transaction: nothing uncommitted may leak.
      await pool.query(
        "ALTER TABLE mutation_receipts ADD CONSTRAINT refuse_sse_rollback CHECK (operation <> 'update_ticket') NOT VALID",
      );
      try {
        await expect(
          domain.execute(
            "update_ticket",
            {
              projectId: project.id,
              ticketId: seed.id,
              expectedVersion: seed.version,
              changes: { title: "Must not publish" },
              requestId: crypto.randomUUID(),
            },
            owner,
          ),
        ).rejects.toMatchObject({ cause: { constraint: "refuse_sse_rollback" } });
      } finally {
        await pool.query("ALTER TABLE mutation_receipts DROP CONSTRAINT refuse_sse_rollback");
      }

      // Create 70 tickets and run two 70-ticket bulk updates -> 210 committed events (>200 page boundary).
      const batchTickets: { id: string; version: number }[] = [];
      for (let i = 0; i < 70; i++) {
        const created = await domain.execute(
          "create_ticket",
          { projectId: project.id, title: `Burst ${i}` },
          owner,
        );
        batchTickets.push({ id: created.id, version: created.version });
      }
      await domain.execute(
        "bulk_update_tickets",
        {
          projectId: project.id,
          tickets: batchTickets.map((t) => ({ ticketId: t.id, expectedVersion: t.version })),
          changes: { priority: "high" },
        },
        owner,
      );
      await domain.execute(
        "bulk_update_tickets",
        {
          projectId: project.id,
          tickets: batchTickets.map((t) => ({ ticketId: t.id, expectedVersion: t.version + 1 })),
          changes: { priority: "low" },
        },
        owner,
      );

      // Fast subscriber must drain all 210 ordered events while slowReader remains unconsumed.
      await expect.poll(() => seenIds.length, { timeout: 10_000 }).toBe(210);
      for (let i = 1; i < seenIds.length; i++) {
        expect(seenIds[i]!).toBeGreaterThan(seenIds[i - 1]!);
      }
      expect(seenTypes.filter((type) => type === "ticket.created")).toHaveLength(70);
      expect(seenTypes.filter((type) => type === "ticket.updated")).toHaveLength(140);
      expect(BigInt(seenCursors.at(-1) ?? "0")).toBe(seenIds.at(-1)!);
    } finally {
      slowController.abort();
      await slowReader.cancel().catch(() => {});
      fastController.abort();
      await fastTask;
    }
  });
});
