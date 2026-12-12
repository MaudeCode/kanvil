import { ApiError } from "@kanvil/contracts";
import { hashKey, type Query, type QueryClient } from "@tanstack/react-query";
import type { AsyncStorageStatic } from "@react-native-async-storage/async-storage";
import { z } from "zod";

function shouldPersistQuery(query: Query) {
  if (query.queryKey[0] !== "kanvil" || query.state.data === undefined) return false;
  const { status, error } = query.state;
  // A failed background read retains its last successful data in memory. Keep that
  // snapshot across offline relaunches too, but never retain rejected access.
  return (
    status === "success" ||
    (status === "error" && (!(error instanceof ApiError) || error.status >= 500))
  );
}

// AsyncStorage's key directory is the index. A partial batch leaves independently readable
// entries, with no separate manifest to commit or rebuild before opening a ticket offline.
const entry = z.object({
  role: z.string(),
  queryKey: z.array(z.unknown()),
  updatedAt: z.number(),
  data: z.unknown().refine((value) => value !== undefined),
});
const maxAge = 7 * 86400000;
const encoder = new TextEncoder();
const navigation = new Set(["list_workspaces", "list_projects"]);
const work = new Set(["get_project", "get_ticket", "list_tickets", "list_comments"]);
function metadata(key: string, value: string, queryKey: readonly unknown[], used: number) {
  const name = String(queryKey[2]);
  return {
    bytes: encoder.encode(key).length + encoder.encode(value).length,
    used,
    priority: navigation.has(name) ? 2 : work.has(name) ? 1 : 0,
  };
}

// A remount of this account must wait for a write already handed to native storage.
const pending = new Map<string, Promise<void>>();
export function createPrivatePersister(
  storage: Pick<AsyncStorageStatic, "getAllKeys" | "multiGet" | "multiSet" | "multiRemove">,
  key: string,
  role: string,
  limit = 2 * 1024 * 1024,
) {
  const prefix = key + ":v3:";
  const entries = new Map<string, ReturnType<typeof metadata>>();
  const dirty = new Set<string>();
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let current: QueryClient | undefined;
  let queued: Promise<void> | undefined;
  function serialize(job: () => Promise<void>) {
    const result = (pending.get(key) ?? Promise.resolve()).then(job).catch(() => {});
    pending.set(key, result);
    return result.finally(() => {
      if (pending.get(key) === result) pending.delete(key);
    });
  }
  function trim() {
    let size = 0;
    const removed: string[] = [];
    for (const info of entries.values()) size += info.bytes;
    if (size <= limit) return removed;
    size = 0;
    for (const [id, info] of [...entries]
      .toReversed()
      .toSorted(([, a], [, b]) => b.priority - a.priority || b.used - a.used)) {
      if (size + info.bytes <= limit) size += info.bytes;
      else {
        entries.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }
  function pause() {
    generation++;
    current = undefined;
    queued = undefined;
    unsubscribe?.();
    clearTimeout(timer);
    timer = undefined;
    dirty.clear();
  }
  const keys = async () =>
    (await storage.getAllKeys()).filter((id) => id === key || id.startsWith(prefix));
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (queued) return queued;
    const version = generation;
    queued = serialize(async () => {
      if (!current || version !== generation) return;
      queued = undefined;
      if (!dirty.size) return;
      const cache = current.getQueryCache();
      const writes = new Map<string, string>();
      const removals = new Set<string>();
      const changed = [...dirty];
      dirty.clear();
      for (const hash of changed) {
        const id = prefix + hash;
        const query = cache.get(hash);
        if (query && shouldPersistQuery(query)) {
          try {
            const value = JSON.stringify({
              role,
              queryKey: query.queryKey,
              data: query.state.data,
              updatedAt: query.state.dataUpdatedAt,
            });
            const info = metadata(id, value, query.queryKey, query.state.dataUpdatedAt);
            if (info.bytes <= 1024 * 1024) {
              entries.set(id, info);
              writes.set(id, value);
              continue;
            }
          } catch {
            continue;
          }
        }
        entries.delete(id);
        removals.add(id);
      }
      for (const id of trim()) {
        writes.delete(id);
        removals.add(id);
      }
      try {
        if (removals.size) await storage.multiRemove([...removals]);
        if (version === generation && writes.size) await storage.multiSet([...writes]);
      } catch {
        // Retry on the next change or background flush, without spinning on a full store.
        if (version === generation) {
          for (const hash of changed) dirty.add(hash);
          for (const id of removals) dirty.add(id.slice(prefix.length));
        }
      }
    });
    return queued;
  }
  async function start(client: QueryClient) {
    pause();
    const version = generation;
    current = client;
    entries.clear();
    await serialize(async () => {
      const ids = await keys();
      if (version !== generation) return;
      const invalid = ids.includes(key) ? [key] : [];
      const records = ids.filter((id) => id !== key);
      const restored = new Map<string, z.infer<typeof entry>>();
      if (records.length)
        for (const [id, value] of await storage.multiGet(records)) {
          if (version !== generation) return;
          try {
            const record = entry.parse(JSON.parse(value ?? ""));
            if (
              record.role === role &&
              record.queryKey[0] === "kanvil" &&
              id === prefix + hashKey(record.queryKey) &&
              Date.now() - record.updatedAt <= maxAge &&
              value
            ) {
              entries.set(id, metadata(id, value, record.queryKey, record.updatedAt));
              restored.set(id, record);
              continue;
            }
          } catch {
            /* Discard only the unreadable entry. */
          }
          invalid.push(id);
        }
      invalid.push(...trim());
      for (const id of entries.keys()) {
        const record = restored.get(id);
        // A mounted observer may have built an empty query while reads were suspended.
        if (
          record &&
          (client.getQueryState(record.queryKey)?.dataUpdatedAt ?? 0) < record.updatedAt
        )
          client.setQueryData(record.queryKey, record.data, { updatedAt: record.updatedAt });
      }
      if (invalid.length) await storage.multiRemove(invalid);
    });
    if (version !== generation) return;
    unsubscribe = client.getQueryCache().subscribe((event) => {
      const query = event.query;
      if (query.queryKey[0] !== "kanvil") return;
      if (event.type === "observerAdded") {
        const info = entries.get(prefix + query.queryHash);
        if (info) info.used = Date.now();
        return;
      }
      if (
        event.type !== "removed" &&
        !(
          event.type === "updated" &&
          (event.action.type === "success" ||
            event.action.type === "error" ||
            event.action.type === "setState")
        )
      )
        return;
      if (event.type === "updated" && event.action.type === "error") {
        if (!(query.state.error instanceof ApiError) || query.state.error.status >= 500) return;
        // Do not leave rejected data behind if the account unmounts before the next batch.
        const id = prefix + query.queryHash;
        entries.delete(id);
        dirty.delete(query.queryHash);
        void serialize(() => storage.multiRemove([id]));
        return;
      }
      dirty.add(query.queryHash);
      if (!timer) timer = setTimeout(() => void flush(), 500);
    });
  }
  return {
    start,
    pause,
    flush,
    clear: async () => {
      pause();
      await serialize(async () => {
        const ids = await keys();
        if (ids.length) await storage.multiRemove(ids);
      });
    },
  };
}
