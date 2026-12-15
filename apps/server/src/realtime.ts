import pg from "pg";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { ApiError } from "@kanvil/contracts";
import type { Config } from "./config.ts";
import { canAccessQuarantined, hasScope } from "./project-access.ts";
import type { Actor, Domain, EventBatch, EventClock, EventScope } from "./domain.ts";
import type { AccessControl } from "./access.ts";

// Bounded project fan-out keeps PostgreSQL NOTIFY payloads well under the 8 KiB limit and
// avoids large broker envelopes; wider batches fall back to a global wakeup.
export const maxWakeupProjects = 32;

// Events that can change who may read a project, change its alias/remote, or carry a farewell
// audience always trigger a global wakeup so every subscriber refreshes its access view.
export const globalWakeupEventTypes = [
  "project.created",
  "project.updated",
  "project.deleted",
  "project.transferred",
  "project.archived",
  "project.restored",
  "membership.updated",
  "workspace.owner_changed",
  "role.created",
  "role.updated",
  "role.deleted",
] as const;

const globalWakeupEventSet = new Set<string>(globalWakeupEventTypes);

export interface Wakeup {
  readonly global: boolean;
  readonly cursor?: bigint;
  readonly projectIds?: readonly string[];
}

export const globalWakeup: Wakeup = { global: true };

const wakeupPayloadSchema = z.object({
  cursor: z.string().regex(/^\d+$/),
  projectIds: z.array(z.uuid()).min(1).max(maxWakeupProjects).optional(),
});

export function isGlobalWakeupEvent(type: string) {
  return globalWakeupEventSet.has(type);
}

export function formatWakeup(
  cursor: bigint,
  rows: readonly { projectId: string; type: string }[],
): string {
  if (!rows.length || rows.some((row) => isGlobalWakeupEvent(row.type))) {
    return JSON.stringify({ cursor: cursor.toString() });
  }
  const projectIds = [...new Set(rows.map((row) => row.projectId))];
  if (projectIds.length === 0 || projectIds.length > maxWakeupProjects) {
    return JSON.stringify({ cursor: cursor.toString() });
  }
  return JSON.stringify({ cursor: cursor.toString(), projectIds });
}

export function parseWakeup(payload?: string | null): Wakeup {
  if (!payload) return globalWakeup;
  if (/^\d+$/.test(payload)) return { global: true, cursor: BigInt(payload) };
  try {
    const parsed = wakeupPayloadSchema.safeParse(JSON.parse(payload));
    if (!parsed.success) return globalWakeup;
    const cursor = BigInt(parsed.data.cursor);
    return parsed.data.projectIds
      ? { global: false, cursor, projectIds: parsed.data.projectIds }
      : { global: true, cursor };
  } catch {
    return globalWakeup;
  }
}

export async function createRealtime(config: Config) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  let client: pg.Client | undefined,
    closed = false,
    retry: ReturnType<typeof setTimeout> | undefined;
  async function connect() {
    if (closed) return;
    const connection = new pg.Client({
      connectionString: config.DATABASE_URL,
      application_name: "kanvil-realtime",
    });
    client = connection;
    const disconnected = () => {
      if (client !== connection || closed) return;
      client = undefined;
      void connection.end().catch(() => {});
      clearTimeout(retry);
      retry = setTimeout(() => {
        void connect();
      }, 1000);
    };
    connection.on("error", disconnected);
    connection.on("end", disconnected);
    connection.on("notification", (message) =>
      emitter.emit("change", parseWakeup(message.payload)),
    );
    try {
      await connection.connect();
      await connection.query("LISTEN kanvil_events");
      emitter.emit("change", globalWakeup);
    } catch {
      disconnected();
    }
  }
  await connect();
  return {
    subscribe(listener: (wakeup: Wakeup) => void) {
      emitter.on("change", listener);
      return () => {
        emitter.off("change", listener);
      };
    },
    async close() {
      closed = true;
      clearTimeout(retry);
      emitter.emit("close");
      emitter.removeAllListeners();
      await client?.end();
    },
    onClose(listener: () => void) {
      emitter.on("close", listener);
      return () => {
        emitter.off("close", listener);
      };
    },
  };
}
export type Realtime = Awaited<ReturnType<typeof createRealtime>>;

