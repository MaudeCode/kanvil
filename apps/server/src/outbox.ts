import {
  channelRouteAllows,
  closedStates,
  destinationEventKeys,
  eventSchema,
  formatEvent,
  hasAdminRole,
  remoteKinds,
  type DeliverySettings,
} from "@kanvil/contracts";
import {
  emptyOutboxStatus,
  outboxChannelKinds,
  type OutboxStatus,
} from "@kanvil/contracts/instance";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { projectRoleSQL } from "./project-access.ts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Expo, type ExpoPushTicket, type ExpoPushReceipt } from "expo-server-sdk";
import { session, user } from "./auth-schema.ts";
import {
  deliveries,
  events,
  notificationChannels,
  notificationPreferences,
  notifications,
  projectDestinations,
  projects,
  pushDevices,
  repositoryConnections,
  resources,
  subscriptions,
  tickets,
} from "./schema.ts";
import { json, ticketUrl, type Context } from "./domain.ts";
import { sendIssueSync } from "./issue-sync.ts";
import { readSettings } from "./delivery-operations.ts";
import { driverFor, readRepositorySettings } from "./repository-operations.ts";
import { createHttpSender, createMailSender, DeliveryError } from "./adapters/outbound.ts";
import type {
  MailMessage,
  OutboundRequest,
  OutboundSenders,
  RepositoryDrivers,
} from "./adapters/ports.ts";
import type { Database } from "./database.ts";
import type { Config } from "./config.ts";
import type { Sealer } from "./sealing.ts";

const delay = (attempt: number) => Math.min(60_000 * 2 ** attempt, 3_600_000);
const eventActor = alias(user, "event_actor");
export type Job = typeof deliveries.$inferSelect;
// Whether the administrator a repository connection acts as can still write to its project.
export const connectionWriter = sql<boolean>`coalesce((SELECT true FROM "user" cu
  WHERE cu.id = ${repositoryConnections.createdBy} AND NOT coalesce(cu.banned, false)
  AND ('admin' = any(string_to_array(cu.role, ','))
    OR ${projectRoleSQL(repositoryConnections.createdBy, repositoryConnections.projectId)} IN ('writer', 'admin'))), false)`;
type Row = NonNullable<Awaited<ReturnType<typeof load>>>;

