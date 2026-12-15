import { and, desc, eq, inArray, isNotNull, isNull, lte, ne, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  notificationDismissInput,
  notificationQuerySchema,
  notificationReadInput,
  type NotificationCounts,
  type NotificationDismissInput,
  type NotificationMutationResult,
  type NotificationQueryInput,
  type NotificationReadInput,
  type NotificationScope,
} from "@kanvil/contracts";
import { requireSession } from "./access.ts";
import type { Connection, Database, Transaction } from "./database.ts";
import { fail, json, one, type Actor } from "./domain.ts";
import { accessibleProjectsWhere } from "./project-access.ts";
import { eventClock, events, notifications, projects } from "./schema.ts";

const cursorPayloadSchema = z
  .object({
    t: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
    e: z.string().regex(/^\d{1,19}$/),
    i: z.uuid(),
  })
  .strict();

type CursorPayload = z.output<typeof cursorPayloadSchema>;

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorPayload {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    const result = cursorPayloadSchema.safeParse(parsed);
    if (result.success) return result.data;
  } catch {
    /* Handled below with a uniform validation error. */
  }
  return fail(400, "validation_error", "Invalid notification cursor");
}

async function authorizedProjectIds(
  tx: Connection | Transaction,
  identity: Actor,
  scope: Pick<NotificationScope, "workspaceId" | "projectId">,
): Promise<string[]> {
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        accessibleProjectsWhere(identity, scope.workspaceId),
        scope.projectId ? eq(projects.id, scope.projectId) : undefined,
      ),
    );
  return rows.map((row) => row.id);
}

function scopePredicates(
  identity: Actor,
  allowedIds: string[],
  scope: NotificationScope,
  cutoff?: bigint,
): { base: SQL | undefined; filtered: SQL | undefined; matching: SQL | undefined } {
  const base = and(
    eq(notifications.userId, identity.id),
    eq(notifications.inbox, true),
    isNull(notifications.dismissedAt),
    inArray(notifications.projectId, allowedIds),
    cutoff !== undefined ? lte(notifications.eventId, cutoff) : undefined,
    scope.category ? eq(notifications.category, scope.category) : undefined,
  );
  const unreadPredicate =
    scope.unread === true
      ? isNull(notifications.readAt)
      : scope.unread === false
        ? isNotNull(notifications.readAt)
        : undefined;
  const mentionPredicate =
    scope.mention === true
      ? eq(notifications.category, "mention")
      : scope.mention === false
        ? ne(notifications.category, "mention")
        : undefined;
  const matching =
    unreadPredicate || mentionPredicate ? and(unreadPredicate, mentionPredicate) : sql`true`;
  return {
    base,
    filtered: and(base, unreadPredicate, mentionPredicate),
    matching,
  };
}

const zeroCounts: NotificationCounts = {
  matching: 0,
  all: 0,
  unread: 0,
  read: 0,
  mentions: 0,
  unreadMentions: 0,
};