export interface EventStreamWriter {
  writeSSE(message: { event?: string; id?: string; data: string }): Promise<void>;
  write(input: string): Promise<unknown>;
  onAbort(listener: () => void): void;
}

export interface EventStreamSource {
  subscribe(listener: (wakeup: Wakeup) => void): () => void;
  onClose(listener: () => void): () => void;
}

type WakeMode = "revalidate" | "wakeup" | "catchup";

const modePriority: Record<WakeMode, number> = {
  revalidate: 1,
  wakeup: 2,
  catchup: 3,
};

function mergeMode(current: WakeMode | null, next: WakeMode): WakeMode {
  return current && modePriority[current] >= modePriority[next] ? current : next;
}

interface StreamSubscriber {
  readonly cursor: bigint;
  readonly credentialId: string | undefined;
  matches(wakeup: Wakeup): boolean;
  wake(mode: WakeMode, generation: number): void;
  stop(): void;
}

const defaultKeepaliveMs = 15_000;
const defaultCatchupMs = 30_000;
const defaultRecentBatchTtlMs = 50;
const maxRecentBatches = 128;

function serializeEvent(value: unknown) {
  return JSON.stringify(value, (_, item: unknown) =>
    typeof item === "bigint" ? item.toString() : item,
  );
}

function actorAccessKey(actor: Actor) {
  return JSON.stringify([
    actor.id,
    actor.admin,
    actor.machine,
    actor.ownerId,
    canAccessQuarantined(actor),
    [...actor.scopes].toSorted(),
    actor.projectIds ? [...actor.projectIds].toSorted() : null,
  ]);
}

function revalidateKey(request: Request, identity: Actor) {
  if (identity.machine) return `credential:${identity.ownerId}`;
  const cookie = request.headers.get("cookie") ?? "";
  const hash = createHash("sha256").update(cookie).digest("base64url");
  return `session:${identity.id}:${hash}`;
}

function scopeKey(identity: Actor, rawProjectId?: string) {
  return JSON.stringify([
    identity.id,
    identity.admin,
    hasScope(identity, "read"),
    canAccessQuarantined(identity),
    identity.projectIds ? [...identity.projectIds].toSorted() : null,
    rawProjectId ?? null,
  ]);
}

function batchKey(scope: EventScope, cursor: bigint) {
  if (scope.kind === "project") return `project:${scope.projectId}:${cursor}`;
  const restricted = scope.restrictedProjectIds ? scope.restrictedProjectIds.join(",") : "*";
  return `all:${cursor}:${scope.admin ? "admin" : scope.actorId}:${scope.canAccessQuarantined ? 1 : 0}:${restricted}:${scope.projectIds.join(",")}`;
}

function batchAffectedByProjects(key: string, projectIds: readonly string[]) {
  if (key.startsWith("all:")) return true;
  if (!key.startsWith("project:")) return true;
  const separator = key.indexOf(":", "project:".length);
  const projectId = separator === -1 ? "" : key.slice("project:".length, separator);
  return projectIds.includes(projectId);
}

function coalesce<T>(map: Map<string, Promise<T>>, key: string, run: () => Promise<T>) {
  const existing = map.get(key);
  if (existing) return existing;
  const promise = run().finally(() => {
    if (map.get(key) === promise) map.delete(key);
  });
  map.set(key, promise);
  return promise;
}

