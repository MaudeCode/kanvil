import { useEffect, useEffectEvent, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";

type QueryState<T> = Pick<UseQueryResult<T>, "isPending" | "isFetching" | "error" | "refetch">;
// QueriesObserver deep-copies plain combined results, separating them from canonical cache data.
class QuerySnapshot<T> {
  readonly pages: (T | undefined)[];
  readonly states: QueryState<T>[];
  constructor(pages: (T | undefined)[], states: QueryState<T>[]) {
    this.pages = pages;
    this.states = states;
  }
}
// Extends the list's page adapter with reference sharing, never another copy of its ticket graph.
export function createQuerySnapshot<T>() {
  let pages: (T | undefined)[] = [];
  let snapshot: QuerySnapshot<T> | undefined;
  return (queries: UseQueryResult<T>[]) => {
    const next = queries.map(({ data }) => data);
    if (next.length !== pages.length || next.some((page, index) => page !== pages[index]))
      pages = next;
    const states = queries.map(({ isPending, isFetching, error, refetch }) => ({
      isPending,
      isFetching,
      error,
      refetch,
    }));
    const previous = snapshot;
    if (
      previous &&
      previous.pages === pages &&
      previous.states.length === states.length &&
      states.every((state, index) => {
        const before = previous.states[index];
        return (
          before?.isPending === state.isPending &&
          before?.isFetching === state.isFetching &&
          before?.error === state.error &&
          before?.refetch === state.refetch
        );
      })
    )
      return previous;
    snapshot = new QuerySnapshot(pages, states);
    return snapshot;
  };
}

// All section queries, their retries and background refetches share the same slots. A newly
// discovered section gets its first page before trailing pages of an already visible section.
export function createPageQueue(limit: number) {
  let active = 0;
  const waiting = {
    first: new Set<() => void>(),
    more: new Set<() => void>(),
    collapsed: new Set<() => void>(),
  };
  return async function load<T>(
    query: (context: { signal: AbortSignal }) => Promise<T>,
    signal: AbortSignal,
    priority: keyof typeof waiting,
  ) {
    signal.throwIfAborted();
    if (active < limit) active++;
    else {
      const queue = waiting[priority];
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal.removeEventListener("abort", cancel);
          queue.delete(start);
          resolve();
        };
        const cancel = () => {
          queue.delete(start);
          reject(signal.reason);
        };
        queue.add(start);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      return await query({ signal });
    } finally {
      const next = Object.values(waiting)
        .find((queue) => queue.size)
        ?.values()
        .next().value;
      if (next) next();
      else active--;
    }
  };
}

// Publish the first rows and the final result immediately. During a long initial load,
// combine arrivals so a 100-page collection need not rebuild the table 100 times.
export function usePageBatch<T>(layout: object, pages: T, buffering: boolean) {
  const [batch, setBatch] = useState<{ layout: object; pages: T }>();
  const current = buffering && batch?.layout === layout ? batch : undefined;
  if (buffering && !current) setBatch({ layout, pages });
  if (!buffering && batch) setBatch(undefined);

  const publish = useEffectEvent(() => setBatch({ layout, pages }));
  const pending = current && current.pages !== pages ? current : undefined;
  useEffect(() => {
    if (!pending) return undefined;
    const timer = window.setTimeout(() => publish(), 100);
    return () => window.clearTimeout(timer);
  }, [pending]);
  return current?.pages ?? pages;
}
