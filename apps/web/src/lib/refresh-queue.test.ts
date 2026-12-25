import { expect, it } from "vite-plus/test";
import {
  ApiError,
  eventSchema,
  operations,
  ticketSchema,
  ticketListRowSchema,
  type Input,
} from "@kanvil/contracts";
import { createClient } from "@kanvil/client";
import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  affectedBy,
  cachedAction,
  coalesceRefresh,
  createRefreshQueue,
  liveRefresh,
  mutationChanges,
  nextClaimExpiry,
  refreshCache,
} from "@kanvil/client/refresh";
import {
  planInitialBulkBatches,
  planRecoveryBulkBatches,
  runBulkTicketUpdate,
  type BulkChanges,
  type BulkEdit,
} from "./bulk-edit.ts";

const writing =
  (changes: BulkChanges): BulkEdit =>
  () =>
    changes;
const event = eventSchema.parse({
  id: "1",
  projectId: "00000000-0000-4000-8000-000000000001",
  ticketId: null,
  actorId: "actor",
  type: "ticket.updated",
  data: {},
  createdAt: "2026-01-01T00:00:00.000Z",
});
it("merges a burst into one follow-up and retains the full reset barrier", async () => {
  const controller = new AbortController();
  const batches: ((typeof event)[] | undefined)[] = [];
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queue = createRefreshQueue(async (events) => {
    batches.push(events);
    if (batches.length === 1) await held;
  }, controller.signal);
  queue.push(event);
  await Promise.resolve();
  for (let i = 0; i < 50; i++) queue.push({ ...event, id: String(i + 2) });
  expect(batches).toHaveLength(1);
  release?.();
  await Promise.resolve();
  await Promise.resolve();
  expect(batches).toHaveLength(2);
  expect(batches[1]).toHaveLength(50);
  await queue.flush();
  expect(batches.at(-1)).toBeUndefined();
});
it("does not start queued refreshes after the subscription aborts", async () => {
  const controller = new AbortController();
  let count = 0;
  const queue = createRefreshQueue(async () => {
    count++;
  }, controller.signal);
  queue.push(event);
  controller.abort();
  await queue.flush();
  expect(count).toBe(0);
});

function deferred() {
  let release: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release: () => release() };
}
it("consumes 50 streamed changes while a 100-page refresh is held, with one follow-up", async () => {
  const controller = new AbortController();
  const cache = new QueryClient();
  const first = deferred(),
    held = deferred(),
    delivered = deferred(),
    finished = deferred();
  let rounds = 0,
    requests = 0,
    events = 0;
  const unsubscribes = Array.from({ length: 100 }, (_page, offset) =>
    new QueryObserver(cache, {
      queryKey: [
        "kanvil",
        "https://fixture.invalid",
        "list_tickets",
        { projectId: event.projectId, offset },
      ],
      initialData: Array.from({ length: 100 }, (_ticket, index) => ({ id: `${offset}-${index}` })),
      staleTime: Infinity,
      queryFn: async () => {
        requests++;
        await held.promise;
        return [];
      },
    }).subscribe(() => {}),
  );
  const queue = createRefreshQueue(async (batch) => {
    rounds++;
    first.release();
    await cache.invalidateQueries({
      predicate: (query) => !!batch?.some((change) => affectedBy(change)(query)),
    });
    if (rounds === 2) finished.release();
  }, controller.signal);
  const changes = Array.from({ length: 51 }, (_, index) => ({ ...event, id: String(index + 1) }));
  const body = changes
    .map((change) => `event: change\nid: ${change.id}\ndata: ${JSON.stringify(change)}\n\n`)
    .join("");
  const api = createClient({
    baseUrl: "https://fixture.invalid",
    fetch: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  });
  const watching = api.subscribe({
    signal: controller.signal,
    onEvent: (change) => {
      queue.push(change);
      if (++events === changes.length) delivered.release();
    },
  });
  await first.promise;
  await delivered.promise;
  expect(rounds).toBe(1);
  expect(requests).toBe(100);
  held.release();
  await finished.promise;
  expect(rounds).toBe(2);
  expect(requests).toBe(200);
  controller.abort();
  await watching;
  for (const unsubscribe of unsubscribes) unsubscribe();
  cache.clear();
});
it("retains every affected scope while excluding unrelated queries", () => {
  const cache = new QueryClient();
  const inputs = [
    ["list_tickets", { projectId: event.projectId }],
    ["list_tickets", { projectId: "other" }],
    ["list_members", { projectId: event.projectId }],
    ["get_ticket", { projectId: event.projectId, ticketId: "changed" }],
    ["get_ticket", { projectId: event.projectId, ticketId: "other" }],
  ];
  for (const [name, input] of inputs) cache.setQueryData(["kanvil", "fixture", name, input], {});
  const changed = { ...event, ticketId: "changed" };
  expect(cache.getQueryCache().findAll().map(affectedBy(changed))).toEqual([
    true,
    false,
    false,
    true,
    false,
  ]);
  cache.clear();
});
it("refreshes an Epic's tickets, counts and filtered lists when a ticket's Epics change", () => {
  const cache = new QueryClient();
  const { projectId } = event,
    empty = { items: [], total: 0 };
  for (const [name, input] of [
    ["list_epic_tickets", { workspaceId: "w", epicId: "e" }],
    ["get_epic", { workspaceId: "w", epicId: "e" }],
    ["list_tickets", { projectId, epicId: "e" }],
    ["list_tickets", { projectId }],
  ] as const)
    cache.setQueryData(["kanvil", "fixture", name, input], empty);
  // Older events and single-Epic writes name only `epicId`.
  for (const field of ["epicIds", "epicId"]) {
    const changed = { ...event, ticketId: "changed", data: { changedFields: [field] } };
    expect(cache.getQueryCache().findAll().map(affectedBy(changed)), field).toEqual([
      true,
      true,
      true,
      false,
    ]);
  }
  cache.clear();
});
it("refreshes discussion, activity and unread data without reloading ticket rows for a comment", () => {
  const cache = new QueryClient();
  const projectId = event.projectId;
  const ticketId = "00000000-0000-4000-8000-000000000003";
  for (const [name, input] of [
    ["list_tickets", { projectId, offset: 100 }],
    ["list_projects", {}],
    ["list_my_work", { activity: 0 }],
    ["list_workspace_roles", {}],
    ["list_views", { projectId }],
    ["list_comments", { projectId, ticketId }],
    ["list_comments", { projectId, ticketId: "other" }],
    ["list_activity", { projectId, ticketId }],
    ["list_my_work", { activity: 10 }],
    ["notifications", undefined],
    ["notifications", { workspaceId: "ws-1", limit: 0 }],
    ["notifications", { workspaceId: "ws-1", projectId, pages: true }],
    ["notifications", { workspaceId: "ws-1", projectId: "other-project", pages: true }],
    ["notification-preferences", undefined],
  ])
    cache.setQueryData(["kanvil", "fixture", name, input], {});
  const changed = { ...event, ticketId, type: "comment.created" };
  const queries = cache.getQueryCache().findAll({ predicate: affectedBy(changed) });
  expect(queries.map((query) => query.queryKey[2])).toEqual([
    "list_comments",
    "list_activity",
    "list_my_work",
    "notifications",
    "notifications",
    "notifications",
  ]);
  cache.clear();
});
it("drains an event arriving between the final empty check and refresh cleanup", async () => {
  const controller = new AbortController();
  const batches: ((typeof event)[] | undefined)[] = [];
  const queue = createRefreshQueue((batch) => {
    batches.push(batch);
    return batches.length === 1
      ? Promise.resolve().then(() => {
          queueMicrotask(() => queueMicrotask(() => queue.push({ ...event, id: "2" })));
        })
      : Promise.resolve();
  }, controller.signal);
  queue.push(event);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  expect(batches).toHaveLength(2);
  expect(batches[1]?.[0]?.id).toBe("2");
});