// Coordinates active SSE streams on one process: separates protocol keepalive from database
// scans, routes narrow project wakeups, coalesces compatible in-flight reads, and runs one
// bounded catch-up sweep for missed wakeups and out-of-band revocation.
export function createEventStreamHub(
  source: EventStreamSource,
  domain: Pick<Domain, "resolveEventScope" | "readEventClock" | "readEventBatch">,
  access: Pick<AccessControl, "revalidate">,
  options: {
    keepaliveIntervalMs?: number;
    catchupIntervalMs?: number;
    recentBatchTtlMs?: number;
  } = {},
) {
  const keepaliveIntervalMs = options.keepaliveIntervalMs ?? defaultKeepaliveMs;
  const catchupIntervalMs = options.catchupIntervalMs ?? defaultCatchupMs;
  const recentBatchTtlMs = options.recentBatchTtlMs ?? defaultRecentBatchTtlMs;

  let generation = 0;
  let closed = false;
  let catchupRunning = false;
  let catchupTimer: ReturnType<typeof setInterval> | undefined;
  let inFlightClock: Promise<EventClock> | undefined;

  const subscribers = new Set<StreamSubscriber>();
  const inFlightRevalidate = new Map<string, Promise<Actor>>();
  const inFlightScope = new Map<string, Promise<EventScope>>();
  const inFlightBatch = new Map<string, Promise<EventBatch>>();
  const recentBatches = new Map<
    string,
    { generation: number; storedAt: number; batch: EventBatch }
  >();

  function readClock() {
    if (inFlightClock) return inFlightClock;
    const promise = domain.readEventClock().finally(() => {
      if (inFlightClock === promise) inFlightClock = undefined;
    });
    inFlightClock = promise;
    return promise;
  }

  function revalidate(request: Request, identity: Actor) {
    return coalesce(inFlightRevalidate, revalidateKey(request, identity), () =>
      access.revalidate(request, identity),
    );
  }

  function resolveScope(identity: Actor, rawProjectId?: string) {
    if (!hasScope(identity, "read")) {
      return Promise.reject(new ApiError(403, "insufficient_scope", "Read permission is required"));
    }
    return coalesce(inFlightScope, scopeKey(identity, rawProjectId), () =>
      domain.resolveEventScope(identity, rawProjectId),
    );
  }

  function readBatch(scope: EventScope, cursor: bigint, wakeGen: number): Promise<EventBatch> {
    const key = batchKey(scope, cursor);
    const cached = recentBatches.get(key);
    if (
      cached &&
      cached.generation === wakeGen &&
      cached.generation === generation &&
      Date.now() - cached.storedAt <= recentBatchTtlMs
    ) {
      return Promise.resolve(cached.batch);
    }
    const existing = inFlightBatch.get(key);
    if (existing) return existing;
    const startedGen = generation;
    const promise = domain
      .readEventBatch(scope, cursor)
      .then((batch) => {
        if (!closed && startedGen === generation && subscribers.size > 0) {
          if (recentBatches.size >= maxRecentBatches) {
            const oldest = recentBatches.keys().next().value;
            if (oldest !== undefined) recentBatches.delete(oldest);
          }
          recentBatches.set(key, { generation: startedGen, storedAt: Date.now(), batch });
        }
        return batch;
      })
      .finally(() => {
        if (inFlightBatch.get(key) === promise) inFlightBatch.delete(key);
      });
    inFlightBatch.set(key, promise);
    return promise;
  }

  async function runCatchup() {
    if (closed || catchupRunning || subscribers.size === 0) return;
    catchupRunning = true;
    try {
      recentBatches.clear();
      inFlightBatch.clear();
      inFlightClock = undefined;
      let clock: EventClock;
      try {
        clock = await readClock();
      } catch {
        return;
      }
      if (closed || subscribers.size === 0) return;
      const catchupGen = ++generation;
      inFlightRevalidate.clear();
      inFlightScope.clear();
      for (const subscriber of subscribers) {
        const needsReplay = subscriber.cursor < clock.floor || subscriber.cursor !== clock.value;
        subscriber.wake(needsReplay ? "catchup" : "revalidate", catchupGen);
      }
    } finally {
      catchupRunning = false;
    }
  }

  function ensureCatchupTimer() {
    if (catchupTimer || closed || subscribers.size === 0) return;
    catchupTimer = setInterval(() => {
      void runCatchup();
    }, catchupIntervalMs);
    catchupTimer.unref?.();
  }

  function stopCatchupTimer() {
    if (!catchupTimer) return;
    clearInterval(catchupTimer);
    catchupTimer = undefined;
  }

  function register(subscriber: StreamSubscriber) {
    subscribers.add(subscriber);
    ensureCatchupTimer();
  }

  function unregister(subscriber: StreamSubscriber) {
    subscribers.delete(subscriber);
    if (subscribers.size === 0) {
      stopCatchupTimer();
      recentBatches.clear();
    }
  }

  function handleWakeup(wakeup: Wakeup) {
    if (closed) return;
    const nextGen = ++generation;
    inFlightClock = undefined;
    if (wakeup.global || !wakeup.projectIds?.length) {
      inFlightRevalidate.clear();
      inFlightScope.clear();
      inFlightBatch.clear();
      recentBatches.clear();
    } else {
      for (const key of inFlightBatch.keys()) {
        if (batchAffectedByProjects(key, wakeup.projectIds)) inFlightBatch.delete(key);
      }
      for (const key of recentBatches.keys()) {
        if (batchAffectedByProjects(key, wakeup.projectIds)) recentBatches.delete(key);
      }
    }
    if (subscribers.size === 0) return;
    for (const subscriber of subscribers) {
      if (subscriber.matches(wakeup)) subscriber.wake("wakeup", nextGen);
    }
  }

  function invalidateCredential(credentialId: string) {
    if (closed) return;
    inFlightRevalidate.delete(`credential:${credentialId}`);
    const nextGen = generation;
    for (const subscriber of subscribers) {
      if (subscriber.credentialId === credentialId) subscriber.wake("revalidate", nextGen);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    stopCatchupTimer();
    unsubscribeSource();
    unsubscribeClose();
    inFlightClock = undefined;
    inFlightRevalidate.clear();
    inFlightScope.clear();
    inFlightBatch.clear();
    recentBatches.clear();
    for (const subscriber of subscribers) subscriber.stop();
    subscribers.clear();
  }

  const unsubscribeSource = source.subscribe(handleWakeup);
  const unsubscribeClose = source.onClose(close);

  return {
    generation: () => generation,
    activeCount: () => subscribers.size,
    resolveInitialScope: resolveScope,
    readClock,
    invalidateCredential,
    close,
    async serve(streamOptions: {
      request: Request;
      actor: Actor;
      rawProjectId?: string | undefined;
      initialScope: EventScope;
      initialBatch: EventBatch;
      connectGeneration: number;
      stream: EventStreamWriter;
    }) {
      const { request, rawProjectId, stream } = streamOptions;
      if (closed) return;

      let active = true;
      let busy = true;
      let writingKeepalive = false;
      let pendingMode: WakeMode | null = null;
      let pendingGeneration = generation;
      let cursor = streamOptions.initialBatch.cursor;
      let identity = streamOptions.actor;
      let scope = streamOptions.initialScope;
      let scopeProjectSet = scope.kind === "all" ? new Set(scope.projectIds) : undefined;

      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });

      const stop = () => {
        if (!active) return;
        active = false;
        clearInterval(keepalive);
        unregister(subscriber);
        finish();
      };

      const writeBatch = async (batch: EventBatch, emitEmptyCheckpoint: boolean) => {
        for (const event of batch.items) {
          if (!active) return;
          await stream.writeSSE({
            event: "change",
            id: event.id.toString(),
            data: serializeEvent(event),
          });
        }
        const advanced = batch.cursor > cursor;
        cursor = batch.cursor;
        if (active && (emitEmptyCheckpoint || advanced || batch.items.length > 0)) {
          await stream.writeSSE({
            event: "checkpoint",
            id: cursor.toString(),
            data: JSON.stringify({ cursor: cursor.toString() }),
          });
        }
      };

      const pump = async (initialMode: WakeMode, initialGen: number) => {
        if (!active) return;
        if (busy) {
          pendingMode = mergeMode(pendingMode, initialMode);
          pendingGeneration = Math.max(pendingGeneration, initialGen);
          return;
        }
        busy = true;
        let mode: WakeMode | null = initialMode;
        let wakeGen = initialGen;
        try {
          while (mode !== null) {
            if (!active) break;
            const currentMode = mode;
            const currentGen = wakeGen;
            mode = null;
            const previousAccess = actorAccessKey(identity);
            const nextIdentity = await revalidate(request, identity);
            if (!active) break;
            identity = nextIdentity;
            const accessChanged = actorAccessKey(identity) !== previousAccess;
            if (currentMode !== "revalidate" || accessChanged) {
              const nextScope = await resolveScope(identity, rawProjectId);
              if (!active) break;
              scope = nextScope;
              scopeProjectSet =
                nextScope.kind === "all" ? new Set(nextScope.projectIds) : undefined;
              const batch = await readBatch(nextScope, cursor, currentGen);
              if (!active) break;
              await writeBatch(batch, false);
              if (batch.items.length === 200) {
                mode = mergeMode(mode, currentMode === "catchup" ? "catchup" : "wakeup");
                wakeGen = Math.max(wakeGen, generation);
              }
            }
            if (pendingMode !== null) {
              mode = mergeMode(mode, pendingMode);
              wakeGen = Math.max(wakeGen, pendingGeneration);
              pendingMode = null;
            }
          }
        } catch (error) {
          if (active && error instanceof ApiError)
            await stream
              .writeSSE({
                event: "error",
                data: JSON.stringify({
                  status: error.status,
                  code: error.code,
                  message: error.message,
                }),
              })
              .catch(() => {});
          stop();
        } finally {
          busy = false;
          if (active && pendingMode !== null) {
            const nextMode = pendingMode;
            const nextGen = pendingGeneration;
            pendingMode = null;
            void pump(nextMode, nextGen);
          }
        }
      };

      const subscriber: StreamSubscriber = {
        get cursor() {
          return cursor;
        },
        get credentialId() {
          return identity.machine ? identity.ownerId : undefined;
        },
        matches(wakeup) {
          if (wakeup.global) return true;
          if (wakeup.cursor !== undefined && cursor >= wakeup.cursor) return false;
          if (!wakeup.projectIds?.length) return true;
          if (scope.kind === "project") return wakeup.projectIds.includes(scope.projectId);
          return wakeup.projectIds.some((id) => scopeProjectSet?.has(id));
        },
        wake(mode, wakeGen) {
          void pump(mode, wakeGen);
        },
        stop,
      };

      const sendKeepalive = () => {
        if (!active || busy || writingKeepalive) return;
        writingKeepalive = true;
        void stream
          .write(": keepalive\n\n")
          .catch(() => {
            stop();
          })
          .finally(() => {
            writingKeepalive = false;
          });
      };

      register(subscriber);
      const keepalive = setInterval(sendKeepalive, keepaliveIntervalMs);
      keepalive.unref?.();
      stream.onAbort(stop);

      try {
        await writeBatch(streamOptions.initialBatch, true);
        if (
          active &&
          (streamOptions.initialBatch.items.length === 200 ||
            generation !== streamOptions.connectGeneration)
        ) {
          pendingMode = mergeMode(pendingMode, "wakeup");
          pendingGeneration = Math.max(pendingGeneration, generation);
        }
      } catch {
        stop();
      } finally {
        busy = false;
      }
      if (active && pendingMode !== null) {
        const nextMode = pendingMode;
        const nextGen = pendingGeneration;
        pendingMode = null;
        await pump(nextMode, nextGen);
      }
      await done;
    },
  };
}
export type EventStreamHub = ReturnType<typeof createEventStreamHub>;
