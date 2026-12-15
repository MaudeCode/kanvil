import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { EventEmitter } from "node:events";
import { ApiError } from "@kanvil/contracts";
import {
  createEventStreamHub,
  formatWakeup,
  globalWakeup,
  maxWakeupProjects,
  parseWakeup,
  type EventStreamSource,
  type EventStreamWriter,
  type Wakeup,
} from "./realtime.ts";
import type { Actor, EventBatch, EventClock, EventScope } from "./domain.ts";

function fakeSource() {
  const emitter = new EventEmitter();
  return {
    source: {
      subscribe(listener: (wakeup: Wakeup) => void) {
        emitter.on("change", listener);
        return () => emitter.off("change", listener);
      },
      onClose(listener: () => void) {
        emitter.on("close", listener);
        return () => emitter.off("close", listener);
      },
    } satisfies EventStreamSource,
    emit(wakeup: Wakeup) {
      emitter.emit("change", wakeup);
    },
    close() {
      emitter.emit("close");
    },
  };
}

function fakeWriter(onWrite?: () => Promise<void>) {
  const events: { event?: string; id?: string; data: string }[] = [];
  const raw: string[] = [];
  let abortListener: (() => void) | undefined;
  const writer: EventStreamWriter = {
    async writeSSE(message) {
      if (onWrite) await onWrite();
      events.push(message);
    },
    async write(input) {
      raw.push(input);
    },
    onAbort(listener) {
      abortListener = listener;
    },
  };
  return {
    writer,
    events,
    raw,
    abort() {
      abortListener?.();
    },
  };
}

function makeActor(overrides: Partial<Actor> = {}): Actor {
  return {
    id: overrides.id ?? "user-1",
    admin: overrides.admin ?? false,
    machine: overrides.machine ?? false,
    ownerId: overrides.ownerId ?? overrides.id ?? "user-1",
    scopes: overrides.scopes ?? ["read", "write"],
    ...(overrides.projectIds ? { projectIds: overrides.projectIds } : {}),
  };
}

const projectA = "11111111-1111-4111-8111-111111111111";
const projectB = "22222222-2222-4222-8222-222222222222";

function allScopeOf(actor: Actor): EventScope {
  return {
    kind: "all",
    projectIds: [projectA],
    actorId: actor.id,
    admin: actor.admin,
    canAccessQuarantined: !actor.machine || actor.scopes.includes("quarantine"),
    restrictedProjectIds: null,
  };
}