const ticket = ticketSchema.parse({
  id: "00000000-0000-4000-8000-000000000003",
  projectId: event.projectId,
  key: "TEST-1",
  number: 1,
  title: "First",
  description: "Long body",
  acceptanceCriteria: "Keep out of list pages",
  priority: "medium",
  status: "todo",
  kind: "feature",
  difficulty: "med",
  labels: [],
  scopes: [],
  assigneeId: null,
  parentId: null,
  automationReady: false,
  holdReason: null,
  archived: false,
  dueAt: null,
  claimRequired: false,
  createdBy: "actor",
  createdAt: event.createdAt,
  updatedAt: event.createdAt,
  version: 1,
});
const api = createClient({ baseUrl: "https://fixture.invalid" });
const saved = { ...ticket, priority: "urgent" as const, version: 2 };
const change = {
  ...event,
  ticketId: ticket.id,
  data: { key: ticket.key, changedFields: ["priority"], version: saved.version },
};
const edit = {
  projectId: ticket.projectId,
  ticketId: ticket.id,
  expectedVersion: 1,
  changes: { priority: saved.priority },
};

it.each(["web", "native"])(
  "patches %s pages by version, preserves detail and refreshes only a changed order",
  async (platform) => {
    const cache = new QueryClient();
    const list = api.ticketRows("list_tickets", { projectId: ticket.projectId, sort: "number" });
    const row = ticketListRowSchema.parse(ticket);
    const page = { items: [row], total: 1 };
    const infinite = platform === "native";
    const key = infinite ? [...list.queryKey, "pages"] : list.queryKey;
    const reads: string[] = [];
    const observe = (queryKey: readonly unknown[], data: unknown, label: string) =>
      new QueryObserver(cache, {
        queryKey,
        initialData: data,
        staleTime: Infinity,
        queryFn: async () => {
          reads.push(label);
          return data;
        },
      }).subscribe(() => {});
    const subscriptions = [
      observe(key, infinite ? { pages: [page], pageParams: [0] } : page, "stable"),
      observe(
        api.ticketRows("list_tickets", { projectId: ticket.projectId, sort: "priority" }).queryKey,
        { items: [ticketListRowSchema.parse(saved)], total: 1 },
        "ranked",
      ),
      observe(api.ticketRows("list_tickets", { projectId: "other" }).queryKey, page, "unrelated"),
      observe(api.query("list_members", { projectId: ticket.projectId }).queryKey, [], "members"),
      observe(
        api.query("list_activity", { projectId: ticket.projectId, ticketId: ticket.id }).queryKey,
        [],
        "activity",
      ),
    ];
    const detail = api.query("get_ticket", {
      projectId: ticket.projectId,
      ticketId: ticket.key,
    }).queryKey;
    cache.setQueryData(detail, { ticket, subscribed: true });
    try {
      const mutation = cachedAction(api, cache, "update_ticket");
      await mutation.onSuccess(saved, edit);
      await refreshCache(cache, [change, change]);
      const current = { items: [ticketListRowSchema.parse(saved)], total: 1 };
      expect(cache.getQueryData(key)).toEqual(
        infinite ? { pages: [current], pageParams: [0] } : current,
      );
      expect(cache.getQueryData(detail)).toEqual({ ticket: saved, subscribed: true });
      expect(reads.toSorted()).toEqual(["activity", "ranked"]);
      await mutation.onSuccess(ticket, edit);
      expect(cache.getQueryData(detail)).toMatchObject({ ticket: saved });
      expect(cache.getQueryData(key)).toEqual(
        infinite ? { pages: [current], pageParams: [0] } : current,
      );
    } finally {
      subscriptions.forEach((unsubscribe) => unsubscribe());
      cache.clear();
    }
  },
);

