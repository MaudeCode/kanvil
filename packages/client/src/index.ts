import type { createSearchDelay } from "./search.ts";
export { createSearchDelay, previousSearch } from "./search.ts";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import {
  ApiError,
  continuationWindow,
  errorSchema,
  eventSchema,
  streamErrorSchema,
  checkpointSchema,
  snapshotSchema,
  notificationDismissInput,
  notificationMutationResultSchema,
  notificationPageSchema,
  notificationPreferencesSchema,
  notificationPreferencesInput,
  notificationQuerySchema,
  notificationReadInput,
  notificationsSchema,
  type NotificationDismissInput,
  type NotificationPage,
  type NotificationPreferencesInput,
  type NotificationQueryInput,
  type NotificationReadInput,
  type ChangeEvent,
  ticketSchema,
  type TicketListRow,
  operations,
  parseOutput,
  publicOperations,
  parsePublicOutput,
  type Input,
  type Operation,
  type OutputOf,
  type Output,
  type ParsedInput,
  type PublicInput,
  type PublicOperation,
  type PublicOutput,
} from "@kanvil/contracts";
export { ApiError } from "@kanvil/contracts";

export const staleCollection = (error: unknown) =>
  error instanceof ApiError && error.code === "stale_continuation";
type CollectionPosition = Pick<ParsedInput<"list_tickets">, "offset" | "continuation">;
export type CollectionPage = Pick<Output<"list_tickets">, "total" | "continuations"> & {
  items: readonly unknown[];
};
// Each window starts on the previous window's last page. Wait for that page outside
// the network queue so it always has a slot to load the next set of boundaries.
export const boundaryOffset = (offset: number, limit: number) =>
  Math.floor(Math.max(0, offset - 1) / (limit * continuationWindow)) * limit * continuationWindow;
const initialPageParam: CollectionPosition = { offset: 0, continuation: "start" };
function collectionPosition(offset: number, first: CollectionPage): CollectionPosition {
  if (!offset) return initialPageParam;
  const limit = first.items.length;
  const index = (offset - boundaryOffset(offset, limit)) / limit - 1;
  return { offset, continuation: first.continuations?.[index] };
}
function getNextPageParam(
  last: CollectionPage,
  pages: CollectionPage[],
): CollectionPosition | undefined {
  const offset = pages.reduce((sum, page) => sum + page.items.length, 0);
  if (!last.items.length || offset >= last.total) return undefined;
  const limit = pages[0]?.items.length;
  if (!limit) return undefined;
  const first = pages[boundaryOffset(offset, limit) / limit];
  return first ? collectionPosition(offset, first) : undefined;
}

function randomRequestId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // getRandomValues remains available on HTTP LAN origins, unlike randomUUID.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function decode(response: Response): Promise<unknown> {
  // A 421 comes from a copy that an update is replacing. That is temporary, while callers take
  // every other status below 500 as final.
  const status = response.status === 421 ? 503 : response.status;
  const data: unknown = await response.json().catch(() => {
    throw new ApiError(status, "invalid_response", "Kanvil returned an invalid response");
  });
  if (!response.ok) {
    const error = errorSchema.safeParse(data);
    throw new ApiError(
      status,
      error.success ? error.data.error.code : "request_failed",
      error.success ? error.data.error.message : `Request failed (${response.status})`,
      error.success ? error.data.error.details : undefined,
    );
  }
  return data;
}