describe("realtime wakeups and stream hub", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats and parses narrow project wakeups with global fallbacks", () => {
    const narrow = formatWakeup(42n, [
      { projectId: projectA, type: "ticket.created" },
      { projectId: projectA, type: "comment.created" },
    ]);
    expect(parseWakeup(narrow)).toEqual({
      global: false,
      cursor: 42n,
      projectIds: [projectA],
    });

    const accessChange = formatWakeup(43n, [
      { projectId: projectA, type: "ticket.updated" },
      { projectId: projectA, type: "membership.updated" },
    ]);
    expect(parseWakeup(accessChange)).toEqual({ global: true, cursor: 43n });

    const many = Array.from({ length: maxWakeupProjects + 1 }, (_, index) => ({
      projectId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      type: "ticket.updated",
    }));
    expect(parseWakeup(formatWakeup(44n, many))).toEqual({ global: true, cursor: 44n });

    expect(parseWakeup("99")).toEqual({ global: true, cursor: 99n });
    expect(parseWakeup("")).toEqual(globalWakeup);
    expect(parseWakeup(null)).toEqual(globalWakeup);
    expect(parseWakeup("{not-json")).toEqual(globalWakeup);
    expect(parseWakeup(JSON.stringify({ cursor: "10", projectIds: ["not-a-uuid"] }))).toEqual(
      globalWakeup,
    );
  });

  it("isolates slow and aborted subscribers without delaying fast readers or leaking timers", async () => {
    const bus = fakeSource();
    let releaseSlow!: () => void;
    let blockSlow = false;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slow = fakeWriter(() => (blockSlow ? slowGate : Promise.resolve()));
    const fast = fakeWriter();
    let batchReads = 0;

    const hub = createEventStreamHub(
      bus.source,
      {
        resolveEventScope: async (_identity, projectId) => ({
          kind: "project",
          projectId: projectId ?? projectA,
        }),
        readEventClock: async () => ({ floor: 0n, value: 11n }),
        readEventBatch: async (_scope, cursor): Promise<EventBatch> => {
          batchReads++;
          if (cursor >= 11n) return { items: [], cursor: 11n };
          return {
            items: [
              {
                id: 11n,
                projectId: projectA,
                ticketId: null,
                actorId: "user-1",
                type: "ticket.updated",
                data: { title: "Fast delivery" },
                createdAt: new Date("2026-12-15T00:00:00Z"),
              },
            ],
            cursor: 11n,
          };
        },
      },
      { revalidate: async (_req, actor) => actor },
      { keepaliveIntervalMs: 60_000, catchupIntervalMs: 60_000 },
    );

    const actor1 = makeActor({ id: "user-1" });
    const actor2 = makeActor({ id: "user-2" });
    const initialScope: EventScope = { kind: "project", projectId: projectA };
    const initialBatch: EventBatch = { items: [], cursor: 10n };

    const slowTask = hub.serve({
      request: new Request("http://localhost/api/v1/events", { headers: { Cookie: "s=1" } }),
      actor: actor1,
      rawProjectId: projectA,
      initialScope,
      initialBatch,
      connectGeneration: hub.generation(),
      stream: slow.writer,
    });
    const fastTask = hub.serve({
      request: new Request("http://localhost/api/v1/events", { headers: { Cookie: "s=2" } }),
      actor: actor2,
      rawProjectId: projectA,
      initialScope,
      initialBatch,
      connectGeneration: hub.generation(),
      stream: fast.writer,
    });

    await expect.poll(() => fast.events.length).toBe(1);
    await expect.poll(() => slow.events.length).toBe(1);
    expect(hub.activeCount()).toBe(2);

    // Block the slow subscriber on its next SSE write; the fast subscriber must still finish immediately.
    blockSlow = true;
    bus.emit({ global: false, cursor: 11n, projectIds: [projectA] });

    await expect
      .poll(() => fast.events.some((e) => e.event === "change" && e.id === "11"))
      .toBe(true);
    expect(batchReads).toBe(1);
    expect(slow.events.some((e) => e.event === "change")).toBe(false);

    // Abort the stalled subscriber while its write is pending, then close cleanly.
    slow.abort();
    releaseSlow();
    await slowTask;
    expect(hub.activeCount()).toBe(1);

    fast.abort();
    await fastTask;
    expect(hub.activeCount()).toBe(0);
    hub.close();
  });

  it("never shares unfiltered event batches across distinct non-admin users or quarantine visibility", async () => {
    const bus = fakeSource();
    const seenScopes: EventScope[] = [];
    const hub = createEventStreamHub(
      bus.source,
      {
        resolveEventScope: async (identity): Promise<EventScope> => ({
          kind: "all",
          projectIds: [projectA],
          actorId: identity.id,
          admin: identity.admin,
          canAccessQuarantined: !identity.machine || identity.scopes.includes("quarantine"),
          restrictedProjectIds: identity.projectIds ? [...identity.projectIds] : null,
        }),
        readEventClock: async () => ({ floor: 0n, value: 2n }),
        readEventBatch: async (scope): Promise<EventBatch> => {
          seenScopes.push(scope);
          return {
            items: [
              {
                id: 2n,
                projectId: projectA,
                ticketId: null,
                actorId: scope.kind === "all" ? scope.actorId : null,
                type: "project.deleted",
                data: {},
                createdAt: new Date("2026-12-15T00:00:00Z"),
              },
            ],
            cursor: 2n,
          };
        },
      },
      { revalidate: async (_req, actor) => actor },
      { keepaliveIntervalMs: 60_000, catchupIntervalMs: 60_000 },
    );

    const w1 = fakeWriter();
    const w2 = fakeWriter();
    const w3 = fakeWriter();
    const user1 = makeActor({ id: "user-1" });
    const user2 = makeActor({ id: "user-2" });
    const key1 = makeActor({ id: "user-1", machine: true, ownerId: "key-1", scopes: ["read"] });
    const initial: EventBatch = { items: [], cursor: 1n };

    const tasks = [
      hub.serve({
        request: new Request("http://localhost/api/v1/events", { headers: { Cookie: "u1" } }),
        actor: user1,
        initialScope: allScopeOf(user1),
        initialBatch: initial,
        connectGeneration: hub.generation(),
        stream: w1.writer,
      }),
      hub.serve({
        request: new Request("http://localhost/api/v1/events", { headers: { Cookie: "u2" } }),
        actor: user2,
        initialScope: allScopeOf(user2),
        initialBatch: initial,
        connectGeneration: hub.generation(),
        stream: w2.writer,
      }),
      hub.serve({
        request: new Request("http://localhost/api/v1/events", {
          headers: { Authorization: "Bearer kv_test" },
        }),
        actor: key1,
        initialScope: allScopeOf(key1),
        initialBatch: initial,
        connectGeneration: hub.generation(),
        stream: w3.writer,
      }),
    ];

    await expect.poll(() => w1.events.length + w2.events.length + w3.events.length).toBe(3);

    // Unrelated project B narrow wakeup wakes nobody.
    bus.emit({ global: false, cursor: 2n, projectIds: [projectB] });
    await Promise.resolve();
    expect(seenScopes).toHaveLength(0);

    // Global wakeup (project.deleted) must execute 3 distinct batches: user-1 session, user-2 session,
    // and user-1 non-quarantine credential each have distinct farewell/visibility contexts.
    bus.emit({ global: true, cursor: 2n });
    await expect.poll(() => seenScopes.length).toBe(3);
    expect(
      seenScopes.map((s) => (s.kind === "all" ? `${s.actorId}:${s.canAccessQuarantined}` : "")),
    ).toEqual(expect.arrayContaining(["user-1:true", "user-2:true", "user-1:false"]));

    w1.abort();
    w2.abort();
    w3.abort();
    await Promise.all(tasks);
    hub.close();
  });

  it("shares one clock check on idle catch-up, skips event scans when unchanged, and enforces revocation and snapshot_required", async () => {
    vi.useFakeTimers();
    const bus = fakeSource();
    let clock: EventClock = { floor: 0n, value: 5n };
    let clockReads = 0;
    let scopeReads = 0;
    let batchReads = 0;
    let revoked = false;

    const hub = createEventStreamHub(
      bus.source,
      {
        resolveEventScope: async () => {
          scopeReads++;
          return { kind: "project", projectId: projectA };
        },
        readEventClock: async () => {
          clockReads++;
          return clock;
        },
        readEventBatch: async (_scope, cursor) => {
          batchReads++;
          if (cursor < clock.floor)
            throw new ApiError(410, "snapshot_required", "Fetch a fresh snapshot");
          return { items: [], cursor: clock.value };
        },
      },
      {
        revalidate: async (_req, actor) => {
          if (revoked && actor.ownerId === "key-revoked")
            throw new ApiError(401, "unauthorized", "Revoked");
          return actor;
        },
      },
      { keepaliveIntervalMs: 1000, catchupIntervalMs: 5000 },
    );

    const w1 = fakeWriter();
    const w2 = fakeWriter();
    const initialScope: EventScope = { kind: "project", projectId: projectA };
    const initialBatch: EventBatch = { items: [], cursor: 5n };
    const task1 = hub.serve({
      request: new Request("http://localhost/api/v1/events", { headers: { Cookie: "same" } }),
      actor: makeActor({ id: "user-1" }),
      rawProjectId: projectA,
      initialScope,
      initialBatch,
      connectGeneration: hub.generation(),
      stream: w1.writer,
    });
    const task2 = hub.serve({
      request: new Request("http://localhost/api/v1/events"),
      actor: makeActor({ id: "user-2", machine: true, ownerId: "key-revoked" }),
      rawProjectId: projectA,
      initialScope,
      initialBatch,
      connectGeneration: hub.generation(),
      stream: w2.writer,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(w1.raw).toEqual([": keepalive\n\n"]);
    expect(w2.raw).toEqual([": keepalive\n\n"]);
    expect(clockReads).toBe(0);
    expect(batchReads).toBe(0);

    // At 5000ms catch-up runs once for both idle subscribers: 1 shared clock read, 0 scope/event reads.
    await vi.advanceTimersByTimeAsync(4000);
    expect(clockReads).toBe(1);
    expect(scopeReads).toBe(0);
    expect(batchReads).toBe(0);

    // Out-of-band revocation of key-revoked is caught on the next catch-up tick.
    revoked = true;
    await vi.advanceTimersByTimeAsync(5000);
    await task2;
    expect(w2.events.at(-1)).toMatchObject({ event: "error" });
    expect(w2.events.at(-1)?.data).toContain('"status":401');

    // Expired floor triggers 410 snapshot_required on the remaining stream.
    clock = { floor: 10n, value: 10n };
    await vi.advanceTimersByTimeAsync(5000);
    await task1;
    expect(w1.events.at(-1)).toMatchObject({ event: "error" });
    expect(w1.events.at(-1)?.data).toContain('"status":410');
    expect(hub.activeCount()).toBe(0);
    hub.close();
  });

  it("never coalesces scope resolution across credentials with different read authorization", async () => {
    const bus = fakeSource();
    let releaseScope!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseScope = resolve;
    });
    let resolveCalls = 0;
    const hub = createEventStreamHub(
      bus.source,
      {
        resolveEventScope: async (_identity, projectId): Promise<EventScope> => {
          resolveCalls++;
          await gate;
          return { kind: "project", projectId: projectId ?? projectA };
        },
        readEventClock: async () => ({ floor: 0n, value: 1n }),
        readEventBatch: async () => ({ items: [], cursor: 1n }),
      },
      { revalidate: async (_req, actor) => actor },
    );

    const readable = makeActor({
      id: "user-1",
      machine: true,
      ownerId: "key-read-quarantine",
      scopes: ["read", "quarantine"],
      projectIds: [projectA],
    });
    const quarantineOnly = makeActor({
      id: "user-1",
      machine: true,
      ownerId: "key-quarantine-only",
      scopes: ["quarantine"],
      projectIds: [projectA],
    });

    const allowed = hub.resolveInitialScope(readable, projectA);
    const rejected = hub.resolveInitialScope(quarantineOnly, projectA);

    await expect(rejected).rejects.toMatchObject({ status: 403, code: "insufficient_scope" });
    releaseScope();
    await expect(allowed).resolves.toEqual({ kind: "project", projectId: projectA });
    expect(resolveCalls).toBe(1);
    hub.close();
  });
});