it.each(["overdue", "today", "week"] as const)(
  "reconciles the %s list on local completion and remote reopening without a date change",
  async (due) => {
    const cache = new QueryClient();
    const row = ticketListRowSchema.parse({ ...ticket, dueAt: event.createdAt });
    const list = api.ticketRows("list_tickets", {
      projectId: ticket.projectId,
      due,
      sort: "number",
    });
    const empty = { items: [], total: 0 };
    let page = { items: [row], total: 1 };
    const stop = new QueryObserver(cache, {
      queryKey: list.queryKey,
      initialData: page,
      staleTime: Infinity,
      queryFn: async () => page,
    }).subscribe(() => {});
    try {
      page = empty;
      await cachedAction(api, cache, "update_ticket").onSuccess(
        { ...ticket, dueAt: row.dueAt, status: "done", version: 2 },
        { ...edit, changes: { status: "done" } },
      );
      expect(cache.getQueryData(list.queryKey)).toEqual(empty);
      page = { items: [{ ...row, version: 3 }], total: 1 };
      await refreshCache(cache, [
        { ...change, data: { key: ticket.key, changedFields: ["status"], version: 3 } },
      ]);
      expect(cache.getQueryData(list.queryKey)).toEqual(page);
    } finally {
      stop();
      cache.clear();
    }
  },
);

it("does not let a read started before a write overwrite the saved version", async () => {
  const cache = new QueryClient();
  const held = deferred();
  let reads = 0;
  const key = api.query("get_ticket", {
    projectId: ticket.projectId,
    ticketId: ticket.id,
  }).queryKey;
  const observer = new QueryObserver(cache, {
    queryKey: key,
    queryFn: async () => {
      if (++reads === 1) {
        await held.promise;
        return { ticket };
      }
      return { ticket: saved };
    },
  });
  const stop = observer.subscribe(() => {});
  try {
    await cachedAction(api, cache, "update_ticket").onSuccess(saved, edit);
    held.release();
    await held.promise;
    expect(reads).toBe(2);
    expect(cache.getQueryData(key)).toEqual({ ticket: saved });
  } finally {
    held.release();
    stop();
    cache.clear();
  }
});

it.each(["web", "native"])(
  "coalesces the %s comment echo in either order and recovers on reset",
  async (platform) => {
    const cache = new QueryClient();
    const controller = new AbortController();
    const invalidate = liveRefresh(cache, controller.signal, "actor");
    const input = { projectId: ticket.projectId, ticketId: ticket.id, body: "Reply" };
    const comment = {
      ...input,
      id: "00000000-0000-4000-8000-000000000004",
      actorId: "actor",
      agent: null,
      version: 1,
      createdAt: event.createdAt,
      updatedAt: event.createdAt,
    };
    const echo = {
      ...event,
      type: "comment.created",
      ticketId: ticket.id,
      viewerId: comment.actorId,
      data: { key: ticket.key, commentId: comment.id },
    };
    const mutation = cachedAction(api, cache, "add_comment");
    const reads: string[] = [];
    const watch = (key: readonly unknown[], label: string) =>
      new QueryObserver(cache, {
        queryKey: key,
        initialData: [],
        staleTime: Infinity,
        queryFn: async () => {
          reads.push(label);
          return [];
        },
      }).subscribe(() => {});
    const pages = api.ticketRows("list_tickets", { projectId: ticket.projectId }).queryKey;
    const stops = [
      watch(platform === "native" ? [...pages, "pages"] : pages, "tickets"),
      watch(
        api.query("list_comments", { projectId: input.projectId, ticketId: input.ticketId })
          .queryKey,
        "discussion",
      ),
      watch(
        api.query("list_activity", { projectId: input.projectId, ticketId: input.ticketId })
          .queryKey,
        "activity",
      ),
      watch(api.notifications().queryKey, "unread"),
      watch(api.notificationPreferences().queryKey, "settings"),
    ];
    try {
      await refreshCache(cache, [echo, echo]);
      await mutation.onSuccess(comment, input);
      expect(reads.toSorted()).toEqual(["activity", "discussion", "unread"]);
      reads.length = 0;
      const another = { ...comment, id: "00000000-0000-4000-8000-000000000005" };
      await mutation.onSuccess(another, input);
      await refreshCache(cache, [{ ...echo, data: { commentId: another.id } }]);
      expect(reads.toSorted()).toEqual(["activity", "discussion", "unread"]);
      reads.length = 0;
      await invalidate();
      expect(reads.toSorted()).toEqual(["activity", "discussion", "settings", "tickets", "unread"]);
      controller.abort();
      cache.clear();
      await invalidate(echo);
      await invalidate();
      expect(cache.getQueryCache().getAll()).toHaveLength(0);
    } finally {
      controller.abort();
      stops.forEach((stop) => stop());
      cache.clear();
    }
  },
);

