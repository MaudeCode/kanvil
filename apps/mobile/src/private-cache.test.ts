import { expect, it, vi } from "vite-plus/test";
import { createPrivatePersister } from "./private-cache.ts";
import { ApiError } from "@kanvil/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

it("restores cached pages after a network failure without retaining rejected access", async () => {
  for (const error of [
    new TypeError("Network request failed"),
    new Error("fetch failed: The Internet connection appears to be offline."),
    new ApiError(503, "unavailable", "Unavailable"),
    new ApiError(401, "unauthorized", "Sign in"),
    new ApiError(403, "forbidden", "Access removed"),
    new ApiError(404, "not_found", "Removed"),
  ]) {
    const { open } = fixture();
    const { client, store } = await open();
    const queryKey = ["kanvil", "instance", "list_projects"];
    client.setQueryData(queryKey, [{ id: "project-a" }]);
    client.setQueryData(["other-account-data"], ["private"]);
    await expect(
      client.fetchQuery({ queryKey, queryFn: () => Promise.reject(error) }),
    ).rejects.toBe(error);
    await store.flush();
    store.pause();
    const { client: restored } = await open();
    expect(restored.getQueryData(queryKey)).toEqual(
      !(error instanceof ApiError) || error.status >= 500 ? [{ id: "project-a" }] : undefined,
    );
    expect(restored.getQueryData(["other-account-data"])).toBeUndefined();
  }
});

function deferred() {
  let resolve: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve() };
}
const ticket = ["kanvil", "instance", "get_ticket", { projectId: "one", ticketId: "A" }];
const list = ["kanvil", "instance", "list_tickets", { projectId: "one" }];

