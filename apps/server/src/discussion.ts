import { and, asc, count, desc, eq, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { one, type Context } from "./domain.ts";
import {
  comments,
  discussionReads,
  epicComments,
  events,
  notifications,
  type tickets,
} from "./schema.ts";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const minUuid = "00000000-0000-0000-0000-000000000000";
const maxUuid = "ffffffff-ffff-ffff-ffff-ffffffffffff";

const exactTimestamp = (column: PgColumn) =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function unreadCommentPredicate(userId: string) {
  return sql`(
    n.has_unread IS TRUE
    OR (
      n.comment_id IS NULL
      AND c.actor_id <> ${userId}
      AND (
        r.last_read_at IS NULL
        OR CASE
          WHEN r.last_read_comment_id IS NOT NULL
            THEN (c.created_at, c.id) > (r.last_read_at, r.last_read_comment_id)
          ELSE c.created_at > r.last_read_at
        END
      )
    )
  )`;
}

function notifiedCommentsCte(userId: string, ticketList: SQL) {
  return sql`WITH notified AS (
    SELECT
      e.ticket_id,
      (e.data->>'commentId')::uuid AS comment_id,
      bool_or(n.read_at IS NULL AND n.dismissed_at IS NULL) AS has_unread
    FROM ${events} e
    JOIN ${notifications} n
      ON n.event_id = e.id
     AND n.user_id = ${userId}
     AND n.inbox = true
    WHERE e.ticket_id IN (${ticketList})
      AND e.type IN ('comment.created', 'comment.updated')
      AND e.data->>'commentId' ~ ${uuidPattern}
    GROUP BY e.ticket_id, (e.data->>'commentId')::uuid
  )`;
}

// Batched unread comment counts for a page of tickets: one query regardless of page size.
export async function unreadCommentCounts(
  db: Context["db"],
  userId: string,
  ticketIds: readonly string[],
): Promise<Map<string, number>> {
  const unique = [...new Set(ticketIds)];
  const counts = new Map<string, number>();
  if (!unique.length) return counts;
  const ticketList = sql.join(
    unique.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const result = await db.execute<{ ticket_id: string; unread_count: number }>(sql`
    ${notifiedCommentsCte(userId, ticketList)}
    SELECT c.ticket_id, count(*)::int AS unread_count
    FROM ${comments} c
    LEFT JOIN ${discussionReads} r
      ON r.ticket_id = c.ticket_id AND r.user_id = ${userId}
    LEFT JOIN notified n
      ON n.ticket_id = c.ticket_id AND n.comment_id = c.id
    WHERE c.ticket_id IN (${ticketList})
      AND ${unreadCommentPredicate(userId)}
    GROUP BY c.ticket_id
  `);
  for (const row of result.rows) counts.set(row.ticket_id, row.unread_count);
  return counts;
}

// Unread count and latest unread comment ID for one authorized ticket, using the same predicate.
export async function unreadDiscussionState(
  db: Context["db"],
  userId: string,
  ticketId: string,
): Promise<{ unreadCount: number; unreadCommentId: string | null }> {
  const ticketList = sql`${ticketId}::uuid`;
  const result = await db.execute<{ unread_count: number; latest_comment_id: string | null }>(sql`
    ${notifiedCommentsCte(userId, ticketList)},
    unread AS (
      SELECT c.id, c.created_at
      FROM ${comments} c
      LEFT JOIN ${discussionReads} r
        ON r.ticket_id = c.ticket_id AND r.user_id = ${userId}
      LEFT JOIN notified n
        ON n.ticket_id = c.ticket_id AND n.comment_id = c.id
      WHERE c.ticket_id = ${ticketId}::uuid
        AND ${unreadCommentPredicate(userId)}
    )
    SELECT
      (SELECT count(*)::int FROM unread) AS unread_count,
      (SELECT id FROM unread ORDER BY created_at DESC, id DESC LIMIT 1) AS latest_comment_id
  `);
  const row = result.rows[0];
  return {
    unreadCount: row?.unread_count ?? 0,
    unreadCommentId: row?.latest_comment_id ?? null,
  };
}

// Monotonically advances the caller's discussion read position for one ticket and reconciles
// matching Inbox comment notifications for surviving comments at or before that position.
export async function markDiscussionRead(
  ctx: Context,
  ticket: typeof tickets.$inferSelect,
  throughCommentId?: string,
) {
  let readAt: string | null = null;
  let readCommentId: string | null = null;

  if (throughCommentId) {
    const [target] = await ctx.db
      .select({ id: comments.id, createdAt: exactTimestamp(comments.createdAt) })
      .from(comments)
      .where(and(eq(comments.ticketId, ticket.id), eq(comments.id, throughCommentId)))
      .limit(1);
    if (target) {
      readAt = target.createdAt;
      readCommentId = target.id;
    }
  } else {
    const [latest] = await ctx.db
      .select({ id: comments.id, createdAt: exactTimestamp(comments.createdAt) })
      .from(comments)
      .where(eq(comments.ticketId, ticket.id))
      .orderBy(desc(comments.createdAt), desc(comments.id))
      .limit(1);
    if (latest) {
      readAt = latest.createdAt;
      readCommentId = latest.id;
    }
  }

  let storedLastReadAt: Date | null = null;
  let storedLastReadCommentId: string | null = null;

  if (readAt) {
    const upserted = await ctx.db.execute<{
      last_read_at: Date | string;
      last_read_comment_id: string | null;
    }>(sql`
      INSERT INTO ${discussionReads} (
        project_id,
        ticket_id,
        user_id,
        last_read_at,
        last_read_comment_id,
        updated_at
      )
      VALUES (
        ${ticket.projectId}::uuid,
        ${ticket.id}::uuid,
        ${ctx.actor.id},
        ${readAt}::timestamptz,
        ${readCommentId}::uuid,
        now()
      )
      ON CONFLICT (ticket_id, user_id) DO UPDATE
      SET
        project_id = EXCLUDED.project_id,
        last_read_at = CASE
          WHEN (EXCLUDED.last_read_at, COALESCE(EXCLUDED.last_read_comment_id, ${minUuid}::uuid))
             > (${discussionReads}.last_read_at, COALESCE(${discussionReads}.last_read_comment_id, ${minUuid}::uuid))
            THEN EXCLUDED.last_read_at
          ELSE ${discussionReads}.last_read_at
        END,
        last_read_comment_id = CASE
          WHEN (EXCLUDED.last_read_at, COALESCE(EXCLUDED.last_read_comment_id, ${minUuid}::uuid))
             > (${discussionReads}.last_read_at, COALESCE(${discussionReads}.last_read_comment_id, ${minUuid}::uuid))
            THEN EXCLUDED.last_read_comment_id
          ELSE ${discussionReads}.last_read_comment_id
        END,
        updated_at = now()
      RETURNING last_read_at, last_read_comment_id
    `);
    const saved = upserted.rows[0];
    if (saved) {
      storedLastReadAt =
        saved.last_read_at instanceof Date ? saved.last_read_at : new Date(saved.last_read_at);
      storedLastReadCommentId = saved.last_read_comment_id;
    }

    await ctx.db.execute(sql`
      UPDATE ${notifications} n
      SET read_at = coalesce(n.read_at, now())
      FROM ${events} e
      JOIN ${comments} c
        ON c.ticket_id = e.ticket_id
       AND e.data->>'commentId' ~ ${uuidPattern}
       AND c.id = (e.data->>'commentId')::uuid
      WHERE n.event_id = e.id
        AND n.user_id = ${ctx.actor.id}
        AND n.inbox = true
        AND n.read_at IS NULL
        AND n.dismissed_at IS NULL
        AND e.ticket_id = ${ticket.id}::uuid
        AND e.type IN ('comment.created', 'comment.updated')
        AND (c.created_at, c.id) <= (${readAt}::timestamptz, ${readCommentId ?? maxUuid}::uuid)
    `);
  } else {
    const [existing] = await ctx.db
      .select({
        lastReadAt: discussionReads.lastReadAt,
        lastReadCommentId: discussionReads.lastReadCommentId,
      })
      .from(discussionReads)
      .where(and(eq(discussionReads.ticketId, ticket.id), eq(discussionReads.userId, ctx.actor.id)))
      .limit(1);
    storedLastReadAt = existing?.lastReadAt ?? null;
    storedLastReadCommentId = existing?.lastReadCommentId ?? null;
  }

  const remaining =
    (await unreadCommentCounts(ctx.db, ctx.actor.id, [ticket.id])).get(ticket.id) ?? 0;
  return {
    ok: true as const,
    unreadCommentCount: remaining,
    lastReadAt: storedLastReadAt,
    lastReadCommentId: storedLastReadCommentId,
  };
}

export interface CommentWindowInput {
  limit: number;
  offset: number;
  aroundCommentId?: string | undefined;
  beforeCommentId?: string | undefined;
  afterCommentId?: string | undefined;
  aroundUnread?: boolean | undefined;
}

interface CommentSource<Row extends { id: string }> {
  countAll: () => Promise<number>;
  findAnchor: (commentId: string) => Promise<{ id: string; createdAt: string } | undefined>;
  countBefore: (createdAt: string, id: string) => Promise<number>;
  pageOffset: (offset: number, limit: number) => Promise<Row[]>;
  pageBefore: (createdAt: string, id: string, limit: number) => Promise<Row[]>;
  pageAfter: (createdAt: string, id: string, limit: number) => Promise<Row[]>;
}

async function commentWindowPage<Row extends { id: string }>(
  source: CommentSource<Row>,
  input: CommentWindowInput,
  unread?: { unreadCount: number; unreadCommentId: string | null },
) {
  const total = await source.countAll();
  const unreadMeta = unread
    ? { unreadCommentId: unread.unreadCommentId, unreadCount: unread.unreadCount }
    : {};
  if (total === 0) {
    return {
      items: [] as Row[],
      total: 0,
      offset: 0,
      hasPrevious: false,
      hasNext: false,
      ...(input.aroundCommentId ? { targetFound: false } : {}),
      ...unreadMeta,
    };
  }

  const pageAtOffset = async (offset: number, extra: { targetFound?: boolean } = {}) => {
    const items = await source.pageOffset(offset, input.limit);
    return {
      items,
      total,
      offset,
      hasPrevious: offset > 0,
      hasNext: offset + items.length < total,
      ...extra,
      ...unreadMeta,
    };
  };

  const around = async (targetId: string, markFound: boolean) => {
    const anchor = await source.findAnchor(targetId);
    if (!anchor) return pageAtOffset(input.offset, markFound ? { targetFound: false } : {});
    const rank = await source.countBefore(anchor.createdAt, anchor.id);
    const maxOffset = Math.max(0, total - input.limit);
    const windowOffset = Math.min(maxOffset, Math.max(0, rank - Math.floor(input.limit / 2)));
    return pageAtOffset(windowOffset, markFound ? { targetFound: true } : {});
  };

  // Explicit anchor wins over unread or offset navigation.
  if (input.aroundCommentId) return around(input.aroundCommentId, true);

  if (input.beforeCommentId) {
    const anchor = await source.findAnchor(input.beforeCommentId);
    if (!anchor) return pageAtOffset(input.offset);
    const items = (await source.pageBefore(anchor.createdAt, anchor.id, input.limit)).toReversed();
    const first = items[0];
    if (!first) return pageAtOffset(0);
    const firstRow = await source.findAnchor(first.id);
    const windowOffset = firstRow ? await source.countBefore(firstRow.createdAt, firstRow.id) : 0;
    return {
      items,
      total,
      offset: windowOffset,
      hasPrevious: windowOffset > 0,
      hasNext: windowOffset + items.length < total,
      ...unreadMeta,
    };
  }

  if (input.afterCommentId) {
    const anchor = await source.findAnchor(input.afterCommentId);
    if (!anchor) return pageAtOffset(input.offset);
    const items = await source.pageAfter(anchor.createdAt, anchor.id, input.limit);
    const first = items[0];
    if (!first) return pageAtOffset(Math.max(0, total - input.limit));
    const firstRow = await source.findAnchor(first.id);
    const windowOffset = firstRow ? await source.countBefore(firstRow.createdAt, firstRow.id) : 0;
    return {
      items,
      total,
      offset: windowOffset,
      hasPrevious: windowOffset > 0,
      hasNext: windowOffset + items.length < total,
      ...unreadMeta,
    };
  }

  if (input.aroundUnread && unread?.unreadCommentId) return around(unread.unreadCommentId, false);

  return pageAtOffset(input.offset);
}

export async function listTicketCommentWindow(
  db: Context["db"],
  userId: string,
  ticketId: string,
  input: CommentWindowInput,
) {
  const scopeWhere = eq(comments.ticketId, ticketId);
  const unread = await unreadDiscussionState(db, userId, ticketId);
  return commentWindowPage(
    {
      countAll: async () =>
        one(await db.select({ count: count() }).from(comments).where(scopeWhere)).count,
      findAnchor: async (commentId) =>
        (
          await db
            .select({ id: comments.id, createdAt: exactTimestamp(comments.createdAt) })
            .from(comments)
            .where(and(scopeWhere, eq(comments.id, commentId)))
            .limit(1)
        )[0],
      countBefore: async (createdAt, id) =>
        one(
          await db
            .select({ count: count() })
            .from(comments)
            .where(
              and(
                scopeWhere,
                sql`(${comments.createdAt}, ${comments.id}) < (${createdAt}::timestamptz, ${id}::uuid)`,
              ),
            ),
        ).count,
      pageOffset: (offset, limit) =>
        db
          .select()
          .from(comments)
          .where(scopeWhere)
          .orderBy(asc(comments.createdAt), asc(comments.id))
          .limit(limit)
          .offset(offset),
      pageBefore: (createdAt, id, limit) =>
        db
          .select()
          .from(comments)
          .where(
            and(
              scopeWhere,
              sql`(${comments.createdAt}, ${comments.id}) < (${createdAt}::timestamptz, ${id}::uuid)`,
            ),
          )
          .orderBy(desc(comments.createdAt), desc(comments.id))
          .limit(limit),
      pageAfter: (createdAt, id, limit) =>
        db
          .select()
          .from(comments)
          .where(
            and(
              scopeWhere,
              sql`(${comments.createdAt}, ${comments.id}) > (${createdAt}::timestamptz, ${id}::uuid)`,
            ),
          )
          .orderBy(asc(comments.createdAt), asc(comments.id))
          .limit(limit),
    },
    input,
    unread,
  );
}

export async function listEpicCommentWindow(
  db: Context["db"],
  workspaceId: string,
  epicId: string,
  input: CommentWindowInput,
) {
  const scopeWhere = and(
    eq(epicComments.workspaceId, workspaceId),
    eq(epicComments.epicId, epicId),
  );
  return commentWindowPage(
    {
      countAll: () => db.$count(epicComments, scopeWhere),
      findAnchor: async (commentId) =>
        (
          await db
            .select({ id: epicComments.id, createdAt: exactTimestamp(epicComments.createdAt) })
            .from(epicComments)
            .where(and(scopeWhere, eq(epicComments.id, commentId)))
            .limit(1)
        )[0],
      countBefore: async (createdAt, id) =>
        one(
          await db
            .select({ count: count() })
            .from(epicComments)
            .where(
              and(
                scopeWhere,
                sql`(${epicComments.createdAt}, ${epicComments.id}) < (${createdAt}::timestamptz, ${id}::uuid)`,
              ),
            ),
        ).count,
      pageOffset: (offset, limit) =>
        db
          .select()
          .from(epicComments)
          .where(scopeWhere)
          .orderBy(asc(epicComments.createdAt), asc(epicComments.id))
          .limit(limit)
          .offset(offset),
      pageBefore: (createdAt, id, limit) =>
        db
          .select()
          .from(epicComments)
          .where(
            and(
              scopeWhere,
              sql`(${epicComments.createdAt}, ${epicComments.id}) < (${createdAt}::timestamptz, ${id}::uuid)`,
            ),
          )
          .orderBy(desc(epicComments.createdAt), desc(epicComments.id))
          .limit(limit),
      pageAfter: (createdAt, id, limit) =>
        db
          .select()
          .from(epicComments)
          .where(
            and(
              scopeWhere,
              sql`(${epicComments.createdAt}, ${epicComments.id}) > (${createdAt}::timestamptz, ${id}::uuid)`,
            ),
          )
          .orderBy(asc(epicComments.createdAt), asc(epicComments.id))
          .limit(limit),
    },
    input,
  );
}
