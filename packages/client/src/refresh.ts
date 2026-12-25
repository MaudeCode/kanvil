import {
  ApiError,
  commentSchema,
  ticketSchema,
  ticketListRowSchema,
  ticketSummarySchema,
  type ChangeEvent,
  type Input,
  type Operation,
  type Output,
  type OutputOf,
  type Readiness,
  type Ticket,
  type TicketSummary,
} from "@kanvil/contracts";
import type { InfiniteData, Query, QueryClient } from "@tanstack/query-core";
import type { ApiClient } from "./index.ts";

type Change = Pick<ChangeEvent, "type" | "data" | "projectId" | "ticketId"> & {
  actorId?: string | null | undefined;
  saved?: Ticket | undefined;
  viewerId?: string | undefined;
  local?: boolean | undefined;
};
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const collections = new Set(["list_tickets", "list_my_work", "list_epic_tickets"]);
const dependencyReadinessFields = new Set(["status", "stateId", "parentId"]);
const eligibilityFilterFields = new Set([
  ...dependencyReadinessFields,
  "archived",
  "automationReady",
  "holdReason",
  "description",
  "acceptanceCriteria",
  "difficulty",
]);
const ticketOwnedReasonCodes = new Set([
  "not_open",
  "not_enabled",
  "hold",
  "missing_description",
  "missing_acceptance_criteria",
  "missing_difficulty",
]);
// Patches ticket-column readiness reasons from a returned Ticket while preserving server-only
// reasons (project_archived, dependency, duplicate, claimed, claim_recovery_required).
function patchReadiness(previous: Readiness, saved: Ticket): Readiness {
  const preserved = previous.reasons.filter((item) => !ticketOwnedReasonCodes.has(item.code));
  const reasons: Readiness["reasons"] = [
    ...preserved.filter((item) => item.code === "project_archived"),
    ...(saved.status !== "todo" || saved.archived
      ? [{ code: "not_open", message: "Ticket must be in a To do state and unarchived" }]
      : []),
    ...(!saved.automationReady
      ? [{ code: "not_enabled", message: "Agent work has not been enabled" }]
      : []),
    ...(saved.holdReason ? [{ code: "hold", message: saved.holdReason }] : []),
    ...(!saved.description.trim()
      ? [{ code: "missing_description", message: "Add a description" }]
      : []),
    ...(!saved.acceptanceCriteria.trim()
      ? [{ code: "missing_acceptance_criteria", message: "Add acceptance criteria" }]
      : []),
    ...(!saved.difficulty ? [{ code: "missing_difficulty", message: "Choose a difficulty" }] : []),
    ...preserved.filter((item) => item.code !== "project_archived"),
  ];
  return { ready: reasons.length === 0, reasons };
}
const comments = new Set([
  "list_comments",
  "list_activity",
  "search_workspace",
  "suggest_workspace",
  "notifications",
]);

// A write returns the ticket, not its server-side rank or the new page boundaries.
function needsPage(
  name: string,
  input: Record<string, unknown>,
  fields: Set<string>,
  saved?: Ticket,
) {
  if (
    name === "list_my_work" &&
    (input.activity || fields.has("assigneeId") || fields.has("status"))
  )
    return true;
  if (name === "list_epic_tickets") return fields.has("archived") || fields.has("epicIds");
  if (fields.has("archived") && input.archived !== "include") return true;
  if (name === "list_tickets") {
    if (
      saved &&
      input.stateId &&
      input.stateId !== saved.stateId &&
      !fields.has("stateId") &&
      !fields.has("status") &&
      !fields.has("parentId")
    )
      return false;
    if (input.stateId && (fields.has("stateId") || fields.has("status"))) return true;
    if (input.parentId && fields.has("parentId")) return true;
    if (input.epicId && fields.has("epicIds")) return true;
    if (
      (input.eligibility || input.eligibilityNot) &&
      [...fields].some((field) => eligibilityFilterFields.has(field))
    )
      return true;
    if (input.view === "list" && [...fields].some((field) => dependencyReadinessFields.has(field)))
      return true;
    // dueWhere restricts relative windows to open tickets. Scheduled and undated
    // filters depend only on the presence of a date.
    if (input.due) {
      const openOnly = input.due !== "scheduled" && input.due !== "none";
      if (fields.has("dueAt") || (openOnly && fields.has("status"))) return true;
    }
    if (
      (input.scheduledFrom || input.scheduledTo) &&
      (fields.has("startAt") || fields.has("dueAt"))
    )
      return true;
    for (const field of fields) {
      const key =
        field === "labels"
          ? "label"
          : field === "customFields"
            ? "customField"
            : field === "automationReady" || field === "holdReason"
              ? "automation"
              : field;
      if (input[key] || input[key + "Not"]) return true;
    }
  }
  if (
    input.q &&
    (!input.sort ||
      ["title", "description", "acceptanceCriteria", "labels", "scopes"].some((key) =>
        fields.has(key),
      ))
  )
    return true;
  const sort = typeof input.sort === "string" ? input.sort : "priority";
  switch (sort) {
    case "updated":
      return true;
    case "start":
      return fields.has("startAt") || fields.has("dueAt");
    case "due":
      return fields.has("dueAt");
    case "status":
      return fields.has("stateId") || fields.has("status");
    case "assignee":
      return fields.has("assigneeId");
    case "manual":
      return fields.has("position");
    default:
      return fields.has(sort);
  }
}