it("refreshes both sides of a move and project access changes without touching public cache entries", async () => {
  const cache = new QueryClient();
  const other = "00000000-0000-4000-8000-000000000006";
  const projects = [event.projectId, other, "elsewhere"];
  const keys = projects.map((projectId) => api.ticketRows("list_tickets", { projectId }).queryKey);
  const shared = [
    "kanvil-public",
    "fixture",
    "list_public_tickets",
    { projectId: event.projectId },
  ];
  for (const key of [...keys, shared]) cache.setQueryData(key, { items: [], total: 0 });
  await refreshCache(cache, [
    { ...event, type: "ticket.moved_away", data: { ticketId: ticket.id } },
    { ...event, projectId: other, ticketId: ticket.id, type: "ticket.moved" },
  ]);
  expect([...keys, shared].map((key) => cache.getQueryState(key)?.isInvalidated)).toEqual([
    true,
    true,
    false,
    false,
  ]);
  cache.setQueryData(keys[0]!, { items: [], total: 0 });
  await refreshCache(cache, [{ ...event, type: "membership.removed" }]);
  expect(cache.getQueryState(keys[0]!)?.isInvalidated).toBe(true);
  cache.clear();
});

it.each(["web", "native"])(
  "the %s watcher coalesces a held burst and fetches its final version",
  async (platform) => {
    const cache = new QueryClient();
    const controller = new AbortController();
    const invalidate = liveRefresh(cache, controller.signal);
    const started = deferred(),
      held = deferred(),
      settled = deferred();
    let version = 2,
      reads = 0;
    const read = async () => {
      const row = ticketListRowSchema.parse({ ...ticket, version });
      if (++reads === 1) {
        started.release();
        await held.promise;
      }
      return { items: [row], total: 1 };
    };
    const initial = { items: [ticketListRowSchema.parse(ticket)], total: 1 };
    const queryKey = api.ticketRows("list_tickets", {
      projectId: ticket.projectId,
      sort: "number",
    }).queryKey;
    const stop =
      platform === "web"
        ? new QueryObserver(cache, {
            queryKey,
            queryFn: read,
            initialData: initial,
            staleTime: Infinity,
          }).subscribe((state) => {
            if (state.data?.items[0]?.version === 52) settled.release();
          })
        : new InfiniteQueryObserver(cache, {
            queryKey: [...queryKey, "pages"],
            queryFn: read,
            initialData: { pages: [initial], pageParams: [0] },
            initialPageParam: 0,
            getNextPageParam: () => undefined,
            staleTime: Infinity,
          }).subscribe((state) => {
            if (state.data?.pages[0]?.items[0]?.version === 52) settled.release();
          });
    try {
      void invalidate(change);
      await started.promise;
      for (version = 3; version <= 52; version++)
        void invalidate({ ...change, id: String(version), data: { ...change.data, version } });
      version = 52;
      expect(reads).toBe(1);
      held.release();
      await settled.promise;
      expect(reads).toBe(2);
    } finally {
      held.release();
      controller.abort();
      stop();
      cache.clear();
    }
  },
);

const bulkBodySchema = operations.bulk_update_tickets.input.omit({ projectId: true });
function bulkTestClient(
  handle: (input: Omit<Input<"bulk_update_tickets">, "projectId">) => Response | Promise<Response>,
) {
  return createClient({
    baseUrl: "https://fixture.invalid",
    fetch: async (_url, init) => {
      const text = typeof init?.body === "string" ? init.body : "{}";
      return handle(bulkBodySchema.parse(JSON.parse(text)));
    },
  });
}