// Everything one send needs, read fresh so access, routing, and pauses apply at send time.
async function load(database: Database, id: string, leaseToken?: string | null) {
  return (
    await database.db
      .select({
        job: deliveries,
        device: pushDevices,
        session: session,
        channel: notificationChannels,
        destination: projectDestinations,
        connection: repositoryConnections,
        notification: notifications,
        event: events,
        project: { id: projects.id, key: projects.key, name: projects.name },
        workspaceId: projects.workspaceId,
        projectArchivedAt: projects.archivedAt,
        // Whether the link a repository comment announces is still on its ticket.
        linkLive: sql<boolean>`exists (SELECT 1 FROM ${resources} r
          WHERE r.id::text = ${events.data}->>'resourceId' AND r.ticket_id = ${tickets.id})`,
        account: user,
        preference: notificationPreferences,
        projectRole: projectRoleSQL(user.id, notifications.projectId),
        connectionWriter,
        subscription: subscriptions,
        actorName: eventActor.name,
        ticket: {
          id: tickets.id,
          dueAt: tickets.dueAt,
          status: tickets.status,
          archived: tickets.archived,
        },
      })
      .from(deliveries)
      .leftJoin(pushDevices, eq(pushDevices.id, deliveries.deviceId))
      .leftJoin(session, eq(session.id, pushDevices.sessionId))
      .leftJoin(notificationChannels, eq(notificationChannels.id, deliveries.channelId))
      .leftJoin(projectDestinations, eq(projectDestinations.id, deliveries.destinationId))
      .leftJoin(repositoryConnections, eq(repositoryConnections.id, deliveries.connectionId))
      .leftJoin(notifications, eq(notifications.id, deliveries.notificationId))
      .leftJoin(
        events,
        eq(events.id, sql`coalesce(${notifications.eventId}, ${deliveries.eventId})`),
      )
      .leftJoin(projects, eq(projects.id, events.projectId))
      // A ticket that moved away is no longer the subject of its old project's events.
      .leftJoin(
        tickets,
        and(eq(tickets.id, events.ticketId), eq(tickets.projectId, events.projectId)),
      )
      .leftJoin(
        user,
        eq(user.id, sql`coalesce(${pushDevices.userId}, ${notificationChannels.userId})`),
      )
      .leftJoin(notificationPreferences, eq(notificationPreferences.userId, user.id))
      .leftJoin(
        subscriptions,
        and(eq(subscriptions.ticketId, events.ticketId), eq(subscriptions.userId, user.id)),
      )
      .leftJoin(eventActor, eq(eventActor.id, events.actorId))
      .where(
        and(
          eq(deliveries.id, id),
          isNull(deliveries.finishedAt),
          ...(leaseToken ? [eq(deliveries.leaseToken, leaseToken)] : []),
        ),
      )
  )[0];
}
// Why a queued personal notification must not be sent now, or null when it may be.
function notificationSkip(row: Row, ownerId: string | undefined, now: Date): string | null {
  const { notification, account, event, ticket } = row;
  if (!notification || !account || !event) return "access_revoked";
  if (
    ownerId !== notification.userId ||
    account.banned ||
    // A mention reaches its member without a subscription; anything else needs one.
    (!row.subscription && ticket !== null && notification.category !== "mention") ||
    (!row.projectRole && !hasAdminRole(account.role))
  )
    return "access_revoked";
  if (row.preference?.categories[notification.category] === false) return "category_disabled";
  // A reminder is stale once its ticket closes, it or its project is archived, it is deleted, or
  // its due date moves.
  if (
    (event.type === "ticket.due_soon" || event.type === "ticket.overdue") &&
    (!ticket ||
      ticket.archived ||
      row.projectArchivedAt ||
      closedStates.some((state) => state === ticket.status) ||
      ticket.dueAt?.getTime() !== new Date(String(event.data.dueAt)).getTime())
  )
    return "reminder_stale";
  if (notification.createdAt.getTime() < now.getTime() - 86_400_000) return "expired";
  return null;
}
function skipReason(row: Row, config: Config, now: Date): string | null {
  const { job, device, channel, destination, connection, event } = row;
  // Turning push off stops sends to devices that registered while it was on.
  if (device && !config.KANVIL_PUSH_ENABLED) return "push_disabled";
  if (device)
    return !row.session || row.session.expiresAt <= now || !row.preference?.push
      ? "access_revoked"
      : notificationSkip(row, device.userId, now);
  if (channel) {
    if (!job.notificationId) return null;
    if (channel.paused) return "paused";
    const skip = notificationSkip(row, channel.userId, now);
    if (skip) return skip;
    return event &&
      channelRouteAllows(channel.routes, row.workspaceId ?? undefined, event.projectId)
      ? null
      : "route_disabled";
  }
  // A connection's access check always runs; its link comments follow the current preferences.
  if (connection) {
    if (!job.eventId) return null;
    if (connection.paused) return "paused";
    if (!connection.commentOnLink) return "comments_disabled";
    // Comments act for the connecting administrator, so they stop with that person's write access.
    if (!row.connectionWriter || event?.projectId !== connection.projectId) return "access_revoked";
    // A ticket that moved or was deleted, or a removed link, has nothing left to point at.
    if (!row.ticket || !row.linkLive) return "link_removed";
    return row.projectArchivedAt ? "project_archived" : null;
  }
  if (!destination) return "access_revoked";
  if (!job.eventId) return null;
  if (destination.paused) return "paused";
  if (!event || event.projectId !== destination.projectId) return "access_revoked";
  if (!destinationEventKeys(event).some((key) => destination.events.includes(key)))
    return "event_disabled";
  return event.createdAt.getTime() < now.getTime() - 86_400_000 ? "expired" : null;
}

