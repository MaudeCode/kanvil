import { expect, it } from "vite-plus/test";
import { QueryClient, QueryObserver, replaceEqualDeep } from "@tanstack/react-query";
import { createPageQueue, createQuerySnapshot } from "./query-snapshot.ts";

it("limits page reads, cancels obsolete work and starts visible sections before trailing pages", async () => {
  const load = createPageQueue(1);
  const { signal } = new AbortController();
  const obsolete = new AbortController();
  const started: string[] = [];
  let release: (() => void) | undefined;
  const first = load(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    signal,
    "first",
  );
  const read = (name: string) => async () => {
    started.push(name);
  };
  const hidden = load(read("hidden"), signal, "collapsed");
  const tail = load(read("next"), signal, "more");
  const stale = load(read("obsolete"), obsolete.signal, "first");
  const visible = load(
    async () => {
      started.push("visible");
      throw new Error("Page unavailable");
    },
    signal,
    "first",
  );
  expect(started).toEqual([]);
  obsolete.abort();
  await expect(stale).rejects.toBe(obsolete.signal.reason);
  release?.();
  await expect(visible).rejects.toThrow("Page unavailable");
  await Promise.all([first, tail, hidden]);
  expect(started).toEqual(["visible", "next", "hidden"]);
});

it("retains canonical query data after the useQueries structural-sharing boundary", () => {
  const client = new QueryClient();
  const observer = new QueryObserver<{ items: { id: string }[] }>(client, {
    queryKey: ["page"],
    initialData: { items: [{ id: "before" }] },
  });
  const combine = createQuerySnapshot<{ items: { id: string }[] }>();
  const before = combine([observer.getCurrentResult()]);
  client.setQueryData(["page"], { items: [{ id: "after" }] });
  observer.updateResult();
  const canonical = observer.getCurrentResult().data;
  const after = replaceEqualDeep(before, combine([observer.getCurrentResult()]));
  expect(after.pages[0]).toBe(canonical);
  const progress = combine([observer.getCurrentResult()]);
  expect(progress.pages).toBe(after.pages);
  expect(combine([observer.getCurrentResult()])).toBe(progress);
  client.clear();
});
