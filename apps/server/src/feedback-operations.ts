import { and, asc, eq, gt, isNull, or } from "drizzle-orm";
import type { Operation } from "@kanvil/contracts";
import type { Config } from "./config.ts";
import {
  assertVersion,
  assertWorkerClaim,
  context,
  fail,
  getTicket,
  one,
  project,
  publish,
  requireRow,
  type Context,
  type Handlers,
} from "./domain.ts";
import { feedbackOutcomes, relations, tickets } from "./schema.ts";

// Run inside the same transaction as the read or write, including receipt replays.
export async function authorizeFeedback(
  ctx: Context,
  routes: Config["KANVIL_FEEDBACK_ROUTES"] | undefined,
  operation: Operation,
) {
  const read = operation !== "set_feedback_outcome";
  const inbox = project(ctx);
  const route = routes?.[inbox.id];
  if (
    !route ||
    !inbox.quarantined ||
    inbox.archivedAt ||
    (read && (ctx.actor.ownerId !== route.credentialId || ctx.actor.projectIds?.length !== 2))
  )
    fail(403, "forbidden", "Feedback access is not configured for this project");
  const destination = project(
    await context(
      ctx.db,
      ctx.actor,
      read ? "feedback" : "write",
      route.destinationId,
      undefined,
      read ? null : "ticket.write",
      operation,
    ),
  );
  if (destination.quarantined || destination.archivedAt)
    fail(404, "not_found", "Destination unavailable");
  ctx.feedbackDestinationId = destination.id;
}

// Only an explicit decision can bind a relation. A canonical target cannot
// itself be an intake report or a duplicate, so chains and cycles stop here.
async function verifyLink(
  ctx: Context,
  reportId: string,
  destinationId: string,
  targetId: string,
  duplicate: boolean,
) {
  const target = one(
    await ctx.db
      .select({ id: tickets.id })
      .from(tickets)
      .where(
        and(
          isNull(tickets.intakeCredentialId),
          eq(tickets.projectId, destinationId),
          eq(tickets.id, targetId),
          eq(tickets.archived, false),
        ),
      ),
  );
  const candidates = await ctx.db
    .select()
    .from(relations)
    .where(
      or(
        and(eq(relations.type, "duplicate"), eq(relations.sourceId, reportId)),
        and(
          eq(relations.type, "related"),
          or(eq(relations.sourceId, reportId), eq(relations.targetId, reportId)),
        ),
      ),
    )
    .limit(2);
  const edge = candidates[0];
  if (
    !edge ||
    candidates.length !== 1 ||
    (duplicate && edge.type !== "duplicate") ||
    (edge.targetId !== target.id && edge.sourceId !== target.id) ||
    (
      await ctx.db
        .select({ id: relations.id })
        .from(relations)
        .where(and(eq(relations.type, "duplicate"), eq(relations.sourceId, target.id)))
        .limit(1)
    ).length
  )
    fail(409, "invalid_relation", "Expected one relation to a canonical target");
  return edge.id;
}

export const feedbackHandlers: Pick<
  Handlers,
  "set_feedback_outcome" | "get_feedback_outcome" | "list_feedback_outcomes"
> = {
  async set_feedback_outcome(ctx, input) {
    const report = await getTicket(ctx, input.ticketId);
    if (!report.intakeCredentialId || report.archived) fail(404, "not_found", "Report unavailable");
    assertVersion(report, input.expectedVersion, "ticket");
    await assertWorkerClaim(ctx, report, input.claimId);
    const destinationId = requireRow(ctx.feedbackDestinationId);
    const { outcome } = input;
    const targetId = outcome && "targetId" in outcome ? outcome.targetId : null;
    const decision = {
      inboxId: report.projectId,
      destinationId,
      disposition: outcome?.disposition ?? "cleared",
      reason: outcome?.disposition === "closed" ? outcome.reason : null,
      targetId,
      relationId: targetId
        ? await verifyLink(
            ctx,
            report.id,
            destinationId,
            targetId,
            outcome?.disposition === "confirmed_duplicate",
          )
        : null,
    };
    await ctx.db
      .insert(feedbackOutcomes)
      .values({ reportId: report.id, ...decision })
      .onConflictDoUpdate({ target: feedbackOutcomes.reportId, set: decision });
    const version = report.version + 1;
    await ctx.db
      .update(tickets)
      .set({ version, updatedAt: ctx.now() })
      .where(eq(tickets.id, report.id));
    await publish(ctx, "ticket.updated", report.id, {
      version,
      changedFields: ["feedbackOutcome"],
    });
    return { version };
  },
  async get_feedback_outcome(ctx, input) {
    const row = one(
      await ctx.db
        .select()
        .from(feedbackOutcomes)
        .where(
          and(
            eq(feedbackOutcomes.reportId, input.ticketId),
            eq(feedbackOutcomes.inboxId, project(ctx).id),
            eq(feedbackOutcomes.destinationId, requireRow(ctx.feedbackDestinationId)),
          ),
        ),
    );
    const { reportId, disposition, revision, targetId } = row;
    const result = { reportId, disposition, revision };
    if (!targetId) return disposition === "closed" ? { ...result, reason: row.reason } : result;
    const { status } = one(
      await ctx.db
        .select({ status: tickets.status })
        .from(tickets)
        .where(
          and(
            eq(tickets.id, targetId),
            eq(tickets.projectId, row.destinationId),
            eq(tickets.archived, false),
          ),
        ),
    );
    const progress =
      status === "backlog" || status === "todo"
        ? "open"
        : status === "in_review"
          ? "in_progress"
          : status;
    return { ...result, targetId, progress };
  },
  // The stamp moves on every row change, including target status, so progress is covered.
  async list_feedback_outcomes(ctx, input) {
    const destinationId = requireRow(ctx.feedbackDestinationId);
    const [position = "0", boundTo] = input.cursor?.split(".") ?? [];
    if (boundTo && boundTo !== destinationId)
      fail(410, "snapshot_required", "The route changed; discard cached outcomes and start over");
    const rows = await ctx.db
      .select({
        reportId: feedbackOutcomes.reportId,
        revision: feedbackOutcomes.revision,
        changed: feedbackOutcomes.changed,
      })
      .from(feedbackOutcomes)
      .where(
        and(
          eq(feedbackOutcomes.inboxId, project(ctx).id),
          eq(feedbackOutcomes.destinationId, destinationId),
          gt(feedbackOutcomes.changed, BigInt(position)),
        ),
      )
      .orderBy(asc(feedbackOutcomes.changed))
      .limit(input.limit + 1);
    const items = rows.slice(0, input.limit);
    const last = items.at(-1)?.changed ?? BigInt(position);
    return {
      items: items.map(({ reportId, revision }) => ({ reportId, revision })),
      cursor: `${last}.${destinationId}`,
      hasMore: rows.length > input.limit,
    };
  },
};