// A remote event gives no row. If membership and order are stable, only a page containing
// this ticket needs to read it. Unknown cache shapes take the conservative path.
function containsTicket(data: unknown, ticketId: string): boolean {
  if (!record(data)) return true;
  if (Array.isArray(data.pages))
    return data.pages.some((page: unknown) => containsTicket(page, ticketId));
  return (
    !Array.isArray(data.items) ||
    data.items.some((row: unknown) => !record(row) || row.id === ticketId)
  );
}
function hasRows(data: unknown): boolean {
  if (!record(data)) return false;
  if (Array.isArray(data.pages)) return data.pages.some((page: unknown) => hasRows(page));
  return Array.isArray(data.items) && data.items.length > 0;
}
function referencesDependency(data: unknown, ticketId: string): boolean {
  if (!record(data)) return false;
  if (Array.isArray(data.pages))
    return data.pages.some((page: unknown) => referencesDependency(page, ticketId));
  if (Array.isArray(data.items))
    return data.items.some((row: unknown) => referencesDependency(row, ticketId));
  if (record(data.readiness) && Array.isArray(data.readiness.reasons))
    return data.readiness.reasons.some(
      (item: unknown) => record(item) && item.code === "dependency" && item.ticketId === ticketId,
    );
  return false;
}
// Earliest active-claim expiry timestamp (ms) across loaded readiness entries, so views refresh
// when ownership lapses without an event.
export function nextClaimExpiry(
  entries: Iterable<{ readiness?: Readiness | undefined } | Readiness | null | undefined>,
): number | null {
  let earliest: number | null = null;
  for (const entry of entries) {
    if (!entry) continue;
    const readiness = "reasons" in entry ? entry : entry.readiness;
    if (!readiness) continue;
    for (const item of readiness.reasons) {
      if (item.code !== "claimed" || !item.expiresAt) continue;
      const ms = Date.parse(item.expiresAt);
      if (Number.isFinite(ms) && (earliest === null || ms < earliest)) earliest = ms;
    }
  }
  return earliest;
}
const maxTimerDelay = 2_147_483_647;
// Schedules a project ticket-read refresh when an active claim lapses without an event, and
// optionally polls while viewing an expired-claim filter where active claims are absent.
export function scheduleClaimExpiryRefresh(
  cache: QueryClient,
  projectId: string,
  expiry: number | null,
  triggered: { current: number | null },
  options: { watchExpiredFilter?: boolean; isHidden?: () => boolean } = {},
) {
  const invalidate = () =>
    cache.invalidateQueries({
      predicate: (query) => {
        const [namespace, , name, input] = query.queryKey;
        return (
          namespace === "kanvil" &&
          (name === "list_tickets" || name === "get_ticket") &&
          record(input) &&
          input.projectId === projectId
        );
      },
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (expiry !== null) {
    const delay = expiry - Date.now();
    if (delay > 0 || triggered.current !== expiry) {
      const wait = Math.min(Math.max(50, delay + 50), maxTimerDelay);
      timer = setTimeout(() => {
        triggered.current = expiry;
        void invalidate();
      }, wait);
    }
  }
  const interval = options.watchExpiredFilter
    ? setInterval(() => {
        if (!options.isHidden?.()) void invalidate();
      }, 30_000)
    : undefined;
  return {
    invalidate,
    stop() {
      if (timer !== undefined) clearTimeout(timer);
      if (interval !== undefined) clearInterval(interval);
    },
  };
}

// Project-wide reads that only change on these event families; ticket traffic leaves them alone.
const settledBy: Record<string, string[]> = {
  // A role edit rewrites the stand-in role of everyone holding it.
  list_members: ["membership.", "role.", "project."],
  list_workspace_members: ["membership.", "role.", "project."],
  list_workspace_roles: ["role.", "membership.", "project."],
  list_project_roles: ["role.", "membership.", "project."],
  // An acceptance announces the new membership rather than an invitation change.
  list_invitations: ["invitation.", "membership."],
  list_project_labels: ["label.", "project.", "ticket."],
  // Its ticket counts move with ticket traffic.
  list_workflow_states: ["workflow.", "project.", "ticket."],
  list_workspace_labels: ["label.", "project.", "ticket."],
  // Its ticket counts move with ticket traffic.
  list_epics: ["epic.", "project.", "ticket."],
  // Its usage counts move with ticket traffic.
  list_custom_fields: ["custom_field.", "project.", "ticket."],
  list_calendar_feeds: ["calendar_feed.", "label.", "membership.", "project."],
  list_label_colors: ["label."],
  list_views: ["label.", "custom_field.", "project.", "view."],
  get_project: ["project.", "label."],
  list_project_destinations: ["destination.", "project."],
  // Personal; writes invalidate it and pending sends poll it.
  list_notification_channels: [],
  // Personal; running imports poll them instead of refreshing on each record they write.
  list_imports: [],
  get_import: [],
  // An account deletion announces itself as a membership change in every project it reached.
  list_deleted_accounts: ["membership."],
};
// Direct writes and realtime deliveries use the same scope and derived-data rules.
export function affectedBy(event: Change) {
  const fields =
    event.type === "ticket.updated" &&
    Array.isArray(event.data.changedFields) &&
    event.data.changedFields.length &&
    event.data.changedFields.every((field) => typeof field === "string")
      ? new Set<string>(event.data.changedFields)
      : undefined;
  // The single-Epic alias, in a write or an event from before tickets had several, changes the set.
  if (fields?.has("epicId")) fields.add("epicIds");
  return (query: Query) => {
    const [namespace, , name, value] = query.queryKey;
    if (namespace !== "kanvil") return false;
    if (typeof name !== "string") return !event.type.startsWith("comment.") && !fields;
    const input = record(value) ? value : {};
    const data = query.state.data;
    const detail =
      name === "get_ticket" && record(data) && record(data.ticket) ? data.ticket : undefined;
    // Relation rows also display the far side of cross-project links.
    if (name === "list_relations" && event.ticketId && fields?.has("title") && Array.isArray(data))
      return data.some(
        (edge: unknown) =>
          record(edge) && (edge.sourceId === event.ticketId || edge.targetId === event.ticketId),
      );
    if (
      typeof input.projectId === "string" &&
      input.projectId !== event.projectId &&
      detail?.projectId !== event.projectId
    ) {
      const statusChanged = Boolean(fields?.has("status"));
      const dependencyChange =
        statusChanged || event.type === "ticket.deleted" || event.type === "ticket.moved_away";
      const subjectId =
        event.ticketId ?? (typeof event.data.ticketId === "string" ? event.data.ticketId : null);
      if (
        dependencyChange &&
        (name === "list_tickets" || name === "get_ticket") &&
        ((subjectId && referencesDependency(data, subjectId)) ||
          (name === "list_tickets" && Boolean(input.eligibility || input.eligibilityNot)) ||
          (statusChanged &&
            (name === "get_ticket" ||
              (name === "list_tickets" && input.view === "list" && hasRows(data)))))
      )
        return true;
      return false;
    }
    // A dependency becoming complete (or reopening) can change another ticket's readiness.
    if (
      name === "get_ticket" &&
      (fields?.has("status") || fields?.has("parentId") || event.type === "ticket.deleted")
    )
      return true;
    if (
      event.ticketId &&
      typeof input.ticketId === "string" &&
      input.ticketId !== event.ticketId &&
      input.ticketId !== event.data.key &&
      detail?.id !== event.ticketId &&
      detail?.key !== event.ticketId
    )
      return false;
    if (event.type === "subscription.changed") return name === "get_ticket";
    if (event.type === "discussion.read") return name === "notifications";
    if (event.type.startsWith("comment.")) {
      const mayChangeUnread =
        event.type === "comment.deleted" ||
        (!event.local &&
          (!event.viewerId || event.actorId !== event.viewerId || event.data.machine === true));
      if (name === "list_my_work") {
        if (input.activity) return true;
        return (
          mayChangeUnread &&
          input.view === "list" &&
          (!event.ticketId || containsTicket(data, event.ticketId))
        );
      }
      if (name === "list_tickets" || name === "list_epic_tickets") {
        return (
          mayChangeUnread &&
          input.view === "list" &&
          (!event.ticketId || containsTicket(data, event.ticketId))
        );
      }
      // Adding a comment also subscribes its author; remote edits/deletes can change unread counts.
      if (name === "get_ticket") return event.type === "comment.created" || mayChangeUnread;
      return comments.has(name);
    }
    const families = settledBy[name];
    if (families && !families.some((family) => event.type.startsWith(family))) return false;
    if (!fields || !event.ticketId) return true;
    // The read may have started before this write and contain an older version, including
    // the first fetch of a new page. An exact ticket ID or key has already narrowed the scope.
    if (query.state.fetchStatus === "fetching" && (name === "get_ticket" || collections.has(name)))
      return true;
    const changed = (...keys: string[]) => keys.some((key) => fields.has(key));
    if (collections.has(name)) {
      if (needsPage(name, input, fields, event.saved)) return true;
      return !event.saved && containsTicket(data, event.ticketId);
    }
    switch (name) {
      case "get_ticket":
        return (
          !event.saved ||
          changed(
            "status",
            "stateId",
            "archived",
            "description",
            "acceptanceCriteria",
            "difficulty",
            "holdReason",
            "automationReady",
            "assigneeId",
          )
        );
      case "list_projects":
        return changed("status", "archived", "dueAt");
      case "list_workflow_states":
        return changed("status", "stateId", "archived");
      case "list_custom_fields":
        return changed("customFields", "archived");
      case "list_project_labels":
      case "list_workspace_labels":
        return changed("labels");
      case "list_ticket_labels":
        return changed("labels", "archived");
      case "list_epics":
      case "get_epic":
        return changed("status", "epicIds", "archived");
      case "list_comments":
      case "list_attachments":
      case "list_evidence":
      case "list_resources":
      case "list_time_entries":
      case "list_workspaces":
      case "notification-preferences":
        return false;
      default:
        return true;
    }
  };
}

// Extends realtime invalidation with one active refresh and one accumulated follow-up.
export function createRefreshQueue(
  refresh: (events: ChangeEvent[] | undefined) => Promise<unknown>,
  signal: AbortSignal,
) {
  let pending: ChangeEvent[] = [];
  let full = false;
  let running: Promise<void> | undefined;
  const drain = (): Promise<void> => {
    if (running) return running;
    running = Promise.resolve()
      .then(async () => {
        while (!signal.aborted && (full || pending.length)) {
          const batch = full ? undefined : pending;
          pending = [];
          full = false;
          await refresh(batch);
        }
      })
      .finally(() => {
        running = undefined;
        if (!signal.aborted && (full || pending.length)) return drain();
        return undefined;
      });
    return running;
  };
  return {
    push: (event: ChangeEvent) => {
      if (signal.aborted) return;
      pending.push(event);
      void drain().catch(() => {});
    },
    flush: () => {
      if (signal.aborted) return Promise.resolve();
      full = true;
      return drain();
    },
  };
}

// The stream and a successful write can arrive in either order. Keep the recent identities
// with the signed-in cache, never in persisted account data. Event IDs alone cannot identify
// the copy returned by a mutation.
const applied = new WeakMap<QueryClient, Set<string>>();
function firstDelivery(cache: QueryClient, change: Change) {
  const { type, projectId, ticketId, data } = change;
  let key: string;
  if (type === "ticket.updated" && ticketId && typeof data.version === "number")
    key = JSON.stringify([type, projectId, ticketId, data.version]);
  else if (
    type.startsWith("comment.") &&
    typeof data.commentId === "string" &&
    (type !== "comment.updated" || typeof data.version === "number")
  )
    key = JSON.stringify([
      type,
      projectId,
      data.commentId,
      type === "comment.updated" ? data.version : null,
    ]);
  else return true;
  const recent = applied.get(cache) ?? new Set<string>();
  if (recent.has(key)) return false;
  recent.add(key);
  if (recent.size > 1024) recent.delete(recent.values().next().value!);
  applied.set(cache, recent);
  return true;
}

type Page = {
  items: (TicketSummary & {
    readiness?: Readiness | undefined;
    unreadCommentCount?: number | undefined;
  })[];
};
function applyUnreadCommentCount(
  cache: QueryClient,
  updates: Map<string, { projectId: string; unreadCommentCount: number }>,
) {
  for (const query of cache.getQueryCache().findAll({ queryKey: ["kanvil"] })) {
    const [, , name, input] = query.queryKey;
    const error = query.state.error;
    if (error instanceof ApiError && error.status < 500) continue;
    const invalidated = query.state.isInvalidated;
    const options = { updatedAt: query.state.dataUpdatedAt };
    if (name === "get_ticket") {
      cache.setQueryData<Output<"get_ticket">>(
        query.queryKey,
        (detail) => {
          const update =
            detail && (updates.get(detail.ticket.id) ?? updates.get(detail.ticket.key));
          if (
            !detail ||
            !update ||
            update.projectId !== detail.ticket.projectId ||
            detail.unreadCommentCount === update.unreadCommentCount
          )
            return undefined;
          return { ...detail, unreadCommentCount: update.unreadCommentCount };
        },
        options,
      );
    } else if (typeof name === "string" && collections.has(name) && record(input)) {
      if (input.view !== "list") continue;
      const patch = (page: Page) => {
        let changed = false;
        const items = page.items.map((row) => {
          const update = updates.get(row.id) ?? updates.get(row.key);
          if (
            !update ||
            update.projectId !== row.projectId ||
            row.unreadCommentCount === update.unreadCommentCount
          )
            return row;
          changed = true;
          return { ...row, unreadCommentCount: update.unreadCommentCount };
        });
        return changed ? { ...page, items } : page;
      };
      cache.setQueryData<Page | InfiniteData<Page>>(
        query.queryKey,
        (data) => {
          if (!data) return undefined;
          if ("pages" in data) {
            const pages = data.pages.map(patch);
            return pages.some((page, i) => page !== data.pages[i]) ? { ...data, pages } : undefined;
          }
          const next = patch(data);
          return next === data ? undefined : next;
        },
        options,
      );
    }
    if (invalidated) query.invalidate();
  }
}
function applySaved(cache: QueryClient, saved: Map<string, Ticket>) {
  for (const query of cache.getQueryCache().findAll({ queryKey: ["kanvil"] })) {
    const [, , name, input] = query.queryKey;
    const error = query.state.error;
    if (error instanceof ApiError && error.status < 500) continue;
    const invalidated = query.state.isInvalidated;
    const options = { updatedAt: query.state.dataUpdatedAt };
    if (name === "get_ticket") {
      cache.setQueryData<Output<"get_ticket">>(
        query.queryKey,
        (detail) => {
          const ticket = detail && saved.get(detail.ticket.id);
          if (
            !ticket ||
            !detail ||
            ticket.version < detail.ticket.version ||
            ticket.projectId !== detail.ticket.projectId
          )
            return undefined;
          return { ...detail, ticket };
        },
        options,
      );
    } else if (typeof name === "string" && collections.has(name) && record(input)) {
      const patch = (page: Page) => {
        let changed = false;
        const items = page.items.map((row) => {
          const ticket = saved.get(row.id);
          if (!ticket || ticket.version < row.version || ticket.projectId !== row.projectId)
            return row;
          changed = true;
          if (input.view === "summary") return ticketSummarySchema.parse(ticket);
          if (input.view === "list") {
            const patched = ticketListRowSchema.parse(ticket);
            return {
              ...patched,
              ...(row.readiness !== undefined
                ? { readiness: patchReadiness(row.readiness, ticket) }
                : {}),
              ...(row.unreadCommentCount !== undefined
                ? { unreadCommentCount: row.unreadCommentCount }
                : {}),
            };
          }
          return ticket;
        });
        return changed ? { ...page, items } : page;
      };
      cache.setQueryData<Page | InfiniteData<Page>>(
        query.queryKey,
        (data) => {
          if (!data) return undefined;
          if ("pages" in data) {
            const pages = data.pages.map(patch);
            return pages.some((page, i) => page !== data.pages[i]) ? { ...data, pages } : undefined;
          }
          const next = patch(data);
          return next === data ? undefined : next;
        },
        options,
      );
    }
    // A patch to one record cannot make a previously invalidated collection fresh.
    if (invalidated) query.invalidate();
  }
}

type RefreshHold = {
  depth: number;
  full: boolean;
  buffered: Change[];
};
const heldRefreshes = new WeakMap<QueryClient, RefreshHold>();

export function refreshCache(cache: QueryClient, changes?: Change[]) {
  const hold = heldRefreshes.get(cache);
  if (hold && hold.depth > 0) {
    if (!changes) hold.full = true;
    else hold.buffered.push(...changes);
    return Promise.resolve();
  }
  if (!changes) {
    applied.delete(cache);
    void cache.cancelQueries({ queryKey: ["kanvil"], fetchStatus: "fetching" });
    return cache.invalidateQueries({ queryKey: ["kanvil"] });
  }
  const updates = new Map<string, Ticket>();
  const unreadUpdates = new Map<string, { projectId: string; unreadCommentCount: number }>();
  for (const { saved, type, projectId, ticketId, data } of changes) {
    if (saved && (updates.get(saved.id)?.version ?? 0) < saved.version)
      updates.set(saved.id, saved);
    if (type === "discussion.read" && ticketId && typeof data.unreadCommentCount === "number")
      unreadUpdates.set(ticketId, { projectId, unreadCommentCount: data.unreadCommentCount });
  }
  const fresh = changes.filter((change) => firstDelivery(cache, change));
  const matches = fresh.map(affectedBy);
  // TanStack normally reuses a first fetch which has no data yet. Cancel an older read
  // before applying a versioned result, then restart it so unobserved metadata is current.
  const affected = new Set(
    cache.getQueryCache().findAll({
      queryKey: ["kanvil"],
      predicate: (query) => matches.some((test) => test(query)),
    }),
  );
  const predicate = (query: Query) => affected.has(query);
  if (affected.size) void cache.cancelQueries({ predicate, fetchStatus: "fetching" });
  if (updates.size) applySaved(cache, updates);
  if (unreadUpdates.size) applyUnreadCommentCount(cache, unreadUpdates);
  return affected.size ? cache.invalidateQueries({ predicate }) : Promise.resolve();
}

// Holds live and local cache invalidations for the duration of a multi-batch action, then
// settles them in one refresh (patching saved rows first so SSE echoes deduplicate).
export async function coalesceRefresh<T>(
  cache: QueryClient,
  run: (record: (changes?: Change[]) => void) => Promise<T>,
): Promise<T> {
  const existing = heldRefreshes.get(cache);
  const hold: RefreshHold = existing ?? { depth: 0, full: false, buffered: [] };
  hold.depth++;
  if (!existing) heldRefreshes.set(cache, hold);
  const local: Change[] = [];
  let localFull = false;
  const add = (changes?: Change[]) => {
    if (!changes) localFull = true;
    else local.push(...changes);
  };
  let flush: Promise<unknown> = Promise.resolve();
  try {
    return await run(add);
  } finally {
    hold.depth--;
    if (hold.depth === 0) {
      heldRefreshes.delete(cache);
      const all = localFull || hold.full ? undefined : [...local, ...hold.buffered];
      if (!all || all.length) flush = refreshCache(cache, all);
    } else if (localFull) {
      hold.full = true;
    } else if (local.length) {
      hold.buffered.unshift(...local);
    }
    await flush;
  }
}

export function mutationChanges(
  name: Operation,
  input: unknown,
  result: unknown,
): Change[] | undefined {
  if (!record(input)) return undefined;
  if (
    name === "mark_discussion_read" &&
    typeof input.projectId === "string" &&
    typeof input.ticketId === "string" &&
    record(result) &&
    typeof result.unreadCommentCount === "number"
  )
    return [
      {
        type: "discussion.read",
        projectId: input.projectId,
        ticketId: input.ticketId,
        data: { unreadCommentCount: result.unreadCommentCount },
      },
    ];
  if (
    (name === "save_view" || name === "update_view" || name === "delete_view") &&
    typeof input.projectId === "string"
  )
    return [
      {
        type: "view.updated",
        projectId: input.projectId,
        ticketId: null,
        data: {},
      },
    ];
  if (
    name === "set_subscription" &&
    typeof input.projectId === "string" &&
    typeof input.ticketId === "string"
  )
    return [
      {
        type: "subscription.changed",
        projectId: input.projectId,
        ticketId: input.ticketId,
        data: {},
      },
    ];
  if (name === "add_comment" || name === "update_comment") {
    const comment = commentSchema.parse(result);
    return [
      {
        type: name === "add_comment" ? "comment.created" : "comment.updated",
        projectId: comment.projectId,
        ticketId: comment.ticketId,
        actorId: comment.actorId,
        local: true,
        data: { commentId: comment.id, version: comment.version },
      },
    ];
  }
  if (name === "delete_comment" && typeof input.projectId === "string")
    return [
      {
        type: "comment.deleted",
        projectId: input.projectId,
        ticketId: null,
        data: { commentId: input.commentId },
      },
    ];
  if (
    name === "update_ticket" ||
    name === "update_ticket_labels" ||
    name === "bulk_update_tickets" ||
    name === "move_ticket"
  ) {
    const fields = new Set(
      name === "update_ticket_labels"
        ? ["labels"]
        : name === "move_ticket"
          ? ["position", ...("status" in input || "stateId" in input ? ["status"] : [])]
          : Object.keys(record(input.changes) ? input.changes : {}),
    );
    if (fields.has("status") || fields.has("stateId")) {
      fields.add("status");
      fields.add("stateId");
    }
    return (Array.isArray(result) ? result : [result]).map((item: unknown) => {
      const saved = ticketSchema.parse(item);
      return {
        type: "ticket.updated",
        projectId: saved.projectId,
        ticketId: saved.id,
        saved,
        data: { version: saved.version, key: saved.key, changedFields: [...fields] },
      };
    });
  }
  return undefined;
}

export function cachedAction<K extends Operation>(
  api: ApiClient,
  cache: QueryClient,
  name: K,
  before?: (saved: OutputOf<K, Input<K>>) => unknown,
) {
  return {
    ...api.action(name),
    // A rejected batch or optimistic edit needs current versions before the user retries.
    onError: async (_error: unknown, input: Input<K>) => {
      if (!("projectId" in input) || typeof input.projectId !== "string") return;
      if (name === "update_view" || name === "delete_view") {
        await refreshCache(cache, [
          {
            projectId: input.projectId,
            ticketId: null,
            type: "view.updated",
            data: {},
          },
        ]);
        return;
      }
      if (
        !["update_ticket", "bulk_update_tickets", "bulk_delete_tickets", "move_ticket"].includes(
          name,
        )
      )
        return;
      await refreshCache(cache, [
        {
          projectId: input.projectId,
          ticketId:
            "ticketId" in input && typeof input.ticketId === "string" ? input.ticketId : null,
          type: "ticket.updated",
          data: {},
        },
      ]);
    },
    onSuccess: async (saved: OutputOf<K, Input<K>>, input: Input<K>) => {
      if (
        name === "delete_view" &&
        "projectId" in input &&
        "viewId" in input &&
        typeof input.projectId === "string" &&
        typeof input.viewId === "string"
      ) {
        const { projectId, viewId } = input;
        for (const query of cache.getQueryCache().findAll({ queryKey: ["kanvil"] })) {
          const [, , queryName, queryInput] = query.queryKey;
          if (
            queryName !== "list_views" ||
            !record(queryInput) ||
            queryInput.projectId !== projectId
          )
            continue;
          cache.setQueryData<Output<"list_views">>(query.queryKey, (current) =>
            current?.filter((view) => view.id !== viewId),
          );
        }
      }
      await before?.(saved);
      await refreshCache(cache, mutationChanges(name, input, saved));
    },
  };
}

export function liveRefresh(cache: QueryClient, signal: AbortSignal, viewerId?: string) {
  const queue = createRefreshQueue(
    (events) =>
      refreshCache(
        cache,
        events?.map((event) => (viewerId ? { ...event, viewerId } : event)),
      ),
    signal,
  );
  return (event?: ChangeEvent) => (event ? queue.push(event) : queue.flush());
}