type Message = { title: string; text: string; url: string };
function compose(config: Config, row: Row): Message {
  const { event } = row;
  if (!event)
    return {
      title: "Kanvil test",
      text: "Kanvil can deliver notifications here.",
      url: config.KANVIL_URL,
    };
  const key = typeof event.data.key === "string" ? event.data.key : "",
    title = typeof event.data.title === "string" ? event.data.title : "";
  const label = formatEvent(eventSchema.parse(json(event)));
  return {
    title: `${key} ${title}`.trim() || row.project?.name || "Kanvil",
    text:
      row.notification?.category === "mention"
        ? `${row.actorName ?? "Someone"} mentioned you in a comment`
        : row.actorName
          ? `${label} by ${row.actorName}`
          : label,
    url: event.ticketId
      ? ticketUrl(config.KANVIL_URL, event.projectId, event.ticketId)
      : new URL(`/projects/${event.projectId}`, config.KANVIL_URL).href,
  };
}
// Chat formats render mentions; a zero-width space keeps ticket text from pinging anyone.
export const quiet = (value: string) => value.replaceAll("@", "@​");
const markdownText = (value: string) => quiet(value).replaceAll(/[[\]\\]/g, "\\$&");
const slackText = (value: string) =>
  quiet(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const post = (url: string, body: unknown, headers?: Record<string, string>): OutboundRequest => ({
  url,
  body: JSON.stringify(body),
  headers,
});
// The request or message for one target kind. Webhooks carry the event and an HMAC signature.
export function outbound(
  settings: DeliverySettings,
  message: Message,
  row: { deliveryId: string; event: Row["event"]; project: Row["project"] },
  now = new Date(),
): { mail: MailMessage } | { http: OutboundRequest } {
  const line = `${message.title}: ${message.text}`;
  switch (settings.kind) {
    case "email":
      return {
        mail: {
          to: settings.address,
          subject: message.title,
          text: `${message.text}\n\n${message.url}`,
        },
      };
    case "ntfy":
      return {
        http: post(
          settings.server,
          {
            topic: settings.topic,
            title: message.title,
            message: message.text,
            click: message.url,
          },
          settings.token ? { Authorization: `Bearer ${settings.token}` } : undefined,
        ),
      };
    case "gotify":
      return {
        http: post(
          new URL(
            "message",
            settings.server.endsWith("/") ? settings.server : `${settings.server}/`,
          ).href,
          {
            title: message.title,
            message: `${message.text}\n${message.url}`,
            priority: 5,
            extras: { "client::notification": { click: { url: message.url } } },
          },
          { "X-Gotify-Key": settings.token },
        ),
      };
    case "webhook": {
      const body = JSON.stringify({
        id: row.deliveryId,
        type: row.event?.type ?? "test",
        title: message.title,
        text: message.text,
        url: message.url,
        project: row.project,
        event: row.event ? json(row.event) : null,
      });
      const timestamp = String(Math.floor(now.getTime() / 1000));
      const headers: Record<string, string> = {
        "Kanvil-Delivery": row.deliveryId,
        "Kanvil-Event": row.event?.type ?? "test",
        "Kanvil-Timestamp": timestamp,
      };
      if (settings.secret)
        headers["Kanvil-Signature"] =
          `v1=${createHmac("sha256", settings.secret).update(`${timestamp}.${body}`).digest("hex")}`;
      return { http: { url: settings.url, body, headers } };
    }
    case "slack":
      return { http: post(settings.url, { text: `${slackText(line)} <${message.url}|Open>` }) };
    case "discord":
      return {
        http: post(settings.url, {
          content: `${quiet(line)}\n${message.url}`,
          allowed_mentions: { parse: [] },
        }),
      };
    case "mattermost":
      return {
        http: post(settings.url, {
          text: `${quiet(line)} ${message.url}`,
          ...(settings.channel && { channel: settings.channel }),
        }),
      };
    default:
      return {
        http: post(`https://api.telegram.org/bot${settings.token}/sendMessage`, {
          chat_id: settings.chatId,
          ...(settings.topicId && { message_thread_id: settings.topicId }),
          text: `${quiet(line)}\n${message.url}`,
          link_preview_options: { is_disabled: true },
        }),
      };
  }
}

export const defaultOutboxLeaseMs = 60_000;
export const defaultOutboxConcurrency = 8;
export const defaultOutboxPerDestinationConcurrency = 2;
export const defaultOutboxBatchSize = 100;

export interface DeliverOptions {
  workerId?: string;
  now?: () => Date;
  leaseMs?: number;
  maxConcurrent?: number;
  maxPerDestination?: number;
  batchSize?: number;
  signal?: AbortSignal;
}

const claimedRowSchema = z.object({
  id: z.string(),
  lease_token: z.string(),
  recovered: z.boolean(),
});

// Claims up to `limit` eligible jobs in one short transaction without holding any lock during I/O.
// Same-destination and same-issue-link jobs run one at a time in FIFO order; independent lanes run
// concurrently up to the global and per-destination bounds.
async function claimDeliveries(
  database: Database,
  {
    workerId,
    now,
    leaseMs,
    limit,
    maxConcurrent,
    maxPerDestination,
  }: {
    workerId: string;
    now: Date;
    leaseMs: number;
    limit: number;
    maxConcurrent: number;
    maxPerDestination: number;
  },
) {
  if (limit <= 0) return [];
  const nowIso = now.toISOString();
  const leasedUntilIso = new Date(now.getTime() + leaseMs).toISOString();
  return database.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(7361082)`);
    const result = await tx.execute(sql`
      WITH active AS (
        SELECT
          CASE
            WHEN issue_link_id IS NOT NULL THEN 'issue_link:' || issue_link_id::text
            WHEN destination_id IS NOT NULL THEN 'destination:' || destination_id::text
            WHEN channel_id IS NOT NULL THEN 'channel:' || channel_id::text
            WHEN device_id IS NOT NULL THEN 'device:' || device_id::text
            ELSE 'connection:' || connection_id::text
          END AS lane_key,
          CASE
            WHEN destination_id IS NOT NULL THEN 'destination:' || destination_id::text
            WHEN channel_id IS NOT NULL THEN 'channel:' || channel_id::text
            WHEN device_id IS NOT NULL THEN 'device:' || device_id::text
            ELSE 'connection:' || connection_id::text
          END AS dest_key
        FROM deliveries
        WHERE finished_at IS NULL
          AND leased_until IS NOT NULL
          AND leased_until > ${nowIso}::timestamptz
      ),
      active_global AS (
        SELECT count(*)::int AS total FROM active
      ),
      active_dest AS (
        SELECT dest_key, count(*)::int AS total
        FROM active
        GROUP BY dest_key
      ),
      candidates AS (
        SELECT
          d.id,
          d.available_at,
          d.created_at,
          d.event_id,
          (d.leased_until IS NOT NULL) AS recovered,
          CASE
            WHEN d.issue_link_id IS NOT NULL THEN 'issue_link:' || d.issue_link_id::text
            WHEN d.destination_id IS NOT NULL THEN 'destination:' || d.destination_id::text
            WHEN d.channel_id IS NOT NULL THEN 'channel:' || d.channel_id::text
            WHEN d.device_id IS NOT NULL THEN 'device:' || d.device_id::text
            ELSE 'connection:' || d.connection_id::text
          END AS lane_key,
          CASE
            WHEN d.destination_id IS NOT NULL THEN 'destination:' || d.destination_id::text
            WHEN d.channel_id IS NOT NULL THEN 'channel:' || d.channel_id::text
            WHEN d.device_id IS NOT NULL THEN 'device:' || d.device_id::text
            ELSE 'connection:' || d.connection_id::text
          END AS dest_key
        FROM deliveries d
        WHERE d.finished_at IS NULL
          AND d.available_at <= ${nowIso}::timestamptz
          AND (d.leased_until IS NULL OR d.leased_until <= ${nowIso}::timestamptz)
      ),
      per_lane AS (
        SELECT DISTINCT ON (c.lane_key)
          c.id,
          c.available_at,
          c.created_at,
          c.event_id,
          c.recovered,
          c.dest_key
        FROM candidates c
        WHERE NOT EXISTS (SELECT 1 FROM active a WHERE a.lane_key = c.lane_key)
        ORDER BY c.lane_key, c.available_at ASC, c.created_at ASC, c.event_id ASC NULLS FIRST, c.id ASC
      ),
      per_dest AS (
        SELECT
          p.id,
          p.available_at,
          p.created_at,
          p.event_id,
          p.recovered,
          row_number() OVER (
            PARTITION BY p.dest_key
            ORDER BY p.available_at ASC, p.created_at ASC, p.event_id ASC NULLS FIRST, p.id ASC
          ) + COALESCE(ad.total, 0) AS dest_rank
        FROM per_lane p
        LEFT JOIN active_dest ad ON ad.dest_key = p.dest_key
      ),
      ranked AS (
        SELECT
          pd.id,
          pd.recovered,
          row_number() OVER (
            ORDER BY pd.available_at ASC, pd.created_at ASC, pd.event_id ASC NULLS FIRST, pd.id ASC
          ) AS global_rank
        FROM per_dest pd
        WHERE pd.dest_rank <= ${maxPerDestination}
      ),
      selected AS (
        SELECT r.id, r.recovered
        FROM ranked r, active_global ag
        WHERE r.global_rank <= GREATEST(0, LEAST(${limit}, ${maxConcurrent} - ag.total))
      )
      UPDATE deliveries d
      SET
        lease_token = gen_random_uuid(),
        leased_by = ${workerId},
        leased_until = ${leasedUntilIso}::timestamptz,
        attempts = CASE WHEN s.recovered AND d.receipt_id IS NULL THEN d.attempts + 1 ELSE d.attempts END
      FROM selected s
      WHERE d.id = s.id
        AND d.finished_at IS NULL
        AND d.available_at <= ${nowIso}::timestamptz
        AND (d.leased_until IS NULL OR d.leased_until <= ${nowIso}::timestamptz)
      RETURNING d.id, d.lease_token, s.recovered
    `);
    return z.array(claimedRowSchema).parse(result.rows);
  });
}

function waitAny(tasks: Set<Promise<void>>, signal?: AbortSignal): Promise<void> {
  if (!tasks.size) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", settle);
      resolve();
    };
    signal?.addEventListener("abort", settle, { once: true });
    for (const task of tasks) void task.then(settle, settle);
  });
}

// The database outbox survives restarts. Each worker claims eligible rows in short transactions
// with recoverable leases and executes unrelated channels concurrently within bounded limits. A
// crash after sending may repeat an at-least-once delivery after its lease expires, so webhooks
// carry the delivery ID for receivers to deduplicate; late completions are fenced by lease token.
export async function deliverBatch(
  database: Database,
  config: Config,
  senders: OutboundSenders,
  secrets: Sealer,
  repositories: RepositoryDrivers,
  options: DeliverOptions = {},
): Promise<{ processed: number; more: boolean }> {
  const workerId = options.workerId ?? crypto.randomUUID(),
    clock = options.now ?? (() => new Date()),
    leaseMs = Math.max(1, options.leaseMs ?? defaultOutboxLeaseMs),
    maxConcurrent = Math.max(1, options.maxConcurrent ?? defaultOutboxConcurrency),
    maxPerDestination = Math.max(
      1,
      options.maxPerDestination ?? defaultOutboxPerDestinationConcurrency,
    ),
    batchSize = Math.max(1, options.batchSize ?? defaultOutboxBatchSize),
    signal = options.signal;
  const inFlight = new Set<Promise<void>>();
  let claimedTotal = 0;
  let completed = 0;
  let failure: unknown;

  const runClaimed = async (claimed: { id: string; lease_token: string; recovered: boolean }) => {
    const row = await load(database, claimed.id, claimed.lease_token);
    if (!row) return;
    if (row.job.issueLinkId) {
      await sendIssueSync(database, senders, secrets, repositories, row.job, row.event, {
        now: clock,
        recovered: claimed.recovered,
        signal,
      });
      return;
    }
    if (signal?.aborted) {
      if (!claimed.recovered) await releaseLease(database.db, row.job);
      return;
    }
    const skip = skipReason(row, config, clock());
    if (skip) {
      await finish(database.db, row.job, skip, clock());
      return;
    }
    if (claimed.recovered && !row.job.receiptId && row.job.attempts >= 5) {
      await database.db.transaction(async (tx) => {
        await lockDeliveryTarget(tx, row.job);
        const at = clock();
        if (await finish(tx, row.job, "lease_expired", at))
          await recordHealth(tx, row.job, "lease_expired", at);
      });
      return;
    }
    if (row.device) await sendPush(database, config, senders, row, clock, signal);
    else await send(database, config, senders, secrets, repositories, row, clock, signal);
  };

  for (;;) {
    if (signal?.aborted) break;
    const slots = Math.min(maxConcurrent - inFlight.size, batchSize - claimedTotal);
    if (slots > 0) {
      const beforeClaim = completed;
      const claimed = await claimDeliveries(database, {
        workerId,
        now: clock(),
        leaseMs,
        limit: slots,
        maxConcurrent,
        maxPerDestination,
      });
      if (signal?.aborted) {
        await Promise.all(
          claimed
            .filter((item) => !item.recovered)
            .map((item) => releaseClaimedLease(database.db, item.id, item.lease_token)),
        );
        break;
      }
      claimedTotal += claimed.length;
      for (const item of claimed) {
        const task = runClaimed(item)
          .catch((error) => {
            if (!signal?.aborted && failure === undefined) failure = error;
          })
          .finally(() => {
            inFlight.delete(task);
            completed++;
          });
        inFlight.add(task);
      }
      if (completed !== beforeClaim && inFlight.size < maxConcurrent && claimedTotal < batchSize)
        continue;
    }
    if (!inFlight.size) break;
    await waitAny(inFlight, signal);
  }
  if (failure !== undefined) throw failure;
  return { processed: claimedTotal, more: !signal?.aborted && claimedTotal >= batchSize };
}

const outboxStatusRowSchema = z.object({
  channel: z.enum(outboxChannelKinds),
  pending: z.number().int().nonnegative(),
  due: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  oldest_created_at: z.union([z.date(), z.string()]).nullable(),
  oldest_due_at: z.union([z.date(), z.string()]).nullable(),
});

const ageMs = (value: Date | string | null, nowMs: number) => {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, Math.floor(nowMs - time)) : null;
};

// Aggregate outbox queue depth, pending age, and delivery lag by channel. Contains no ticket
// content, identifiers, or destination settings.
export async function outboxStatus(database: Database, now = new Date()): Promise<OutboxStatus> {
  const nowIso = now.toISOString(),
    nowMs = now.getTime();
  const result = await database.db.execute(sql`
    SELECT
      CASE
        WHEN d.device_id IS NOT NULL THEN 'push'
        WHEN d.connection_id IS NOT NULL THEN 'sync'
        WHEN nc.kind = 'email' THEN 'email'
        ELSE 'webhook'
      END AS channel,
      count(*)::int AS pending,
      count(*) FILTER (WHERE d.available_at <= ${nowIso}::timestamptz)::int AS due,
      count(*) FILTER (
        WHERE d.leased_until IS NOT NULL AND d.leased_until > ${nowIso}::timestamptz
      )::int AS active,
      min(d.created_at) AS oldest_created_at,
      min(d.available_at) FILTER (WHERE d.available_at <= ${nowIso}::timestamptz) AS oldest_due_at
    FROM deliveries d
    LEFT JOIN notification_channels nc ON nc.id = d.channel_id
    WHERE d.finished_at IS NULL
    GROUP BY 1
  `);
  const summary = emptyOutboxStatus();
  for (const row of z.array(outboxStatusRowSchema).parse(result.rows)) {
    const oldestPendingAgeMs = ageMs(row.oldest_created_at, nowMs),
      deliveryLagMs = ageMs(row.oldest_due_at, nowMs);
    summary.channels[row.channel] = {
      pending: row.pending,
      due: row.due,
      active: row.active,
      oldestPendingAgeMs,
      deliveryLagMs,
    };
    summary.pending += row.pending;
    summary.due += row.due;
    summary.active += row.active;
    if (oldestPendingAgeMs !== null)
      summary.oldestPendingAgeMs =
        summary.oldestPendingAgeMs === null
          ? oldestPendingAgeMs
          : Math.max(summary.oldestPendingAgeMs, oldestPendingAgeMs);
    if (deliveryLagMs !== null)
      summary.deliveryLagMs =
        summary.deliveryLagMs === null
          ? deliveryLagMs
          : Math.max(summary.deliveryLagMs, deliveryLagMs);
  }
  return summary;
}

const clearedLease = { leaseToken: null, leasedBy: null, leasedUntil: null };
const ownedJob = (job: Job) =>
  job.leaseToken
    ? and(
        eq(deliveries.id, job.id),
        isNull(deliveries.finishedAt),
        eq(deliveries.leaseToken, job.leaseToken),
      )
    : and(eq(deliveries.id, job.id), isNull(deliveries.finishedAt));

export async function finish(
  db: Context["db"],
  job: Job,
  error: string | null,
  now = new Date(),
): Promise<boolean> {
  const updated = await db
    .update(deliveries)
    .set({ finishedAt: now, error, ...clearedLease })
    .where(ownedJob(job))
    .returning({ id: deliveries.id });
  return updated.length > 0;
}

// Five attempts with exponential backoff; Expo receipts are polled without using attempts up.
export async function retry(
  db: Context["db"],
  job: Job,
  error: string,
  now = new Date(),
): Promise<boolean> {
  const updated = await db
    .update(deliveries)
    .set({
      attempts: job.attempts + 1,
      error,
      availableAt: new Date(now.getTime() + (job.receiptId ? 900_000 : delay(job.attempts))),
      finishedAt: job.attempts >= 4 && error !== "receipt_pending" ? now : null,
      ...clearedLease,
    })
    .where(ownedJob(job))
    .returning({ id: deliveries.id });
  return updated.length > 0;
}

async function releaseClaimedLease(
  db: Context["db"],
  id: string,
  leaseToken: string,
): Promise<boolean> {
  const updated = await db
    .update(deliveries)
    .set(clearedLease)
    .where(
      and(
        eq(deliveries.id, id),
        isNull(deliveries.finishedAt),
        eq(deliveries.leaseToken, leaseToken),
      ),
    )
    .returning({ id: deliveries.id });
  return updated.length > 0;
}

export async function releaseLease(db: Context["db"], job: Job): Promise<boolean> {
  if (!job.leaseToken) return false;
  return releaseClaimedLease(db, job.id, job.leaseToken);
}

// Locks the delivery's parent target before updating the delivery row so completion uses the same
// lock order as target deletion cascading to deliveries.
export async function lockDeliveryTarget(db: Context["db"], job: Job) {
  if (job.channelId)
    await db
      .select({ id: notificationChannels.id })
      .from(notificationChannels)
      .where(eq(notificationChannels.id, job.channelId))
      .for("no key update");
  else if (job.destinationId)
    await db
      .select({ id: projectDestinations.id })
      .from(projectDestinations)
      .where(eq(projectDestinations.id, job.destinationId))
      .for("no key update");
  else if (job.connectionId)
    await db
      .select({ id: repositoryConnections.id })
      .from(repositoryConnections)
      .where(eq(repositoryConnections.id, job.connectionId))
      .for("no key update");
  else if (job.deviceId)
    await db
      .select({ id: pushDevices.id })
      .from(pushDevices)
      .where(eq(pushDevices.id, job.deviceId))
      .for("update");
}

// The latest attempt's outcome, shown as the channel's or destination's health.
export async function recordHealth(
  db: Context["db"],
  job: Job,
  error: string | null,
  now = new Date(),
) {
  const values = { lastAttemptAt: now, lastError: error, ...(error ? {} : { lastSuccessAt: now }) };
  if (job.channelId)
    await db
      .update(notificationChannels)
      .set(values)
      .where(eq(notificationChannels.id, job.channelId));
  if (job.destinationId)
    await db
      .update(projectDestinations)
      .set(values)
      .where(eq(projectDestinations.id, job.destinationId));
  if (job.connectionId)
    await db
      .update(repositoryConnections)
      .set(values)
      .where(eq(repositoryConnections.id, job.connectionId));
}
// A connection's access check, or its comment linking an issue or pull request to the ticket.
function repositoryRequest(
  config: Config,
  secrets: Sealer,
  repositories: RepositoryDrivers,
  row: Row & { connection: NonNullable<Row["connection"]> },
): OutboundRequest {
  const { connection, event } = row,
    { token } = readRepositorySettings(secrets, connection.settings),
    driver = driverFor(repositories, connection);
  if (!event) return driver.access(connection, token);
  const remote = z
    .object({ kind: z.enum(remoteKinds), number: z.number().int().positive() })
    .safeParse(event.data.remote);
  if (!remote.success) throw new DeliveryError("invalid_event", false);
  const message = compose(config, row);
  return driver.comment(
    connection,
    token,
    remote.data,
    `Linked to [${markdownText(message.title)}](${message.url}) in Kanvil.`,
  );
}
async function send(
  database: Database,
  config: Config,
  senders: OutboundSenders,
  secrets: Sealer,
  repositories: RepositoryDrivers,
  row: Row,
  clock: () => Date,
  signal?: AbortSignal,
) {
  const { connection } = row,
    target = row.channel ?? row.destination;
  let failure: DeliveryError | undefined;
  try {
    let request: ReturnType<typeof outbound>;
    if (connection)
      request = { http: repositoryRequest(config, secrets, repositories, { ...row, connection }) };
    else if (target)
      request = outbound(
        readSettings({ secrets }, target.settings),
        compose(config, row),
        {
          deliveryId: row.job.id,
          event: row.event,
          project: row.project,
        },
        clock(),
      );
    else return;
    if ("mail" in request) {
      if (!senders.mail) throw new DeliveryError("email_unavailable", false);
      await senders.mail(request.mail);
    } else {
      const { status } = await senders.http({ ...request.http, signal });
      if (status >= 300 && status < 400) throw new DeliveryError("redirect_blocked", false);
      if (status >= 400)
        throw new DeliveryError(
          `http_${status}`,
          status === 408 || status === 429 || status >= 500,
        );
    }
  } catch (error) {
    if (signal?.aborted) return;
    failure = error instanceof DeliveryError ? error : new DeliveryError("delivery_failed", true);
  }
  if (signal?.aborted) return;
  await database.db.transaction(async (tx) => {
    await lockDeliveryTarget(tx, row.job);
    const at = clock();
    const won = !failure
      ? await finish(tx, row.job, null, at)
      : failure.retry
        ? await retry(tx, row.job, failure.code, at)
        : await finish(tx, row.job, failure.code, at);
    if (won) await recordHealth(tx, row.job, failure?.code ?? null, at);
  });
}
async function sendPush(
  database: Database,
  config: Config,
  senders: OutboundSenders,
  row: Row,
  clock: () => Date,
  signal?: AbortSignal,
) {
  const { job, device, event, notification } = row;
  if (!device || !event || !notification) return;
  try {
    let result: ExpoPushTicket | ExpoPushReceipt | undefined;
    if (job.receiptId)
      result = (await senders.push.getPushNotificationReceiptsAsync([job.receiptId]))[
        job.receiptId
      ];
    else
      result = (
        await senders.push.sendPushNotificationsAsync([
          {
            to: device.token,
            title: "Kanvil",
            body:
              notification.category === "mention"
                ? "You were mentioned in a comment."
                : "A subscribed ticket has an update.",
            sound: "default",
            channelId: "tickets",
            ttl: 3600,
            data: {
              server: config.KANVIL_URL,
              projectId: event.projectId,
              ticketId: event.ticketId,
              notificationId: notification.id,
            },
          },
        ])
      )[0];
    if (signal?.aborted) return;
    const at = clock();
    if (result?.status === "ok") {
      if (!job.receiptId && "id" in result) {
        await database.db
          .update(deliveries)
          .set({
            receiptId: result.id,
            availableAt: new Date(at.getTime() + 900_000),
            attempts: 0,
            error: null,
            ...clearedLease,
          })
          .where(ownedJob(job));
      } else await finish(database.db, job, null, at);
    } else if (result?.status === "error" && result.details?.error !== "MessageRateExceeded") {
      if (result.details?.error === "DeviceNotRegistered")
        await database.db.transaction(async (tx) => {
          await lockDeliveryTarget(tx, job);
          if (await finish(tx, job, "DeviceNotRegistered", at))
            await tx.delete(pushDevices).where(eq(pushDevices.id, device.id));
        });
      else await finish(database.db, job, result.details?.error ?? "delivery_rejected", at);
    } else {
      await retry(database.db, job, result ? "rate_limited" : "receipt_pending", at);
    }
  } catch {
    if (signal?.aborted) return;
    await retry(database.db, job, "transport_error", clock());
  }
}

export function defaultSenders(config: Config): OutboundSenders {
  return {
    push: new Expo(config.EXPO_ACCESS_TOKEN ? { accessToken: config.EXPO_ACCESS_TOKEN } : {}),
    http: createHttpSender({ allowPrivate: config.KANVIL_DELIVERY_ALLOW_PRIVATE }),
    ...(config.SMTP_URL &&
      config.SMTP_FROM && { mail: createMailSender(config.SMTP_URL, config.SMTP_FROM) }),
  };
}