// The inferred input of a call, with the excess-key check a plain `Input<K>` parameter gives.
type Exact<T, I> = I & Record<Exclude<keyof I, keyof T>, never>;
export function createClient(options: {
  baseUrl: string;
  headers?: () =>
    | ConstructorParameters<typeof Headers>[0]
    | Promise<ConstructorParameters<typeof Headers>[0]>;
  fetch?: typeof fetch;
  requestId?: () => string;
  credentials?: RequestInit["credentials"];
}) {
  const request = options.fetch ?? fetch;
  const endpoint = (path: string) => {
    if (!path.startsWith("/") || path.startsWith("//"))
      throw new ApiError(400, "invalid_path", "Use a relative Kanvil endpoint");
    const url = new URL(`${options.baseUrl.replace(/\/$/, "")}${path}`);
    if (url.origin !== new URL(options.baseUrl).origin)
      throw new ApiError(400, "invalid_path", "Credentials cannot be sent to another origin");
    return url;
  };
  const retry = async (url: URL, init: RequestInit) => {
    try {
      return await request(url, init);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      return request(url, init);
    }
  };
  // Sends one registry operation: path parameters fill the path, the rest is the query or body.
  const send = async (
    spec: {
      input: { parse(value: unknown): object; shape: object };
      method: "GET" | "POST" | "PATCH" | "DELETE";
      path: string;
    },
    input: unknown,
    base: string,
    signal?: AbortSignal,
  ) => {
    const values: Record<string, unknown> = { ...spec.input.parse(input) };
    const path = spec.path.replace(/\{(\w+)\}/g, (_, key: string) => {
      const value = values[key];
      delete values[key];
      if (typeof value !== "string")
        throw new ApiError(400, "invalid_path", `Missing path parameter ${key}`);
      return encodeURIComponent(value);
    });
    const url = new URL(`${options.baseUrl.replace(/\/$/, "")}${base}${path}`);
    const headers = new Headers(await options.headers?.());
    const init: RequestInit = {
      method: spec.method,
      credentials: options.credentials ?? "include",
      headers,
      ...(signal ? { signal } : {}),
    };
    if (spec.method === "GET") {
      for (const [key, value] of Object.entries(values))
        for (const item of Array.isArray(value) ? value : [value])
          if (typeof item === "string" || typeof item === "number" || typeof item === "boolean")
            url.searchParams.append(key, String(item));
    } else {
      headers.set("Content-Type", "application/json");
      // Writes that return a one-time secret take no requestId, so no receipt stores it.
      if ("requestId" in spec.input.shape)
        values.requestId ??= (options.requestId ?? randomRequestId)();
      init.body = JSON.stringify(values);
    }
    // A lost response is retried only when the server can recognize the repeat; otherwise a
    // retry could create a second record, such as another calendar feed.
    const replayable = spec.method === "GET" || "requestId" in values;
    return decode(await (replayable ? retry(url, init) : request(url, init)));
  };
  async function call<K extends Operation, const I extends Input<K>>(
    name: K,
    input: I,
    signal?: AbortSignal,
  ): Promise<OutputOf<K, I>> {
    return parseOutput<K, I>(name, await send(operations[name], input, "/api/v1", signal));
  }
  function query<K extends Operation, const I extends Input<K>>(
    name: K,
    input: I,
    delay?: ReturnType<typeof createSearchDelay>,
  ) {
    return {
      queryKey: ["kanvil", options.baseUrl, name, input] as const,
      queryFn: ({ signal }: { signal?: AbortSignal } = {}) =>
        delay ? delay.run(signal, () => call(name, input, signal)) : call(name, input, signal),
    };
  }
  // Keep the opt-in view in the cache key and on every page, including native infinite queries.
  function ticketRows<K extends "list_tickets" | "list_my_work" | "list_epic_tickets">(
    name: K,
    input: Input<K>,
    delay?: ReturnType<typeof createSearchDelay>,
  ) {
    const listInput = { ...input, view: "list" as const };
    return {
      ...query(name, listInput, delay),
      initialPageParam,
      collectionPosition,
      getNextPageParam,
      page: (position: number | CollectionPosition, signal?: AbortSignal) =>
        query(
          name,
          { ...listInput, ...(typeof position === "number" ? { offset: position } : position) },
          delay,
        ).queryFn(signal ? { signal } : {}),
    };
  }
  const api = {
    async request<T>(
      path: string,
      schema: { parse(value: unknown): T },
      init: RequestInit = {},
    ): Promise<T> {
      const headers = new Headers(await options.headers?.());
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      return schema.parse(
        await decode(
          await request(endpoint(path), {
            ...init,
            headers,
            credentials: options.credentials ?? "include",
          }),
        ),
      );
    },
    async call<K extends Operation, const I extends Input<K>>(
      name: K,
      input: Exact<Input<K>, I>,
      signal?: AbortSignal,
    ): Promise<OutputOf<K, I>> {
      return call<K, I>(name, input, signal);
    },
    // Reads a shared project's public projection; the server ignores any session or credential.
    async callPublic<K extends PublicOperation>(
      name: K,
      input: PublicInput<K>,
      signal?: AbortSignal,
    ): Promise<PublicOutput<K>> {
      return parsePublicOutput(
        name,
        await send(publicOperations[name], input, "/api/public", signal),
      );
    },
    async subscribe(subscription: {
      projectId?: string;
      cursor?: string;
      signal: AbortSignal;
      onEvent: (event: ChangeEvent) => void | Promise<void>;
      onCursor?: (cursor: string) => void | Promise<void>;
      onState?: (state: "connecting" | "connected" | "offline" | "closed") => void;
      onReset?: () => Promise<string>;
    }): Promise<void> {
      let cursor = subscription.cursor,
        backoff = 1000;
      try {
        while (!subscription.signal.aborted) {
          subscription.onState?.("connecting");
          const url = endpoint("/api/v1/events");
          if (cursor) url.searchParams.set("cursor", cursor);
          if (subscription.projectId) url.searchParams.set("projectId", subscription.projectId);
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          const cancel = () => {
            void reader?.cancel().catch(() => {});
          };
          subscription.signal.addEventListener("abort", cancel, { once: true });
          try {
            const response = await request(url, {
              headers: new Headers(await options.headers?.()),
              credentials: options.credentials ?? "include",
              signal: subscription.signal,
            });
            if (response.status === 410 && subscription.onReset) {
              cursor = await subscription.onReset();
              continue;
            }
            if (!response.ok) await decode(response);
            if (!response.body)
              throw new ApiError(502, "invalid_stream", "The event stream has no body");
            reader = response.body.getReader();
            const messages: EventSourceMessage[] = [];
            const parser = createParser({
              maxBufferSize: 1_000_000,
              onEvent: (event) => messages.push(event),
              onError: (error) => {
                throw new ApiError(502, "invalid_stream", error.message);
              },
            });
            const decoder = new TextDecoder();
            while (!subscription.signal.aborted) {
              const chunk = await reader.read();
              if (chunk.done) break;
              parser.feed(decoder.decode(chunk.value, { stream: true }));
              for (const message of messages.splice(0)) {
                if (message.event === "error") {
                  const error = streamErrorSchema.parse(JSON.parse(message.data));
                  throw new ApiError(error.status, error.code, error.message);
                }
                if (message.event === "change")
                  await subscription.onEvent(eventSchema.parse(JSON.parse(message.data)));
                if (message.event === "checkpoint" || message.event === "change") {
                  subscription.onState?.("connected");
                  backoff = 1000;
                  if (message.id) {
                    await subscription.onCursor?.(message.id);
                    cursor = message.id;
                  }
                }
              }
            }
          } catch (error) {
            if (subscription.signal.aborted) return;
            if (error instanceof ApiError && error.status === 410 && subscription.onReset) {
              cursor = await subscription.onReset();
              continue;
            }
            if (error instanceof ApiError && error.status < 500) throw error;
          } finally {
            subscription.signal.removeEventListener("abort", cancel);
            await reader?.cancel().catch(() => {});
          }
          if (subscription.signal.aborted) return;
          subscription.onState?.("offline");
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              subscription.signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, backoff);
            subscription.signal.addEventListener("abort", finish, { once: true });
            if (subscription.signal.aborted) finish();
          });
          backoff = Math.min(backoff * 2, 30_000);
        }
      } finally {
        subscription.onState?.("closed");
      }
    },
  };
  return {
    ...api,
    notificationsKey() {
      return ["kanvil", options.baseUrl, "notifications"] as const;
    },
    notifications() {
      return {
        queryKey: ["kanvil", options.baseUrl, "notifications"] as const,
        queryFn: () => api.request("/api/v1/notifications", notificationsSchema),
      };
    },
    notificationPage(input: NotificationQueryInput = {}) {
      const parsed = notificationQuerySchema.parse({ ...input, paged: true });
      const search = new URLSearchParams({ paged: "true" });
      for (const [key, value] of Object.entries(parsed)) {
        if (key === "paged" || value === undefined) continue;
        search.set(key, String(value));
      }
      return {
        queryKey: ["kanvil", options.baseUrl, "notifications", parsed] as const,
        queryFn: () => api.request(`/api/v1/notifications?${search}`, notificationPageSchema),
      };
    },
    notificationSummary(workspaceId?: string) {
      return this.notificationPage({
        ...(workspaceId ? { workspaceId } : {}),
        limit: 0,
      });
    },
    notificationPages(input: Omit<NotificationQueryInput, "paged" | "cursor" | "cutoff"> = {}) {
      const base = notificationQuerySchema.parse({ ...input, paged: true });
      const { cursor: _cursor, cutoff: _cutoff, paged: _paged, ...scope } = base;
      type NotificationPageParam = { cursor?: string; cutoff?: string } | undefined;
      return {
        queryKey: ["kanvil", options.baseUrl, "notifications", { ...scope, pages: true }] as const,
        initialPageParam: undefined as NotificationPageParam,
        queryFn: ({ pageParam }: { pageParam: NotificationPageParam }) => {
          const search = new URLSearchParams({ paged: "true" });
          for (const [key, value] of Object.entries({ ...scope, ...pageParam })) {
            if (value === undefined) continue;
            search.set(key, String(value));
          }
          return api.request(`/api/v1/notifications?${search}`, notificationPageSchema);
        },
        getNextPageParam: (
          last: NotificationPage,
          all: NotificationPage[],
        ): NotificationPageParam =>
          last.hasMore && last.nextCursor
            ? { cursor: last.nextCursor, cutoff: all[0]?.cutoff ?? last.cutoff }
            : undefined,
      };
    },
    markNotifications(this: void, input: NotificationReadInput) {
      return api.request("/api/v1/notifications/read", notificationMutationResultSchema, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(notificationReadInput.parse(input)),
      });
    },
    // Hides entries from the Inbox; their events and provenance stay recorded.
    dismissNotifications(this: void, input: NotificationDismissInput) {
      return api.request("/api/v1/notifications/dismiss", notificationMutationResultSchema, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(notificationDismissInput.parse(input)),
      });
    },
    notificationPreferences() {
      return {
        queryKey: ["kanvil", options.baseUrl, "notification-preferences"] as const,
        queryFn: () =>
          api.request("/api/v1/notifications/preferences", notificationPreferencesSchema),
      };
    },
    setNotificationPreferences(this: void, input: NotificationPreferencesInput) {
      return api.request("/api/v1/notifications/preferences", notificationPreferencesSchema, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(notificationPreferencesInput.parse(input)),
      });
    },
    watch(
      observer: Pick<Parameters<typeof api.subscribe>[0], "projectId" | "signal" | "onState"> & {
        invalidate: (event?: ChangeEvent) => void | Promise<void>;
      },
    ) {
      let initial = true;
      return api.subscribe({
        ...(observer.projectId ? { projectId: observer.projectId } : {}),
        signal: observer.signal,
        ...(observer.onState ? { onState: observer.onState } : {}),
        onEvent: (event) => observer.invalidate(event),
        onCursor: async () => {
          if (initial) {
            initial = false;
            await observer.invalidate();
          }
        },
        onReset: async () => {
          const snapshot = observer.projectId
            ? await api.request(
                `/api/v1/snapshot?projectId=${encodeURIComponent(observer.projectId)}`,
                snapshotSchema,
              )
            : await api.request("/api/v1/checkpoint", checkpointSchema);
          await observer.invalidate();
          return snapshot.cursor;
        },
      });
    },
    query<K extends Operation, const I extends Input<K>>(
      name: K,
      input: Exact<Input<K>, I>,
      delay?: ReturnType<typeof createSearchDelay>,
    ) {
      return query<K, I>(name, input, delay);
    },
    ticketRows,
    ticketReference(projectId: string, ticketId: string | null) {
      return {
        ...ticketRows("list_tickets", {
          projectId,
          ticketId: ticketId ?? "",
          archived: "include",
          limit: 1,
        }),
        enabled: !!ticketId && ticketSchema.shape.id.safeParse(ticketId).success,
        select: (page: { items: TicketListRow[] }) =>
          page.items.find((item) => item.id === ticketId),
      };
    },
    // Public reads live outside the account's "kanvil" namespace: never persisted, and realtime
    // events never refresh them.
    publicQuery<K extends PublicOperation>(name: K, input: PublicInput<K>) {
      return {
        queryKey: ["kanvil-public", options.baseUrl, name, input] as const,
        queryFn: ({ signal }: { signal?: AbortSignal } = {}) => api.callPublic(name, input, signal),
      };
    },
    action<K extends Operation>(name: K) {
      return {
        mutationFn: (input: Input<K>) => api.call(name, input),
        networkMode: "always" as const,
        retry: false as const,
      };
    },
  };
}
export type ApiClient = ReturnType<typeof createClient>;