it("coalesces multi-batch bulk refreshes and SSE echoes into at most one reload, including partial failure", async () => {
  const cache = new QueryClient();
  const controller = new AbortController();
  const invalidate = liveRefresh(cache, controller.signal);
  const rows = Array.from({ length: 201 }, (_, index) =>
    ticketSchema.parse({
      ...ticket,
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      key: `KAN-${index + 1}`,
      number: index + 1,
      version: 1,
    }),
  );
  const listKey = api.ticketRows("list_tickets", {
    projectId: ticket.projectId,
    sort: "priority",
  }).queryKey;
  let reads = 0;
  const stop = new QueryObserver(cache, {
    queryKey: listKey,
    initialData: { items: rows.map((row) => ticketListRowSchema.parse(row)), total: rows.length },
    staleTime: Infinity,
    queryFn: async () => {
      reads++;
      return { items: rows.map((row) => ticketListRowSchema.parse(row)), total: rows.length };
    },
  }).subscribe(() => {});
  try {
    // 1. Non-sorting 3-batch edit with mid-flight SSE echoes: 0 collection reloads.
    const nonSortingEdit = writing({ difficulty: "high" });
    const nonSorting = await runBulkTicketUpdate({
      api: bulkTestClient((payload) => {
        const updated = payload.tickets.map((item) => {
          const found = rows.find((row) => row.id === item.ticketId)!;
          return { ...found, difficulty: "high" as const, version: item.expectedVersion + 1 };
        });
        for (const item of updated)
          void invalidate({
            ...event,
            id: `${item.number}`,
            ticketId: item.id,
            data: { version: item.version, key: item.key, changedFields: ["difficulty"] },
          });
        return Response.json(updated);
      }),
      cache,
      projectId: ticket.projectId,
      edit: nonSortingEdit,
      label: "Difficulty",
      batches: planInitialBulkBatches(rows, nonSortingEdit),
      totalCount: rows.length,
    });
    expect(nonSorting.status).toBe("complete");
    expect(reads).toBe(0);

    // 2. Sorting 3-batch edit: 1 coalesced reload instead of 3.
    const rowsV2 = rows.map((row) => ({ ...row, version: 2 }));
    const sortingEdit = writing({ priority: "high" });
    const sorting = await runBulkTicketUpdate({
      api: bulkTestClient((payload) =>
        Response.json(
          payload.tickets.map((item) => {
            const found = rowsV2.find((row) => row.id === item.ticketId)!;
            return { ...found, priority: "high" as const, version: item.expectedVersion + 1 };
          }),
        ),
      ),
      cache,
      projectId: ticket.projectId,
      edit: sortingEdit,
      label: "Priority",
      batches: planInitialBulkBatches(rowsV2, sortingEdit),
      totalCount: rowsV2.length,
    });
    expect(sorting.status).toBe("complete");
    expect(reads).toBe(1);

    // 3. Partial failure after batch 1: 1 coalesced reload.
    reads = 0;
    let attempt = 0;
    const rowsV3 = rows.map((row) => ({ ...row, version: 3 }));
    const partialEdit = writing({ priority: "low" });
    const partial = await runBulkTicketUpdate({
      api: bulkTestClient((payload) => {
        attempt++;
        if (attempt === 2)
          return Response.json(
            { error: { code: "version_conflict", message: "Reload changed tickets" } },
            { status: 409 },
          );
        return Response.json(
          payload.tickets.map((item) => {
            const found = rowsV3.find((row) => row.id === item.ticketId)!;
            return { ...found, priority: "low" as const, version: item.expectedVersion + 1 };
          }),
        );
      }),
      cache,
      projectId: ticket.projectId,
      edit: partialEdit,
      label: "Priority",
      batches: planInitialBulkBatches(rowsV3, partialEdit),
      totalCount: rowsV3.length,
    });
    expect(partial.status).toBe("failed");
    expect(reads).toBe(1);

    // 4. Full reset arriving inside coalesceRefresh still flushes as a full reset.
    reads = 0;
    await coalesceRefresh(cache, async () => {
      await refreshCache(cache, undefined);
    });
    expect(reads).toBe(1);
  } finally {
    controller.abort();
    stop();
    cache.clear();
  }
});

it("reconciles versions with new requestIds after 409 conflicts and preserves exact requestId payloads after 5xx/network failures", async () => {
  const cache = new QueryClient();
  const rows = Array.from({ length: 201 }, (_, index) =>
    ticketSchema.parse({
      ...ticket,
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      key: `KAN-${index + 1}`,
      number: index + 1,
      version: 1,
    }),
  );
  let seq = 0;
  const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const toHigh = writing({ priority: "high" });
  const initialBatches = planInitialBulkBatches(rows, toHigh, nextId);
  expect(initialBatches.map((batch) => batch.tickets.length)).toEqual([100, 100, 1]);

  // Definite 409 on batch 2 -> no uncertain batch; retry reconciles versions and allocates new requestIds.
  let callIndex = 0;
  const definite = await runBulkTicketUpdate({
    api: bulkTestClient((payload) => {
      callIndex++;
      if (callIndex === 2)
        return Response.json(
          { error: { code: "version_conflict", message: "Stale" } },
          { status: 409 },
        );
      return Response.json(
        payload.tickets.map((item) => ({
          ...rows.find((row) => row.id === item.ticketId)!,
          version: item.expectedVersion + 1,
        })),
      );
    }),
    cache,
    projectId: ticket.projectId,
    edit: toHigh,
    label: "Priority",
    batches: initialBatches,
    totalCount: rows.length,
  });
  expect(definite.status).toBe("failed");
  if (definite.status !== "failed") throw new Error("expected failure");
  expect(definite.error).toBeInstanceOf(ApiError);
  expect(definite.newlyCompletedIds).toHaveLength(100);
  expect(definite.recovery.remainingIds).toHaveLength(101);
  expect(definite.recovery.uncertain).toBeUndefined();
  const reconciled = new Map(
    rows.map((row, index) => [row.id, { ...row, version: index === 150 ? 5 : row.version }]),
  );
  const definiteRetry = planRecoveryBulkBatches(definite.recovery, reconciled, nextId);
  expect(definiteRetry).toHaveLength(2);
  expect(definiteRetry[0]!.requestId).not.toBe(initialBatches[1]!.requestId);
  expect(definiteRetry[0]!.tickets[50]).toEqual({
    ticketId: rows[150]!.id,
    expectedVersion: 5,
  });
  expect(definiteRetry[1]!.tickets).toEqual([{ ticketId: rows[200]!.id, expectedVersion: 1 }]);

  // Uncertain 503 on batch 2 -> keeps exact batch 2 requestId + expectedVersion payload, reconciles batch 3.
  callIndex = 0;
  const uncertain = await runBulkTicketUpdate({
    api: bulkTestClient((payload) => {
      callIndex++;
      if (callIndex === 2)
        return Response.json(
          { error: { code: "unavailable", message: "Gateway timeout" } },
          { status: 503 },
        );
      return Response.json(
        payload.tickets.map((item) => ({
          ...rows.find((row) => row.id === item.ticketId)!,
          version: item.expectedVersion + 1,
        })),
      );
    }),
    cache,
    projectId: ticket.projectId,
    edit: toHigh,
    label: "Priority",
    batches: initialBatches,
    totalCount: rows.length,
  });
  expect(uncertain.status).toBe("failed");
  if (uncertain.status !== "failed") throw new Error("expected failure");
  expect(uncertain.recovery.uncertain).toEqual(initialBatches[1]);
  const updatedAfter503 = new Map(
    rows.map((row, index) => [
      row.id,
      { ...row, version: index === 150 ? 2 : index === 200 ? 4 : row.version },
    ]),
  );
  const uncertainRetry = planRecoveryBulkBatches(uncertain.recovery, updatedAfter503, nextId);
  expect(uncertainRetry).toHaveLength(2);
  // Batch 2 preserves exact requestId and original expectedVersion (1) for receipt replay.
  expect(uncertainRetry[0]).toEqual(initialBatches[1]);
  // Unstarted batch 3 uses reconciled version (4) and a fresh requestId.
  expect(uncertainRetry[1]!.requestId).not.toBe(initialBatches[2]!.requestId);
  expect(uncertainRetry[1]!.tickets).toEqual([{ ticketId: rows[200]!.id, expectedVersion: 4 }]);
  cache.clear();
});

