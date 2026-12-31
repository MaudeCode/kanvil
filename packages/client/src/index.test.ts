import { expect, it, vi } from "vite-plus/test";
import { createClient, createSearchDelay, previousSearch } from "./index.ts";

it("only fetches the last live page of a typing burst and immediately submits keys and explicit searches", async () => {
  vi.useFakeTimers();
  try {
    const requests: string[] = [];
    const client = createClient({
      baseUrl: "http://localhost:5180",
      fetch: async (url) => {
        requests.push(new URL(url instanceof Request ? url.url : url).searchParams.get("q") ?? "");
        return Response.json({ items: [], total: 0 });
      },
    });
    const delay = createSearchDelay();
    let value = "";
    const edit = delay.onChange((text) => {
      value = text;
    });
    const search = (q: string, signal?: AbortSignal) => {
      edit(q);
      expect(value).toBe(q);
      return client.ticketRows("list_tickets", { projectId: "ABC", q }, delay).page(0, signal);
    };
    const obsolete = new AbortController();
    const aborted = expect(search("rot", obsolete.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    await vi.advanceTimersByTimeAsync(100);
    obsolete.abort();
    const current = search("rotate");
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toEqual([]);
    await vi.runAllTimersAsync();
    await Promise.all([aborted, current]);
    await search("abc-42");
    const submitted = search("restart");
    delay.flush();
    await submitted;
    await search("");
    expect(requests).toEqual(["rotate", "abc-42", "restart", ""]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a prior search page only across nonempty text edits within the same scope", () => {
  const input = { workspaceId: "one", type: "ticket", q: "old", offset: 25 };
  const previous = { queryKey: ["kanvil", "base", "search_workspace", input] };
  const rows = ["old result"];
  const next = { ...input, q: "new", offset: 0 };
  expect(previousSearch(next)(rows, previous)).toBe(rows);
  expect(previousSearch({ ...next, q: "" })(rows, previous)).toBeUndefined();
  expect(previousSearch({ ...next, workspaceId: "two" })(rows, previous)).toBeUndefined();
  expect(previousSearch({ ...next, type: "comment" })(rows, previous)).toBeUndefined();
});

it("keeps compact pages separate from full reads and carries the view across offsets", async () => {
  const requests: URL[] = [];
  const client = createClient({
    baseUrl: "http://localhost:5180",
    fetch: async (url) => {
      requests.push(new URL(url instanceof Request ? url.url : url));
      return Response.json({ items: [], total: 0 });
    },
  });
  const filters = { projectId: "ABC", q: "detail", limit: 20 };
  const full = client.query("list_tickets", filters);
  const list = client.ticketRows("list_tickets", filters);
  expect(list.queryKey).not.toEqual(full.queryKey);
  await full.queryFn();
  await list.queryFn();
  await list.page(20);
  const first = { items: [{}, {}], total: 5, continuations: ["second", "third"] };
  const second = { items: [{}, {}], total: 5 };
  const position = list.getNextPageParam(second, [first, second]);
  if (!position) throw new Error("Missing next page");
  await list.page(position);
  const windowHead = { items: [{}, {}], total: 132, continuations: ["next window"] };
  const pages = [
    ...Array.from({ length: 64 }, () => ({ items: [{}, {}], total: 132 })),
    windowHead,
  ];
  expect(list.getNextPageParam(windowHead, pages)).toEqual({
    offset: 130,
    continuation: "next window",
  });
  expect(requests[3]?.searchParams.get("continuation")).toBe("third");
  expect(
    list.getNextPageParam({ items: [{}], total: 5 }, [first, second, { items: [{}], total: 5 }]),
  ).toBeUndefined();
  expect(
    requests.map(({ searchParams }) => [
      searchParams.get("view"),
      searchParams.get("offset"),
      searchParams.get("q"),
    ]),
  ).toEqual([
    ["full", "0", "detail"],
    ["list", "0", "detail"],
    ["list", "20", "detail"],
    ["list", "4", "detail"],
  ]);
});

it("passes query cancellation to fetch and does not retry an aborted read", async () => {
  const controller = new AbortController();
  let start: ((signal: AbortSignal | null | undefined) => void) | undefined;
  const started = new Promise<AbortSignal | null | undefined>((resolve) => {
    start = resolve;
  });
  const failure = new Error("Query cancelled");
  let attempts = 0;
  const client = createClient({
    baseUrl: "http://localhost:5180",
    fetch: async (_input, init) => {
      attempts++;
      start?.(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    },
  });
  const query: (context: { signal: AbortSignal }) => Promise<unknown> = client.query(
    "list_projects",
    {},
  ).queryFn;
  const pending = query({ signal: controller.signal });
  expect(await started).toBe(controller.signal);
  const rejected = expect(pending).rejects.toBe(failure);
  controller.abort(failure);
  await rejected;
  expect(attempts).toBe(1);
});

it("creates valid, retry-stable write IDs when an HTTP browser has no randomUUID", async () => {
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  vi.stubGlobal("crypto", { getRandomValues });
  try {
    const ids: string[] = [];
    const client = createClient({
      baseUrl: "http://192.168.1.10:5173",
      fetch: async (_input, init) => {
        if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
        const body = JSON.parse(init.body);
        ids.push(body.requestId);
        if (ids.length === 1) throw new TypeError("Lost response");
        return Response.json({ ok: true });
      },
    });
    const input = { projectId: "p", ticketId: "t", enabled: true };
    await client.call("set_subscription", input);
    await client.call("set_subscription", input);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  } finally {
    vi.unstubAllGlobals();
  }
});
it("sends no requestId to writes that do not accept one", async () => {
  const bodies: unknown[] = [];
  const client = createClient({
    baseUrl: "http://localhost:5180",
    fetch: async (_input, init) => {
      if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
      bodies.push(JSON.parse(init.body));
      return Response.json({
        id: "6f9619ff-8b86-4011-b42d-00c04fc964ff",
        projectId: "7f9619ff-8b86-4011-b42d-00c04fc964ff",
        name: "Feed",
        labels: [],
        timeZone: "UTC",
        createdBy: "user",
        createdAt: "2026-01-01T00:00:00.000Z",
        active: true,
        token: "kvcal_secret",
        path: "/api/calendar/kvcal_secret.ics",
      });
    },
  });
  await client.call("create_calendar_feed", { projectId: "p", name: "Feed", timeZone: "UTC" });
  expect(bodies).toEqual([{ name: "Feed", labels: [], timeZone: "UTC" }]);
});
it("does not repeat a write without a requestId when its response is lost", async () => {
  let attempts = 0;
  const client = createClient({
    baseUrl: "http://localhost:5180",
    fetch: async () => {
      attempts += 1;
      throw new TypeError("Lost response");
    },
  });
  await expect(
    client.call("create_calendar_feed", { projectId: "p", name: "Feed", timeZone: "UTC" }),
  ).rejects.toThrow("Lost response");
  expect(attempts).toBe(1);
});
it("reads public projections under /api/public and drops fields outside them", async () => {
  const urls: string[] = [];
  const client = createClient({
    baseUrl: "http://localhost:5180",
    fetch: async (input) => {
      urls.push(input instanceof Request ? input.url : input.toString());
      return Response.json({
        items: [
          {
            id: "6f9619ff-8b86-4011-b42d-00c04fc964ff",
            projectId: "7f9619ff-8b86-4011-b42d-00c04fc964ff",
            key: "PUB-1",
            number: 1,
            title: "Shared",
            description: "",
            acceptanceCriteria: "",
            status: "todo",
            stateId: null,
            priority: "none",
            kind: "feature",
            difficulty: null,
            labels: [],
            scopes: [],
            parentId: null,
            startAt: null,
            dueAt: null,
            archived: false,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            assigneeId: "someone",
          },
        ],
        total: 1,
      });
    },
  });
  const page = await client.callPublic("list_public_tickets", {
    projectId: "7f9619ff-8b86-4011-b42d-00c04fc964ff",
    limit: 100,
  });
  expect(urls).toEqual([
    "http://localhost:5180/api/public/projects/7f9619ff-8b86-4011-b42d-00c04fc964ff/tickets?limit=100&offset=0",
  ]);
  expect(page.items[0]).not.toHaveProperty("assigneeId");
});

it("keeps live updates going when a copy that is being replaced refuses the stream", async () => {
  const client = createClient({
    baseUrl: "http://localhost:5180",
    fetch: async () =>
      Response.json({ error: { code: "outdated_copy", message: "Updating" } }, { status: 421 }),
  });
  const stop = new AbortController(),
    states: string[] = [];
  await client.subscribe({
    signal: stop.signal,
    onEvent: () => {},
    onState: (state) => {
      states.push(state);
      if (state === "offline") stop.abort();
    },
  });
  expect(states).toEqual(["connecting", "offline", "closed"]);
});