function fixture() {
  const values = new Map<string, string>();
  const storage = {
    getAllKeys: async () => [...values.keys()],
    multiGet: async (keys: readonly string[]) =>
      keys.map((key): [string, string | null] => [key, values.get(key) ?? null]),
    multiSet: vi.fn(async (rows: readonly (readonly [string, string])[]) => {
      for (const [key, value] of rows) values.set(key, value);
    }),
    multiRemove: async (keys: readonly string[]) => {
      for (const key of keys) values.delete(key);
    },
  };
  const open = async (key = "owner:cache", role = "user", limit?: number) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const store = createPrivatePersister(storage, key, role, limit);
    await store.start(client);
    return { client, store };
  };
  return { values, storage, open };
}
it("serializes only the latest dirty ticket after a burst and removes deleted entries", async () => {
  vi.useFakeTimers();
  try {
    const { storage, open } = fixture();
    const { client, store } = await open();
    const serialize = vi.fn(() => ["large page"]);
    client.setQueryData(list, { toJSON: serialize });
    await store.flush();
    expect(serialize).toHaveBeenCalledTimes(1);
    const revision = vi.fn((n: number) => ({ n }));
    for (let n = 1; n <= 50; n++) client.setQueryData(ticket, { toJSON: () => revision(n) });
    expect(revision).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(revision.mock.calls).toEqual([[50]]);
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(storage.multiSet).toHaveBeenCalledTimes(2);
    client.removeQueries({ queryKey: ticket });
    await store.flush();
    store.pause();
    const restored = await open();
    expect(restored.client.getQueryData(list)).toEqual(["large page"]);
    expect(restored.client.getQueryData(ticket)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
it("keeps the last good data after an interrupted batch, discards corrupt entries and isolates roles", async () => {
  const { values, storage, open } = fixture();
  values.set("owner:cache", "legacy");
  values.set("owner:draft", "unsent");
  const { client, store } = await open();
  expect(values.has("owner:cache")).toBe(false);
  client.setQueryData(ticket, "first");
  client.setQueryData(list, "page");
  await store.flush();
  storage.multiSet.mockImplementationOnce(async (rows) => {
    const [key, value] = rows[0]!;
    values.set(key, value);
    throw new Error("interrupted");
  });
  client.setQueryData(ticket, "second");
  client.setQueryData(list, "updated");
  await store.flush();
  expect(client.getQueryData(list)).toBe("updated");
  store.pause();
  const restored = await open();
  expect(restored.client.getQueryData(ticket)).toBe("second");
  expect(restored.client.getQueryData(list)).toBe("page");
  restored.store.pause();
  for (const [key, value] of values) if (value.includes('"page"')) values.set(key, "{");
  const partial = await open();
  expect(partial.client.getQueryData(ticket)).toBe("second");
  expect(partial.client.getQueryData(list)).toBeUndefined();
  partial.store.pause();
  expect((await open("owner:cache", "admin")).client.getQueryData(ticket)).toBeUndefined();
  expect(values.get("owner:draft")).toBe("unsent");
});
it("prioritizes recent detail over unrelated pages and evicts rejected reads after an offline restore", async () => {
  const { open } = fixture();
  const { client, store } = await open("owner:cache", "user", 1000);
  client.setQueryData(ticket, "A".repeat(450));
  client.setQueryData(["kanvil", "instance", "list_activity"], "B".repeat(450));
  await store.flush();
  store.pause();
  const offline = await open();
  expect(offline.client.getQueryData(ticket)).toBe("A".repeat(450));
  expect(offline.client.getQueryData(["kanvil", "instance", "list_activity"])).toBeUndefined();
  const denied = new ApiError(403, "forbidden", "Access removed");
  await expect(
    offline.client.fetchQuery({ queryKey: ticket, queryFn: () => Promise.reject(denied) }),
  ).rejects.toBe(denied);
  offline.store.pause();
  expect((await open()).client.getQueryData(ticket)).toBeUndefined();
});
it("fills empty queries created before restore and retains a reopened ticket under pressure", async () => {
  vi.useFakeTimers();
  try {
    const { open, storage } = fixture();
    const first = await open();
    const other = ["kanvil", "instance", "get_ticket", { projectId: "two", ticketId: "B" }];
    first.client.setQueryData(ticket, "A".repeat(450));
    await first.store.flush();
    await vi.advanceTimersByTimeAsync(5);
    first.client.setQueryData(other, "B".repeat(450));
    await first.store.flush();
    first.store.pause();
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const observer = new QueryObserver(client, { queryKey: ticket, enabled: false });
    const store = createPrivatePersister(storage, "owner:cache", "user", 1600);
    await store.start(client);
    expect(client.getQueryData(ticket)).toBe("A".repeat(450));
    await vi.advanceTimersByTimeAsync(5);
    const leave = observer.subscribe(() => {});
    leave();
    storage.multiSet.mockClear();
    await store.flush();
    // A visit writes only compact metadata, even for a large cached ticket.
    expect(
      storage.multiSet.mock.calls
        .flatMap(([rows]) => rows)
        .some(([, value]) => value.includes("A".repeat(450))),
    ).toBe(false);
    store.pause();
    // The next launch must evict by recent offline use, not by the last server response.
    const next = await open("owner:cache", "user", 1600);
    expect(next.client.getQueryState(ticket)?.dataUpdatedAt).toBe(
      first.client.getQueryState(ticket)?.dataUpdatedAt,
    );
    await vi.advanceTimersByTimeAsync(5);
    next.client.setQueryData(list, "C".repeat(450));
    await next.store.flush();
    next.store.pause();
    const restored = await open();
    expect(restored.client.getQueryData(ticket)).toBe("A".repeat(450));
    expect(restored.client.getQueryData(other)).toBeUndefined();
    expect(restored.client.getQueryData(list)).toBe("C".repeat(450));
  } finally {
    vi.useRealTimers();
  }
});
it("drains a slow write on sign-out and fences queued changes from a different account and drafts", async () => {
  const { values, storage, open } = fixture();
  const { client, store } = await open();
  const other = await open("other:cache");
  other.client.setQueryData(ticket, "another account");
  await other.store.flush();
  values.set("owner:comment-draft", "unsent");
  const blocked = deferred();
  const started = deferred();
  storage.multiSet.mockImplementationOnce(async (rows) => {
    started.resolve();
    await blocked.promise;
    for (const [k, v] of rows) values.set(k, v);
  });
  client.setQueryData(ticket, "private");
  const saving = store.flush();
  await started.promise;
  client.setQueryData(ticket, "queued");
  const clearing = store.clear();
  blocked.resolve();
  await Promise.all([saving, clearing]);
  client.setQueryData(ticket, "too late");
  await store.flush();
  expect([...values.keys()].filter((k) => k.startsWith("owner:"))).toEqual(["owner:comment-draft"]);
  expect((await open("other:cache")).client.getQueryData(ticket)).toBe("another account");
});