const epicRow = (id: string, epicIds: string[], version = 1) => ({ id, epicIds, version });
const join: BulkEdit = ({ epicIds }) => ({ epicIds: [...epicIds, "new"] });
it("plans a bulk edit from each ticket's own Epics, again after a failure", () => {
  const batches = planInitialBulkBatches(
    [epicRow("a", []), epicRow("b", ["old"]), epicRow("c", [])],
    join,
  );
  expect(batches).toMatchObject([
    { changes: { epicIds: ["new"] }, tickets: [{ ticketId: "a" }, { ticketId: "c" }] },
    { changes: { epicIds: ["old", "new"] }, tickets: [{ ticketId: "b" }] },
  ]);
  // Someone else adds the leftover ticket to an Epic before the retry.
  const retry = planRecoveryBulkBatches(
    {
      projectId: ticket.projectId,
      edit: join,
      label: "Epic",
      completedIds: ["a", "c"],
      remainingIds: ["b"],
      totalCount: 3,
    },
    new Map([["b", epicRow("b", ["old", "theirs"], 2)]]),
  );
  expect(retry).toMatchObject([
    {
      changes: { epicIds: ["old", "theirs", "new"] },
      tickets: [{ ticketId: "b", expectedVersion: 2 }],
    },
  ]);
});

