import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createFixture } from "./test-fixture.ts";
import { createApplication } from "./app.ts";
import { deliverBatch, outboxStatus } from "./outbox.ts";
import { defaultAdapters } from "./runtime-adapters.ts";
import { createPollingJob } from "./adapters/polling-jobs.ts";
import { deliverySecrets } from "./sealing.ts";
import { sendDueReminders } from "./reminders.ts";
import { members, deliveries, pushDevices } from "./schema.ts";
import { session } from "./auth-schema.ts";
import type { Actor } from "./domain.ts";
import type { Project, Ticket } from "@kanvil/contracts";
import { adminInstanceSchema } from "@kanvil/contracts/instance";
import type { ExpoPushMessage, ExpoPushReceipt, ExpoPushTicket } from "expo-server-sdk";
import { createClient } from "@kanvil/client";

describe("durable optional native push", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>,
    app: Awaited<ReturnType<typeof createApplication>>;
  let owner: Actor, machine: Actor, project: Project, ticket: Ticket, cookie: string;
  let revokeOnSend = false;
  let sent: ExpoPushMessage[], mode: "ok" | "offline" | "unregistered";
  const token = "ExponentPushToken[kanvil-isolated-test]";
  const request = (path: string, method = "GET", body?: unknown) =>
    app.app.fetch(
      new Request(`${fixture.config.KANVIL_URL}/api/v1${path}`, {
        method,
        headers: {
          Cookie: cookie,
          Origin: fixture.config.KANVIL_URL,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const transport = {
    async sendPushNotificationsAsync(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> {
      sent.push(...messages);
      if (revokeOnSend)
        await fixture.database.db.delete(members).where(eq(members.projectId, project.id));
      if (mode === "offline") throw new Error("Isolated transport failure");
      return mode === "unregistered"
        ? [{ status: "error", message: "Gone", details: { error: "DeviceNotRegistered" } }]
        : [{ status: "ok", id: "test-receipt" }];
    },
    async getPushNotificationReceiptsAsync(): Promise<Record<string, ExpoPushReceipt>> {
      return { "test-receipt": { status: "ok" } };
    },
  };
  async function signIn(email: string) {
    const login = await fixture.auth.handler(
      new Request(`${fixture.config.KANVIL_URL}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fixture.config.KANVIL_URL },
        body: JSON.stringify({ email: email, password: "Isolated push password 42!" }),
      }),
    );
    return login.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
  }
  const tick = (pushEnabled = true) =>
    deliverBatch(
      fixture.database,
      { ...fixture.config, KANVIL_PUSH_ENABLED: pushEnabled },
      { push: transport, http: async () => ({ status: 500 }) },
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
    );
  beforeAll(async () => {
    fixture = await createFixture();
    app = await createApplication(
      fixture.database,
      { ...fixture.config, KANVIL_PUSH_ENABLED: true },
      // Test-owned scheduling and transports: only `tick` sends, and nothing leaves the machine.
      {
        jobs: (name, _interval, run) => createPollingJob(name, 86_400_000, run),
        senders: () => ({ push: transport, http: async () => ({ status: 500 }) }),
      },
    );
    const created = await fixture.auth.api.createUser({
      body: {
        name: "Push owner",
        email: "push@example.test",
        password: "Isolated push password 42!",
        role: "user",
      },
    });
    owner = await app.domain.actor(created.user.id);
    const administrator = await fixture.auth.api.createUser({
      body: {
        name: "Workspace administrator",
        email: "workspace-admin@example.test",
        password: "Isolated push password 42!",
        role: "user",
      },
    });
    const workspaceAdmin = await app.domain.actor(administrator.user.id);
    const workspace = await app.domain.execute(
      "create_workspace",
      { name: "Push workspace", slug: "push-workspace" },
      workspaceAdmin,
    );
    await app.domain.execute(
      "set_workspace_member",
      { workspaceId: workspace.id, email: created.user.email, role: "writer" },
      workspaceAdmin,
    );

    machine = await app.domain.actor(created.user.id, {
      ownerId: "test-worker",
      scopes: ["read", "write", "admin"],
    });
  });
  afterAll(async () => {
    await app?.close();
    await fixture?.close();
  });
  beforeEach(async () => {
    await fixture.database.db.delete(pushDevices);
    cookie = await signIn("push@example.test");
    revokeOnSend = false;
    mode = "ok";
    sent = [];
    project = await app.domain.execute(
      "create_project",
      { key: `P${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Push project" },
      owner,
    );
    ticket = await app.domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Private ticket title" },
      owner,
    );
    await app.domain.execute(
      "set_subscription",
      { projectId: project.id, ticketId: ticket.id, enabled: true },
      owner,
    );
    expect(
      (await request("/notifications/preferences", "PUT", { inApp: false, push: true })).status,
    ).toBe(200);
    expect((await request("/notifications/device", "POST", { token })).status).toBe(200);
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "Agent progress" },
      machine,
    );
  });
  it("commits the outbox with the event, retains receipts across workers, and excludes private ticket text", async () => {
    expect(await (await request("/notifications")).json()).toEqual([]);
    expect(await fixture.database.db.select().from(deliveries)).toHaveLength(1);
    await tick();
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain(ticket.title);
    expect(sent[0]?.data).toMatchObject({ projectId: project.id, ticketId: ticket.id });
    expect((await fixture.database.db.select().from(deliveries))[0]).toMatchObject({
      receiptId: "test-receipt",
      finishedAt: null,
    });
    await fixture.database.db.update(deliveries).set({ availableAt: new Date(0) });
    await tick();
    expect(sent).toHaveLength(1);
    expect((await fixture.database.db.select().from(deliveries))[0]?.finishedAt).toBeInstanceOf(
      Date,
    );
  });
  it("retries a transport failure after restart and removes unregistered devices", async () => {
    mode = "offline";
    await tick();
    expect((await fixture.database.db.select().from(deliveries))[0]).toMatchObject({
      attempts: 1,
      error: "transport_error",
      finishedAt: null,
    });
    mode = "unregistered";
    await fixture.database.db.update(deliveries).set({ availableAt: new Date(0) });
    await tick();
    expect(await fixture.database.db.select().from(pushDevices)).toHaveLength(0);
    expect(await fixture.database.db.select().from(deliveries)).toHaveLength(0);
  });
  it("rechecks project access before sending queued work", async () => {
    await fixture.database.db.delete(members).where(eq(members.projectId, project.id));
    await tick();
    expect(sent).toHaveLength(0);
    expect((await fixture.database.db.select().from(deliveries))[0]?.error).toBe("access_revoked");
  });
  it("removes device registrations and pending delivery when the login session is revoked", async () => {
    const device = (await fixture.database.db.select().from(pushDevices))[0];
    expect(device).toBeDefined();
    await fixture.database.db.delete(session).where(eq(session.id, device!.sessionId));
    expect(await fixture.database.db.select().from(pushDevices)).toHaveLength(0);
    expect(await fixture.database.db.select().from(deliveries)).toHaveLength(0);
    await tick();
    expect(sent).toHaveLength(0);
  });
  it("rechecks access for each send when membership changes during a batch", async () => {
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "Another update" },
      machine,
    );
    revokeOnSend = true;
    await tick();
    expect(sent).toHaveLength(1);
    expect(
      (await fixture.database.db.select().from(deliveries)).filter(
        (row) => row.error === "access_revoked",
      ),
    ).toHaveLength(1);
  });
  it("clears another account's pending deliveries when a shared device changes account", async () => {
    const previous = (await fixture.database.db.select().from(pushDevices))[0];
    const email = `other-${crypto.randomUUID()}@example.test`;
    const other = await fixture.auth.api.createUser({
      body: { name: "Other owner", email, password: "Isolated push password 42!", role: "user" },
    });
    cookie = await signIn(email);
    expect((await request("/notifications/device", "POST", { token })).status).toBe(200);
    const current = (await fixture.database.db.select().from(pushDevices))[0];
    expect(current?.id).not.toBe(previous?.id);
    expect(current?.userId).toBe(other.user.id);
    expect(await fixture.database.db.select().from(deliveries)).toHaveLength(0);
    await tick();
    expect(sent).toHaveLength(0);
  });
  it("preserves push opt-in when an older client updates only its Inbox preference", async () => {
    const client = createClient({
      baseUrl: fixture.config.KANVIL_URL,
      headers: () => ({ Cookie: cookie, Origin: fixture.config.KANVIL_URL }),
      fetch: async (input, init) => app.app.fetch(new Request(input, init)),
    });
    expect(await client.setNotificationPreferences({ inApp: true })).toMatchObject({
      inApp: true,
      push: true,
    });
    expect(await (await request("/notifications/preferences")).json()).toMatchObject({
      inApp: true,
      push: true,
    });
  });
  it("delivers queued updates and the deletion notice after subscriptions cascade away", async () => {
    await app.domain.execute(
      "delete_ticket",
      { projectId: project.id, ticketId: ticket.id, expectedVersion: ticket.version },
      machine,
    );
    await tick();
    expect(sent).toHaveLength(2);
    expect(
      (await fixture.database.db.select().from(deliveries)).some(
        (row) => row.error === "access_revoked",
      ),
    ).toBe(false);
  });
  it("keeps queued notices cancelled after an explicit unsubscribe and later ticket deletion", async () => {
    await app.domain.execute(
      "set_subscription",
      { projectId: project.id, ticketId: ticket.id, enabled: false },
      owner,
    );
    await app.domain.execute(
      "delete_ticket",
      { projectId: project.id, ticketId: ticket.id, expectedVersion: ticket.version },
      machine,
    );
    await tick();
    expect(sent).toHaveLength(0);
    expect((await fixture.database.db.select().from(deliveries))[0]?.error).toBe("unsubscribed");
  });
  it("pushes a mention to a member who does not follow the ticket", async () => {
    const teammate = await fixture.auth.api.createUser({
      body: {
        name: "Push teammate",
        email: `teammate-${crypto.randomUUID()}@example.test`,
        password: "Isolated push password 42!",
        role: "user",
      },
    });
    await app.domain.execute(
      "set_member",
      { projectId: project.id, email: teammate.user.email, role: "writer" },
      owner,
    );
    await app.domain.execute(
      "add_comment",
      {
        projectId: project.id,
        ticketId: ticket.id,
        body: `[@Push owner](mention:${owner.id}) please look`,
      },
      await app.domain.actor(teammate.user.id),
    );
    // Unfollowing after the mention cancels the follower updates but keeps the mention's push.
    await app.domain.execute(
      "set_subscription",
      { projectId: project.id, ticketId: ticket.id, enabled: false },
      owner,
    );
    await tick();
    expect(sent.map((message) => message.body)).toEqual(["You were mentioned in a comment."]);
  });
  it("stops sending to registered devices once push is turned off", async () => {
    await tick(false);
    expect(sent).toHaveLength(0);
    expect((await fixture.database.db.select().from(deliveries))[0]?.error).toBe("push_disabled");
  });
  it("drops a queued notice whose category was turned off before sending", async () => {
    await request("/notifications/preferences", "PUT", {
      inApp: false,
      categories: { comment: false },
    });
    await tick();
    expect(sent).toHaveLength(0);
    expect((await fixture.database.db.select().from(deliveries))[0]?.error).toBe(
      "category_disabled",
    );
  });
  it("drops a queued reminder once its ticket is completed", async () => {
    await tick();
    const dueAt = new Date(Date.now() + 86_400_000);
    const updated = await app.domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: ticket.id,
        expectedVersion: ticket.version,
        changes: { dueAt: dueAt.toISOString() },
      },
      machine,
    );
    await tick();
    sent = [];
    expect(await sendDueReminders(fixture.database, dueAt)).toBe(1);
    await app.domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: ticket.id,
        expectedVersion: updated.version,
        changes: { status: "done" },
      },
      machine,
    );
    await fixture.database.db.update(deliveries).set({ availableAt: new Date(0) });
    await tick();
    expect(sent.filter((message) => message.data?.ticketId === ticket.id)).toHaveLength(1);
    expect((await fixture.database.db.select().from(deliveries)).map((row) => row.error)).toContain(
      "reminder_stale",
    );
  });
  it("drops a queued reminder once its project is archived", async () => {
    await tick();
    const dueAt = new Date(Date.now() + 86_400_000);
    await app.domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: ticket.id,
        expectedVersion: ticket.version,
        changes: { dueAt: dueAt.toISOString() },
      },
      machine,
    );
    await tick();
    sent = [];
    expect(await sendDueReminders(fixture.database, dueAt)).toBe(1);
    const current = await app.domain.execute("get_project", { projectId: project.id }, owner);
    await app.domain.execute(
      "archive_project",
      { projectId: project.id, expectedVersion: current.version, archived: true },
      owner,
    );
    await fixture.database.db.update(deliveries).set({ availableAt: new Date(0) });
    await tick();
    expect(sent.filter((message) => message.data?.ticketId === ticket.id)).toHaveLength(0);
    expect((await fixture.database.db.select().from(deliveries)).map((row) => row.error)).toContain(
      "reminder_stale",
    );
  });

  it("delivers another destination and push job while one webhook is held and preserves same-destination order", async () => {
    // Reset preferences and clear the setup push delivery so this case controls exact queue order.
    expect(
      (
        await request("/notifications/preferences", "PUT", {
          inApp: false,
          push: true,
          categories: { comment: true },
        })
      ).status,
    ).toBe(200);
    await fixture.database.db.delete(deliveries);
    const slow = await app.domain.execute(
      "create_project_destination",
      {
        projectId: project.id,
        name: "Slow hook",
        settings: { kind: "webhook", url: "https://slow.example.test/hook" },
        events: ["comment"],
      },
      owner,
    );
    const fast = await app.domain.execute(
      "create_project_destination",
      {
        projectId: project.id,
        name: "Fast hook",
        settings: { kind: "webhook", url: "https://fast.example.test/hook" },
        events: ["comment"],
      },
      owner,
    );
    // Start with one slow webhook queued and held in flight by worker 1 (owner's own comment
    // notifies destinations only, not owner's push device).
    await app.domain.execute(
      "update_project_destination",
      {
        projectId: project.id,
        destinationId: fast.id,
        expectedVersion: fast.version,
        paused: true,
      },
      owner,
    );
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "First slow event" },
      owner,
    );

    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowOrder: string[] = [];
    const fastUrls: string[] = [];
    const controlledSenders = {
      push: transport,
      http: async (req: { url: string; body: string }) => {
        if (req.url.startsWith("https://slow.example.test/")) {
          const payload = z.object({ id: z.string() }).parse(JSON.parse(req.body));
          slowOrder.push(`start:${payload.id}`);
          if (slowOrder.length === 1) {
            markSlowStarted();
            await slowGate;
          }
          slowOrder.push(`end:${payload.id}`);
          return { status: 200 };
        }
        fastUrls.push(req.url);
        return { status: 200 };
      },
    };
    const runWorker = () =>
      deliverBatch(
        fixture.database,
        { ...fixture.config, KANVIL_PUSH_ENABLED: true },
        controlledSenders,
        deliverySecrets(fixture.config),
        defaultAdapters.repositories(fixture.config),
      );

    const worker1 = runWorker();
    try {
      await slowStarted;
      // While slow #1 is held, unpause fast and queue a machine comment targeting slow (#2),
      // fast (#1), and push (#1).
      await app.domain.execute(
        "update_project_destination",
        {
          projectId: project.id,
          destinationId: fast.id,
          expectedVersion: fast.version + 1,
          paused: false,
        },
        owner,
      );
      await app.domain.execute(
        "add_comment",
        { projectId: project.id, ticketId: ticket.id, body: "Second event while slow is held" },
        machine,
      );

      // A second worker must complete the unrelated destination and push job without waiting on
      // slow #1, must not duplicate slow #1, and must keep slow #2 ordered behind slow #1.
      await runWorker();
      expect(fastUrls).toEqual(["https://fast.example.test/hook"]);
      expect(sent).toHaveLength(1);
      expect(slowOrder).toHaveLength(1);
      expect(slow.id).toBeTruthy();
    } finally {
      releaseSlow();
      await worker1;
    }

    // After slow #1 finishes, slow #2 runs strictly after slow #1 ended.
    await runWorker();
    expect(slowOrder).toHaveLength(4);
    expect(slowOrder[0]).toMatch(/^start:/);
    expect(slowOrder[1]).toBe(`end:${slowOrder[0]!.slice("start:".length)}`);
    expect(slowOrder[2]).toMatch(/^start:/);
    expect(slowOrder[3]).toBe(`end:${slowOrder[2]!.slice("start:".length)}`);
    expect(slowOrder[2]).not.toBe(slowOrder[0]);
  });

  it("recovers an expired lease after a crash between send and acknowledgement, fences stale completion, and bounds crash retries", async () => {
    await fixture.database.db.delete(deliveries);
    const dest = await app.domain.execute(
      "create_project_destination",
      {
        projectId: project.id,
        name: "Lease hook",
        settings: { kind: "webhook", url: "https://lease.example.test/hook" },
        events: ["comment"],
      },
      owner,
    );
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "Crash before ack" },
      owner,
    );
    const [initial] = await fixture.database.db.select().from(deliveries);
    expect(initial).toBeDefined();

    let nowMs = Math.max(Date.now(), (initial?.availableAt.getTime() ?? 0) + 1_000);
    const clock = () => new Date(nowMs);
    let markW1Sent!: () => void;
    const w1Sent = new Promise<void>((resolve) => {
      markW1Sent = resolve;
    });
    let releaseW1!: (status: number) => void;
    const w1Response = new Promise<{ status: number }>((resolve) => {
      releaseW1 = (status) => resolve({ status });
    });
    const receivedDeliveryIds: string[] = [];

    const worker1 = deliverBatch(
      fixture.database,
      fixture.config,
      {
        push: transport,
        http: async (req) => {
          receivedDeliveryIds.push(req.headers?.["Kanvil-Delivery"] ?? "");
          markW1Sent();
          return w1Response;
        },
      },
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
      { workerId: "worker-1", now: clock, leaseMs: 30_000 },
    );
    await w1Sent;

    // Before lease expiry, another worker must not claim or send the active job.
    nowMs += 29_999;
    let w2Calls = 0;
    const runWorker2 = () =>
      deliverBatch(
        fixture.database,
        fixture.config,
        {
          push: transport,
          http: async (req) => {
            w2Calls++;
            receivedDeliveryIds.push(req.headers?.["Kanvil-Delivery"] ?? "");
            return { status: 200 };
          },
        },
        deliverySecrets(fixture.config),
        defaultAdapters.repositories(fixture.config),
        { workerId: "worker-2", now: clock, leaseMs: 30_000 },
      );
    await runWorker2();
    expect(w2Calls).toBe(0);

    // At lease expiry, worker 2 recovers ownership, re-sends with the same delivery ID, and finishes.
    nowMs += 1;
    await runWorker2();
    expect(w2Calls).toBe(1);
    expect(receivedDeliveryIds).toEqual([initial!.id, initial!.id]);

    // Worker 1's stale completion arrives late with a 503 failure; fencing must ignore it.
    releaseW1(503);
    await worker1;
    const [afterFence] = await fixture.database.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, initial!.id));
    expect(afterFence).toMatchObject({ attempts: 1, error: null, leaseToken: null });
    expect(afterFence?.finishedAt).toBeInstanceOf(Date);
    const [listed] = await app.domain.execute(
      "list_project_destinations",
      { projectId: project.id },
      owner,
    );
    expect(listed?.id).toBe(dest.id);
    expect(listed?.health).toMatchObject({ status: "ok", error: null, pending: 0 });

    // Bounded crash retries: five abandoned leases terminate without a sixth external send.
    await fixture.database.db.delete(deliveries);
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "Repeated crash" },
      owner,
    );
    const [crashing] = await fixture.database.db.select().from(deliveries);
    nowMs = Math.max(nowMs + 1_000, (crashing?.availableAt.getTime() ?? 0) + 1_000);
    let sends = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      const controller = new AbortController();
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const stuck = deliverBatch(
        fixture.database,
        fixture.config,
        {
          push: transport,
          http: () => {
            sends++;
            entered();
            return new Promise(() => {});
          },
        },
        deliverySecrets(fixture.config),
        defaultAdapters.repositories(fixture.config),
        { workerId: `crash-${attempt}`, now: clock, leaseMs: 10_000, signal: controller.signal },
      );
      await started;
      controller.abort();
      await stuck;
      nowMs += 10_000;
    }
    expect(sends).toBe(5);
    await deliverBatch(
      fixture.database,
      fixture.config,
      {
        push: transport,
        http: async () => {
          sends++;
          return { status: 200 };
        },
      },
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
      { workerId: "reaper", now: clock, leaseMs: 10_000 },
    );
    expect(sends).toBe(5);
    const [terminated] = await fixture.database.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, crashing!.id));
    expect(terminated).toMatchObject({ attempts: 5, error: "lease_expired", leaseToken: null });
    expect(terminated?.finishedAt).toBeInstanceOf(Date);
  });

  it("bounds global concurrency across workers and stops cleanly on cancellation", async () => {
    await fixture.database.db.delete(deliveries);
    for (const label of ["one", "two", "three", "four"]) {
      await app.domain.execute(
        "create_project_destination",
        {
          projectId: project.id,
          name: `Dest ${label}`,
          settings: { kind: "webhook", url: `https://${label}.example.test/hook` },
          events: ["comment"],
        },
        owner,
      );
    }
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "Fan out four" },
      owner,
    );

    let nowMs = Date.now() + 1_000;
    const clock = () => new Date(nowMs);
    let active = 0,
      peak = 0;
    const gates: (() => void)[] = [];
    let notifyTwo!: () => void;
    const twoActive = new Promise<void>((resolve) => {
      notifyTwo = resolve;
    });
    const gatedSenders = {
      push: transport,
      http: async () => {
        active++;
        peak = Math.max(peak, active);
        if (active === 2) notifyTwo();
        await new Promise<void>((resolve) => gates.push(resolve));
        active--;
        return { status: 200 };
      },
    };
    const w1 = deliverBatch(
      fixture.database,
      fixture.config,
      gatedSenders,
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
      { workerId: "cap-1", now: clock, leaseMs: 30_000, maxConcurrent: 2 },
    );
    await twoActive;
    // A second worker honors the global active lease count of 2 and claims nothing while full.
    let w2Sent = 0;
    await deliverBatch(
      fixture.database,
      fixture.config,
      {
        push: transport,
        http: async () => {
          w2Sent++;
          return { status: 200 };
        },
      },
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
      { workerId: "cap-2", now: clock, leaseMs: 30_000, maxConcurrent: 2 },
    );
    expect(w2Sent).toBe(0);
    expect(peak).toBe(2);

    // Release first wave, then second wave.
    while (gates.length < 2) await Promise.resolve();
    gates.splice(0, 2).forEach((release) => release());
    await expect.poll(() => gates.length).toBe(2);
    expect(peak).toBe(2);
    gates.splice(0, 2).forEach((release) => release());
    await w1;
    expect(
      (await fixture.database.db.select().from(deliveries)).every((row) => row.finishedAt !== null),
    ).toBe(true);

    // Cancellation while one job is in-flight stops claiming queued jobs and does not mark failing.
    await fixture.database.db.delete(deliveries);
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "Cancel mid-flight" },
      owner,
    );
    const controller = new AbortController();
    let startedUrl = "";
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const cancelled = deliverBatch(
      fixture.database,
      fixture.config,
      {
        push: transport,
        http: (req) => {
          startedUrl = req.url;
          markEntered();
          return new Promise(() => {});
        },
      },
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
      {
        workerId: "cancel-worker",
        now: clock,
        leaseMs: 30_000,
        maxConcurrent: 1,
        signal: controller.signal,
      },
    );
    await entered;
    controller.abort();
    await cancelled;
    expect(startedUrl).toContain(".example.test/hook");

    // Another worker immediately delivers the 3 unleased destinations; the cancelled one waits
    // until lease expiry and none of the destinations were falsely marked failing.
    const destinationsAfterCancel = await app.domain.execute(
      "list_project_destinations",
      { projectId: project.id },
      owner,
    );
    expect(destinationsAfterCancel.every((item) => item.health.status === "ok")).toBe(true);
    let immediate = 0;
    await deliverBatch(
      fixture.database,
      fixture.config,
      {
        push: transport,
        http: async () => {
          immediate++;
          return { status: 200 };
        },
      },
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
      { workerId: "after-cancel", now: clock, leaseMs: 30_000 },
    );
    expect(immediate).toBe(3);

    nowMs += 30_000;
    let recoveredCount = 0;
    await deliverBatch(
      fixture.database,
      fixture.config,
      {
        push: transport,
        http: async () => {
          recoveredCount++;
          return { status: 200 };
        },
      },
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
      { workerId: "recover-cancelled", now: clock, leaseMs: 30_000 },
    );
    expect(recoveredCount).toBe(1);

    // Deleting a destination while its send completes locks the target first and avoids deadlocks.
    const transient = await app.domain.execute(
      "create_project_destination",
      {
        projectId: project.id,
        name: "Deleting hook",
        settings: { kind: "webhook", url: "https://deleting.example.test/hook" },
        events: ["comment"],
      },
      owner,
    );
    await fixture.database.db.delete(deliveries);
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "Delete during send" },
      owner,
    );
    let markDeleteStarted!: () => void;
    const deleteStarted = new Promise<void>((resolve) => {
      markDeleteStarted = resolve;
    });
    let releaseDeleteSend!: () => void;
    const deleteSendGate = new Promise<void>((resolve) => {
      releaseDeleteSend = resolve;
    });
    const inFlightDelete = deliverBatch(
      fixture.database,
      fixture.config,
      {
        push: transport,
        http: async (req) => {
          if (req.url === "https://deleting.example.test/hook") {
            markDeleteStarted();
            await deleteSendGate;
          }
          return { status: 200 };
        },
      },
      deliverySecrets(fixture.config),
      defaultAdapters.repositories(fixture.config),
      { workerId: "delete-race", now: clock, leaseMs: 30_000 },
    );
    await deleteStarted;
    const deletion = app.domain.execute(
      "delete_project_destination",
      { projectId: project.id, destinationId: transient.id, expectedVersion: transient.version },
      owner,
    );
    releaseDeleteSend();
    await Promise.all([deletion, inFlightDelete]);
    expect(
      (
        await app.domain.execute("list_project_destinations", { projectId: project.id }, owner)
      ).some((item) => item.id === transient.id),
    ).toBe(false);
  });

  it("exposes pending age and delivery lag by channel on admin/instance without ticket content or secrets", async () => {
    await fixture.database.db.delete(deliveries);
    const adminUser = await fixture.auth.api.createUser({
      body: {
        name: "Ops admin",
        email: `ops-admin-${crypto.randomUUID()}@example.test`,
        password: "Isolated push password 42!",
        role: "admin",
      },
    });
    const adminCookie = await signIn(adminUser.user.email);

    const emailChannel = await app.domain.execute(
      "create_notification_channel",
      {
        name: "Private ops email",
        settings: { kind: "email", address: "secret-recipient@example.test" },
        routes: [{ workspaceId: project.workspaceId, mode: "all" }],
      },
      owner,
    );
    const webhookDest = await app.domain.execute(
      "create_project_destination",
      {
        projectId: project.id,
        name: "Secret hook",
        settings: {
          kind: "webhook",
          url: "https://secret-hook.example.test/private-path",
          secret: "super-secret-signing-token",
        },
        events: ["comment"],
      },
      owner,
    );
    const repoConnection = await app.domain.execute(
      "create_repository_connection",
      {
        projectId: project.id,
        repository: "acme/private-repo",
        token: "ghp_superSecretRepoToken",
        webhookSecret: "repo-hook-secret",
      },
      owner,
    );
    // Queue one comment so push, email, and webhook each have a pending delivery (repo already has
    // its access check queued).
    await app.domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: ticket.id, body: "Sensitive comment body" },
      machine,
    );

    const now = new Date("2030-06-01T12:00:00.000Z");
    const rows = await fixture.database.db.select().from(deliveries);
    const pushRow = rows.find((row) => row.deviceId !== null);
    const emailRow = rows.find((row) => row.channelId === emailChannel.id);
    const webhookRow = rows.find((row) => row.destinationId === webhookDest.id);
    const syncRow = rows.find((row) => row.connectionId === repoConnection.id);
    expect(pushRow && emailRow && webhookRow && syncRow).toBeTruthy();

    await fixture.database.db
      .update(deliveries)
      .set({
        createdAt: new Date(now.getTime() - 90_000),
        availableAt: new Date(now.getTime() - 30_000),
        leasedUntil: new Date(now.getTime() + 60_000),
      })
      .where(eq(deliveries.id, pushRow!.id));
    await fixture.database.db
      .update(deliveries)
      .set({
        createdAt: new Date(now.getTime() - 120_000),
        availableAt: new Date(now.getTime() + 60_000),
      })
      .where(eq(deliveries.id, emailRow!.id));
    await fixture.database.db
      .update(deliveries)
      .set({
        createdAt: new Date(now.getTime() - 45_000),
        availableAt: new Date(now.getTime() - 45_000),
      })
      .where(eq(deliveries.id, webhookRow!.id));
    await fixture.database.db
      .update(deliveries)
      .set({
        createdAt: new Date(now.getTime() - 15_000),
        availableAt: new Date(now.getTime() - 15_000),
      })
      .where(eq(deliveries.id, syncRow!.id));

    expect(await outboxStatus(fixture.database, now)).toEqual({
      pending: 4,
      due: 3,
      active: 1,
      oldestPendingAgeMs: 120_000,
      deliveryLagMs: 45_000,
      channels: {
        push: {
          pending: 1,
          due: 1,
          active: 1,
          oldestPendingAgeMs: 90_000,
          deliveryLagMs: 30_000,
        },
        email: {
          pending: 1,
          due: 0,
          active: 0,
          oldestPendingAgeMs: 120_000,
          deliveryLagMs: null,
        },
        webhook: {
          pending: 1,
          due: 1,
          active: 0,
          oldestPendingAgeMs: 45_000,
          deliveryLagMs: 45_000,
        },
        sync: {
          pending: 1,
          due: 1,
          active: 0,
          oldestPendingAgeMs: 15_000,
          deliveryLagMs: 15_000,
        },
      },
    });

    const response = await app.app.fetch(
      new Request(`${fixture.config.KANVIL_URL}/api/v1/admin/instance`, {
        headers: { Cookie: adminCookie, Origin: fixture.config.KANVIL_URL },
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const parsed = adminInstanceSchema.parse(JSON.parse(text));
    expect(parsed.outbox.pending).toBe(4);
    expect(parsed.outbox.channels.push.pending).toBe(1);
    expect(parsed.outbox.channels.email.pending).toBe(1);
    expect(parsed.outbox.channels.webhook.pending).toBe(1);
    expect(parsed.outbox.channels.sync.pending).toBe(1);
    for (const secret of [
      ticket.title,
      ticket.key,
      "Sensitive comment body",
      "secret-recipient@example.test",
      "secret-hook.example.test",
      "super-secret-signing-token",
      "ghp_superSecretRepoToken",
      "repo-hook-secret",
    ])
      expect(text).not.toContain(secret);
  });
});
