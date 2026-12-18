import type { Doc, Id } from "./_generated/dataModel";
import type { CommunityDbCtx } from "./authz";
import { convexId } from "./participantsHelpers";
import { COMMUNITY_MERGE_LIMITS } from "./policy";

export interface ResolvedCanonicalFeedbackItem {
  readonly requestedItem: Doc<"feedbackItems">;
  readonly requestedItemId: Id<"feedbackItems">;
  readonly canonicalItem: Doc<"feedbackItems">;
  readonly canonicalItemId: Id<"feedbackItems">;
  readonly redirected: boolean;
  readonly hops: number;
  readonly chainIds: readonly Id<"feedbackItems">[];
}

export function feedbackItemBelongsToBoard(
  item: Pick<Doc<"feedbackItems">, "boardId" | "projectSlug">,
  board: Pick<Doc<"boards">, "_id" | "slug">,
): boolean {
  const boardId = convexId(board);
  return item.boardId !== undefined ? item.boardId === boardId : item.projectSlug === board.slug;
}

// Single authoritative canonical resolver for every request read, write, and permalink.
// Walks mergedIntoFeedbackItemId with cycle and hop guards; fails closed on cycles or dangling targets.
export async function resolveCanonicalFeedbackItemById(
  ctx: CommunityDbCtx,
  itemId: Id<"feedbackItems">,
): Promise<ResolvedCanonicalFeedbackItem | null> {
  const requestedItem = await ctx.db.get(itemId);
  if (!requestedItem) return null;

  const requestedItemId = convexId(requestedItem);
  const visited = new Set<string>([requestedItemId]);
  const chainIds: Id<"feedbackItems">[] = [requestedItemId];
  let current = requestedItem;
  let hops = 0;

  while (current.mergedIntoFeedbackItemId !== undefined) {
    if (hops >= COMMUNITY_MERGE_LIMITS.maxCanonicalHops) {
      return null;
    }
    const nextId = current.mergedIntoFeedbackItemId;
    if (visited.has(nextId)) {
      return null;
    }
    const nextItem = await ctx.db.get(nextId);
    if (!nextItem) {
      return null;
    }
    visited.add(nextId);
    chainIds.push(nextId);
    current = nextItem;
    hops += 1;
  }

  const canonicalItemId = convexId(current);
  return {
    requestedItem,
    requestedItemId,
    canonicalItem: current,
    canonicalItemId,
    redirected: canonicalItemId !== requestedItemId,
    hops,
    chainIds,
  };
}

export async function resolveCanonicalFeedbackItemForBoard(
  ctx: CommunityDbCtx,
  board: Doc<"boards">,
  rawItemId: string,
): Promise<ResolvedCanonicalFeedbackItem | null> {
  const normalizedId = ctx.db.normalizeId("feedbackItems", rawItemId);
  if (!normalizedId) return null;
  const resolved = await resolveCanonicalFeedbackItemById(ctx, normalizedId);
  if (!resolved) return null;
  if (
    !feedbackItemBelongsToBoard(resolved.requestedItem, board) ||
    !feedbackItemBelongsToBoard(resolved.canonicalItem, board)
  ) {
    return null;
  }
  return resolved;
}

export async function resolveCanonicalFeedbackItemBySlug(
  ctx: CommunityDbCtx,
  board: Doc<"boards">,
  itemSlug: string,
): Promise<ResolvedCanonicalFeedbackItem | null> {
  const requested = await ctx.db
    .query("feedbackItems")
    .withIndex("by_project_and_slug", (q) =>
      q.eq("projectSlug", board.slug).eq("slug", itemSlug.trim()),
    )
    .unique();
  if (!requested) return null;
  const resolved = await resolveCanonicalFeedbackItemById(ctx, convexId(requested));
  if (!resolved) return null;
  if (!feedbackItemBelongsToBoard(resolved.canonicalItem, board)) {
    return null;
  }
  return resolved;
}

export async function wouldCreateMergeCycle(
  ctx: CommunityDbCtx,
  sourceItemId: Id<"feedbackItems">,
  destinationItemId: Id<"feedbackItems">,
): Promise<boolean> {
  if (sourceItemId === destinationItemId) return true;
  const visited = new Set<string>([destinationItemId]);
  let current = await ctx.db.get(destinationItemId);
  let hops = 0;
  while (current?.mergedIntoFeedbackItemId !== undefined) {
    if (hops >= COMMUNITY_MERGE_LIMITS.maxCanonicalHops) return true;
    const nextId = current.mergedIntoFeedbackItemId;
    if (nextId === sourceItemId) return true;
    if (visited.has(nextId)) return true;
    visited.add(nextId);
    current = await ctx.db.get(nextId);
    hops += 1;
  }
  return false;
}

export async function getActiveMergeSourceIds(
  ctx: CommunityDbCtx,
  canonicalItemId: Id<"feedbackItems">,
): Promise<Id<"feedbackItems">[]> {
  const activeOps = await ctx.db
    .query("feedbackMergeOperations")
    .withIndex("by_destination_and_status", (q) =>
      q.eq("destinationItemId", canonicalItemId).eq("status", "in_progress"),
    )
    .collect();
  return activeOps.map((op) => op.sourceItemId);
}

export async function hasActiveIncomingMerge(
  ctx: CommunityDbCtx,
  canonicalItemId: Id<"feedbackItems">,
): Promise<boolean> {
  const active = await ctx.db
    .query("feedbackMergeOperations")
    .withIndex("by_destination_and_status", (q) =>
      q.eq("destinationItemId", canonicalItemId).eq("status", "in_progress"),
    )
    .take(1);
  return active.length > 0;
}

export async function hasActiveMergeForItem(
  ctx: CommunityDbCtx,
  itemId: Id<"feedbackItems">,
): Promise<boolean> {
  const [incoming, outgoing] = await Promise.all([
    ctx.db
      .query("feedbackMergeOperations")
      .withIndex("by_destination_and_status", (q) =>
        q.eq("destinationItemId", itemId).eq("status", "in_progress"),
      )
      .take(1),
    ctx.db
      .query("feedbackMergeOperations")
      .withIndex("by_source_item", (q) => q.eq("sourceItemId", itemId))
      .filter((q) => q.eq(q.field("status"), "in_progress"))
      .take(1),
  ]);
  return incoming.length > 0 || outgoing.length > 0;
}