it("refreshes list readiness on hold, status, dependency, difficulty-presence and claim changes while preserving readiness on priority edits", async () => {
  const cache = new QueryClient();
  const blockerId = "00000000-0000-4000-8000-000000000099";
  const otherProjectId = "00000000-0000-4000-8000-000000000002";
  const readiness = {
    ready: false,
    reasons: [
      {
        code: "dependency",
        message: "OTH-1 is unfinished",
        ticketId: blockerId,
        ticketKey: "OTH-1",
        ticketProjectId: otherProjectId,
      },
      {
        code: "claimed",
        message: "Claimed by worker-1",
        workerId: "worker-1",
        expiresAt: "2026-12-15T12:05:00.000Z",
      },
    ],
  };
  const enabledTicket = { ...ticket, automationReady: true };
  const row = ticketListRowSchema.parse({ ...enabledTicket, readiness });
  const listKey = api.ticketRows("list_tickets", {
    projectId: ticket.projectId,
    sort: "number",
  }).queryKey;
  const filteredKey = api.ticketRows("list_tickets", {
    projectId: ticket.projectId,
    eligibility: "ready",
    sort: "number",
  }).queryKey;
  let listReads = 0,
    filteredReads = 0;
  const stop = [
    new QueryObserver(cache, {
      queryKey: listKey,
      initialData: { items: [row], total: 1 },
      staleTime: Infinity,
      queryFn: async () => {
        listReads++;
        return { items: [row], total: 1 };
      },
    }).subscribe(() => {}),
    new QueryObserver(cache, {
      queryKey: filteredKey,
      initialData: { items: [], total: 0 },
      staleTime: Infinity,
      queryFn: async () => {
        filteredReads++;
        return { items: [], total: 0 };
      },
    }).subscribe(() => {}),
  ];
  try {
    // Non-readiness edit preserves cached readiness without refetching.
    await cachedAction(api, cache, "update_ticket").onSuccess(
      { ...enabledTicket, priority: "urgent", version: 2 },
      { ...edit, changes: { priority: "urgent" } },
    );
    expect(listReads).toBe(0);
    expect(cache.getQueryData(listKey)).toMatchObject({ items: [{ readiness }] });

    // Local hold edit patches unfiltered list readiness in place while reloading eligibility filters.
    await cachedAction(api, cache, "update_ticket").onSuccess(
      { ...enabledTicket, holdReason: "Wait", version: 3 },
      { ...edit, expectedVersion: 2, changes: { holdReason: "Wait" } },
    );
    expect(listReads).toBe(0);
    expect(filteredReads).toBe(1);
    expect(cache.getQueryData(listKey)).toMatchObject({
      items: [
        {
          readiness: {
            ready: false,
            reasons: expect.arrayContaining([{ code: "hold", message: "Wait" }]),
          },
        },
      ],
    });

    // Remote hold event refreshes lists containing the ticket without reloading empty state sections.
    await refreshCache(cache, [
      {
        type: "ticket.updated",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        data: { version: 4, changedFields: ["holdReason"] },
      },
    ]);
    expect(listReads).toBe(1);
    expect(filteredReads).toBe(2);

    await refreshCache(cache, [
      {
        type: "ticket.updated",
        projectId: otherProjectId,
        ticketId: blockerId,
        data: { version: 2, changedFields: ["status"] },
      },
    ]);
    expect(listReads).toBe(2);
    expect(filteredReads).toBe(3);

    // Reopening a previously completed cross-project blocker refreshes unfiltered rows and detail
    // even when cached readiness omitted the completed blocker; non-status edits stay ignored.
    const readyRow = ticketListRowSchema.parse({
      ...enabledTicket,
      readiness: { ready: true, reasons: [] },
    });
    const detailKey = api.query("get_ticket", {
      projectId: ticket.projectId,
      ticketId: ticket.id,
    }).queryKey;
    let detailReads = 0;
    const stopDetail = new QueryObserver(cache, {
      queryKey: detailKey,
      initialData: { ticket: enabledTicket, readiness: { ready: true, reasons: [] } },
      staleTime: Infinity,
      queryFn: async () => {
        detailReads++;
        return { ticket: enabledTicket, readiness: { ready: true, reasons: [] } };
      },
    }).subscribe(() => {});
    stop.push(stopDetail);
    cache.setQueryData(listKey, { items: [readyRow], total: 1 });
    await refreshCache(cache, [
      {
        type: "ticket.updated",
        projectId: otherProjectId,
        ticketId: "00000000-0000-4000-8000-000000000098",
        data: { version: 2, changedFields: ["priority"] },
      },
    ]);
    expect(listReads).toBe(2);
    expect(detailReads).toBe(0);
    await refreshCache(cache, [
      {
        type: "ticket.updated",
        projectId: otherProjectId,
        ticketId: "00000000-0000-4000-8000-000000000098",
        data: { version: 3, changedFields: ["status"] },
      },
    ]);
    expect(listReads).toBe(3);
    expect(filteredReads).toBe(4);
    expect(detailReads).toBe(1);

    await refreshCache(cache, [
      {
        type: "claim.recovered",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        data: {},
      },
    ]);
    expect(listReads).toBe(4);
    expect(filteredReads).toBe(5);

    expect(
      nextClaimExpiry([
        row,
        {
          readiness: {
            ready: false,
            reasons: [
              {
                code: "claimed",
                message: "Claimed by worker-2",
                workerId: "worker-2",
                expiresAt: "2026-12-15T12:02:00.000Z",
              },
            ],
          },
        },
      ]),
    ).toBe(Date.parse("2026-12-15T12:02:00.000Z"));
  } finally {
    stop.forEach((unsubscribe) => unsubscribe());
    cache.clear();
  }
});

function nextTick() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

