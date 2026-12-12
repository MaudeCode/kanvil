import { issuedKey } from "@kanvil/contracts";

// One timer per input, shared by all pages and sections of its query. Changing query keys
// immediately lets Query cancel the old fetch even before this burst of typing settles.
export function createSearchDelay() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let resume: (() => void) | undefined;
  function flush() {
    clearTimeout(timer);
    resume?.();
    pending = resume = undefined;
  }
  function edit(value: string) {
    const q = value.trim();
    if (!q || issuedKey.test(q.toUpperCase())) return flush();
    clearTimeout(timer);
    pending ??= new Promise<void>((resolve) => {
      resume = resolve;
    });
    timer = setTimeout(flush, 150);
  }
  return {
    flush,
    onChange: (update: (value: string) => void) => (value: string) => {
      edit(value);
      update(value);
    },
    async run<T>(signal: AbortSignal | undefined, fetch: () => Promise<T>) {
      if (pending) await pending;
      if (signal?.aborted) throw signal.reason ?? new Error("Search cancelled");
      return fetch();
    },
  };
}

const scope = (value: unknown) =>
  JSON.stringify(value, (key, field: unknown) =>
    key === "q" || key === "offset" ? undefined : field,
  );
// A previous page can bridge a text edit, never a workspace, project or filter switch.
export function previousSearch(input: { q?: string | undefined; [key: string]: unknown }) {
  return <T>(rows: T | undefined, previous: { queryKey: readonly unknown[] } | undefined) =>
    input.q?.trim() && scope(input) === scope(previous?.queryKey[3]) ? rows : undefined;
}