// Shared authorized Inbox read: filters and exact counts run in one repeatable-read snapshot
// anchored to the event clock so paging and bulk actions share a consistent cutoff.
export async function listNotificationsPage(
  database: Database,
  identity: Actor,
  rawQuery: NotificationQueryInput,
) {
  const query = notificationQuerySchema.parse(rawQuery);
  const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
  return database.db.transaction(
    async (tx) => {
      const clock = one(
        await tx.select({ value: eventClock.value }).from(eventClock).where(eq(eventClock.id, 1)),
      );
      const cutoff = query.cutoff !== undefined ? BigInt(query.cutoff) : clock.value;
      const allowedIds = await authorizedProjectIds(tx, identity, query);
      if (!allowedIds.length) {
        return {
          items: [],
          nextCursor: null,
          hasMore: false,
          cutoff: cutoff.toString(),
          counts: zeroCounts,
        };
      }
      const { base, filtered, matching } = scopePredicates(identity, allowedIds, query, cutoff);
      const counts = one(
        await tx
          .select({
            all: sql<number>`count(*)`.mapWith(Number),
            unread: sql<number>`count(*) filter (where ${notifications.readAt} is null)`.mapWith(
              Number,
            ),
            read: sql<number>`count(*) filter (where ${notifications.readAt} is not null)`.mapWith(
              Number,
            ),
            mentions:
              sql<number>`count(*) filter (where ${notifications.category} = 'mention')`.mapWith(
                Number,
              ),
            unreadMentions:
              sql<number>`count(*) filter (where ${notifications.category} = 'mention' and ${notifications.readAt} is null)`.mapWith(
                Number,
              ),
            matching: sql<number>`count(*) filter (where ${matching})`.mapWith(Number),
          })
          .from(notifications)
          .where(base),
      );
      if (query.limit === 0) {
        return {
          items: [],
          nextCursor: null,
          hasMore: false,
          cutoff: cutoff.toString(),
          counts,
        };
      }
      const cursorPredicate = cursor
        ? sql`(${notifications.createdAt}, ${notifications.eventId}, ${notifications.id}) < (${cursor.t}::timestamptz, ${cursor.e}::bigint, ${cursor.i}::uuid)`
        : undefined;
      const rows = await tx
        .select({
          id: notifications.id,
          readAt: notifications.readAt,
          category: notifications.category,
          createdAt: notifications.createdAt,
          cursorTime: sql<string>`to_char(${notifications.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          event: events,
        })
        .from(notifications)
        .innerJoin(events, eq(events.id, notifications.eventId))
        .where(and(filtered, cursorPredicate))
        .orderBy(desc(notifications.createdAt), desc(notifications.eventId), desc(notifications.id))
        .limit(query.limit + 1);
      const hasMore = rows.length > query.limit;
      const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
      const last = pageRows.at(-1);
      const nextCursor =
        hasMore && last
          ? encodeCursor({ t: last.cursorTime, e: last.event.id.toString(), i: last.id })
          : null;
      return {
        items: json(pageRows.map(({ cursorTime: _cursorTime, ...item }) => item)),
        nextCursor,
        hasMore,
        cutoff: cutoff.toString(),
        counts,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

// Legacy clients without query parameters keep the plain newest-100 array response through the
// same authorized ordering.
export async function listLegacyNotifications(database: Database, identity: Actor) {
  const page = await listNotificationsPage(database, identity, { limit: 100 });
  return page.items;
}

// Marks either explicit single-entry IDs or the full stated scope up to the cutoff read/unread.
export async function markNotifications(
  database: Database,
  actor: Actor,
  rawInput: NotificationReadInput,
): Promise<NotificationMutationResult> {
  const identity = requireSession(actor);
  const input = notificationReadInput.parse(rawInput);
  return database.db.transaction(async (tx) => {
    if ("ids" in input) {
      const allowedIds = await authorizedProjectIds(tx, identity, {});
      if (!allowedIds.length) return { ok: true, count: 0 };
      const updated = await tx
        .update(notifications)
        .set({ readAt: input.read ? sql`coalesce(${notifications.readAt}, now())` : null })
        .where(
          and(
            eq(notifications.userId, identity.id),
            eq(notifications.inbox, true),
            isNull(notifications.dismissedAt),
            inArray(notifications.projectId, allowedIds),
            inArray(notifications.id, input.ids),
          ),
        )
        .returning({ id: notifications.id });
      return { ok: true, count: updated.length };
    }
    const clock = one(
      await tx.select({ value: eventClock.value }).from(eventClock).where(eq(eventClock.id, 1)),
    );
    const cutoff = input.cutoff !== undefined ? BigInt(input.cutoff) : clock.value;
    const allowedIds = await authorizedProjectIds(tx, identity, input.scope);
    if (!allowedIds.length) return { ok: true, count: 0, cutoff: cutoff.toString() };
    const { filtered } = scopePredicates(identity, allowedIds, input.scope, cutoff);
    const updated = await tx
      .update(notifications)
      .set({ readAt: input.read ? sql`coalesce(${notifications.readAt}, now())` : null })
      .where(
        and(filtered, input.read ? isNull(notifications.readAt) : isNotNull(notifications.readAt)),
      )
      .returning({ id: notifications.id });
    return { ok: true, count: updated.length, cutoff: cutoff.toString() };
  });
}

// Dismisses either explicit single-entry IDs or the full stated scope up to the cutoff while
// preserving the notification rows and event history.
export async function dismissNotifications(
  database: Database,
  actor: Actor,
  rawInput: NotificationDismissInput,
): Promise<NotificationMutationResult> {
  const identity = requireSession(actor);
  const input = notificationDismissInput.parse(rawInput);
  return database.db.transaction(async (tx) => {
    if ("ids" in input) {
      const allowedIds = await authorizedProjectIds(tx, identity, {});
      if (!allowedIds.length) return { ok: true, count: 0 };
      const updated = await tx
        .update(notifications)
        .set({ dismissedAt: new Date() })
        .where(
          and(
            eq(notifications.userId, identity.id),
            eq(notifications.inbox, true),
            isNull(notifications.dismissedAt),
            inArray(notifications.projectId, allowedIds),
            inArray(notifications.id, input.ids),
          ),
        )
        .returning({ id: notifications.id });
      return { ok: true, count: updated.length };
    }
    const clock = one(
      await tx.select({ value: eventClock.value }).from(eventClock).where(eq(eventClock.id, 1)),
    );
    const cutoff = input.cutoff !== undefined ? BigInt(input.cutoff) : clock.value;
    const allowedIds = await authorizedProjectIds(tx, identity, input.scope);
    if (!allowedIds.length) return { ok: true, count: 0, cutoff: cutoff.toString() };
    const { filtered } = scopePredicates(identity, allowedIds, input.scope, cutoff);
    const updated = await tx
      .update(notifications)
      .set({ dismissedAt: new Date() })
      .where(filtered)
      .returning({ id: notifications.id });
    return { ok: true, count: updated.length, cutoff: cutoff.toString() };
  });
}