it("patches unreadCommentCount in place on mark_discussion_read without reloading lists or comments and preserves it on ticket edits", async () => {
  const cache = new QueryClient();
  const listKey = api.ticketRows("list_tickets", { projectId: ticket.projectId }).queryKey;
  const detailKey = api.query("get_ticket", {
    projectId: ticket.projectId,
    ticketId: ticket.id,
  }).queryKey;
  const commentsKey = api.query("list_comments", {
    projectId: ticket.projectId,
    ticketId: ticket.id,
    offset: 0,
  }).queryKey;
  const inboxKey = api.notifications().queryKey;
  const row = { ...ticketListRowSchema.parse(ticket), unreadCommentCount: 4 };
  let listReads = 0,
    commentReads = 0,
    inboxReads = 0;
  const stops = [
    new QueryObserver(cache, {
      queryKey: listKey,
      initialData: { items: [row], total: 1 },
      staleTime: Infinity,
      queryFn: () => {
        listReads += 1;
        return { items: [row], total: 1 };
      },
    }).subscribe(() => {}),
    new QueryObserver(cache, {
      queryKey: detailKey,
      initialData: {
        ticket,
        readiness: { ready: true, reasons: [] },
        claim: null,
        subscribed: true,
        canReleaseClaim: false,
        unreadCommentCount: 4,
      },
      staleTime: Infinity,
      queryFn: () => ({
        ticket,
        readiness: { ready: true, reasons: [] },
        claim: null,
        subscribed: true,
        canReleaseClaim: false,
        unreadCommentCount: 4,
      }),
    }).subscribe(() => {}),
    new QueryObserver(cache, {
      queryKey: commentsKey,
      initialData: { items: [], total: 4, offset: 0, hasPrevious: false, hasNext: false },
      staleTime: Infinity,
      queryFn: () => {
        commentReads += 1;
        return { items: [], total: 4, offset: 0, hasPrevious: false, hasNext: false };
      },
    }).subscribe(() => {}),
    new QueryObserver(cache, {
      queryKey: inboxKey,
      initialData: [],
      staleTime: Infinity,
      queryFn: () => {
        inboxReads += 1;
        return [];
      },
    }).subscribe(() => {}),
  ];
  try {
    // Title edit preserves unreadCommentCount on list rows without reloading default priority sort.
    const edited = { ...ticket, title: "Renamed", version: ticket.version + 1 };
    await refreshCache(
      cache,
      mutationChanges(
        "update_ticket",
        { projectId: ticket.projectId, ticketId: ticket.id, changes: { title: "Renamed" } },
        edited,
      ),
    );
    expect(
      cache.getQueryData<{ items: (typeof row)[] }>(listKey)?.items[0]?.unreadCommentCount,
    ).toBe(4);
    expect(listReads).toBe(0);
    inboxReads = 0;

    // mark_discussion_read patches unreadCommentCount in place and refreshes notifications only.
    await refreshCache(
      cache,
      mutationChanges(
        "mark_discussion_read",
        { projectId: ticket.projectId, ticketId: ticket.id },
        { ok: true, unreadCommentCount: 1, lastReadAt: null, lastReadCommentId: null },
      ),
    );
    expect(
      cache.getQueryData<{ items: (typeof row)[] }>(listKey)?.items[0]?.unreadCommentCount,
    ).toBe(1);
    expect(cache.getQueryData<{ unreadCommentCount?: number }>(detailKey)?.unreadCommentCount).toBe(
      1,
    );
    expect(listReads).toBe(0);
    expect(commentReads).toBe(0);
    expect(inboxReads).toBe(1);

    // Local human add_comment and its SSE echo do not reload list rows.
    const ownComment = {
      id: "00000000-0000-4000-8000-000000000070",
      projectId: ticket.projectId,
      ticketId: ticket.id,
      actorId: "viewer-1",
      body: "Self reply",
      createdAt: event.createdAt,
      updatedAt: event.createdAt,
      version: 1,
    };
    await refreshCache(
      cache,
      mutationChanges(
        "add_comment",
        { projectId: ticket.projectId, ticketId: ticket.id, body: ownComment.body },
        ownComment,
      ),
    );
    expect(listReads).toBe(0);

    const controller = new AbortController();
    const live = liveRefresh(cache, controller.signal, "viewer-1");
    void live({
      ...event,
      id: "701",
      ticketId: ticket.id,
      actorId: "viewer-1",
      type: "comment.created",
      data: { commentId: "00000000-0000-4000-8000-000000000071" },
    });
    await nextTick();
    expect(listReads).toBe(0);

    // Another actor's comment, an agent comment (machine: true), or a deletion refreshes the list page containing the ticket.
    const otherPageKey = api.ticketRows("list_tickets", {
      projectId: ticket.projectId,
      offset: 100,
    }).queryKey;
    const myWorkKey = api.ticketRows("list_my_work", {}).queryKey;
    const epicTicketsKey = api.ticketRows("list_epic_tickets", {
      workspaceId: "ws-1",
      epicId: "epic-1",
    }).queryKey;
    let otherPageReads = 0,
      myWorkReads = 0,
      epicListReads = 0;
    const extraStops = [
      new QueryObserver(cache, {
        queryKey: otherPageKey,
        initialData: { items: [{ ...row, id: "other-ticket" }], total: 1 },
        staleTime: Infinity,
        queryFn: () => {
          otherPageReads += 1;
          return { items: [{ ...row, id: "other-ticket" }], total: 1 };
        },
      }).subscribe(() => {}),
      new QueryObserver(cache, {
        queryKey: myWorkKey,
        initialData: { items: [row], total: 1 },
        staleTime: Infinity,
        queryFn: () => {
          myWorkReads += 1;
          return { items: [row], total: 1 };
        },
      }).subscribe(() => {}),
      new QueryObserver(cache, {
        queryKey: epicTicketsKey,
        initialData: { items: [row], total: 1 },
        staleTime: Infinity,
        queryFn: () => {
          epicListReads += 1;
          return { items: [row], total: 1 };
        },
      }).subscribe(() => {}),
    ];
    try {
      void live({
        ...event,
        id: "702",
        ticketId: ticket.id,
        actorId: "other-user",
        type: "comment.created",
        data: { commentId: "00000000-0000-4000-8000-000000000072" },
      });
      await nextTick();
      expect(listReads).toBe(1);
      expect(myWorkReads).toBe(1);
      expect(epicListReads).toBe(1);
      expect(otherPageReads).toBe(0);

      void live({
        ...event,
        id: "703",
        ticketId: ticket.id,
        actorId: "viewer-1",
        type: "comment.created",
        data: { commentId: "00000000-0000-4000-8000-000000000073", machine: true },
      });
      await nextTick();
      expect(listReads).toBe(2);

      void live({
        ...event,
        id: "704",
        ticketId: ticket.id,
        actorId: "viewer-1",
        type: "comment.deleted",
        data: { commentId: "00000000-0000-4000-8000-000000000072" },
      });
      await nextTick();
      expect(listReads).toBe(3);
      expect(otherPageReads).toBe(0);
    } finally {
      controller.abort();
      extraStops.forEach((unsubscribe) => unsubscribe());
    }
  } finally {
    stops.forEach((unsubscribe) => unsubscribe());
    cache.clear();
  }
});
