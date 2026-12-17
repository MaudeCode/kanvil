import type { PublicComment } from "../../convex/comments.ts";

export function compareCommentsChronological(
  a: Pick<PublicComment, "createdAt" | "id">,
  b: Pick<PublicComment, "createdAt" | "id">,
): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

// Merges paginated older/newer comments with the live-subscribed window in stable chronological
// order without duplicate rows. Live entries always supersede older cached copies within the
// live window's bounds so edits, withdrawals, removals, and revoked staff badges reflect live.
export function mergeChronologicalComments(
  older: readonly PublicComment[],
  live: readonly PublicComment[],
  newer: readonly PublicComment[] = [],
): PublicComment[] {
  const liveStart = live[0];
  const liveEnd = live[live.length - 1];
  const byId = new Map<string, PublicComment>();

  for (const comment of older) {
    if (!liveStart || compareCommentsChronological(comment, liveStart) < 0) {
      byId.set(comment.id, comment);
    }
  }
  for (const comment of newer) {
    if (!liveEnd || compareCommentsChronological(comment, liveEnd) > 0) {
      byId.set(comment.id, comment);
    }
  }
  for (const comment of live) {
    byId.set(comment.id, comment);
  }

  return [...byId.values()].toSorted(compareCommentsChronological);
}

// Preserves comments that scrolled off the older boundary of the live window when new replies
// arrive, while keeping the live window authoritative for everything at or after its start.
export function retainScrolledOffOlderComments(
  existingOlder: readonly PublicComment[],
  previousLive: readonly PublicComment[],
  nextLive: readonly PublicComment[],
): PublicComment[] {
  const nextStart = nextLive[0];
  if (!nextStart) return [...existingOlder];
  const byId = new Map<string, PublicComment>();
  for (const comment of existingOlder) {
    if (compareCommentsChronological(comment, nextStart) < 0) {
      byId.set(comment.id, comment);
    }
  }
  for (const comment of previousLive) {
    if (compareCommentsChronological(comment, nextStart) < 0) {
      byId.set(comment.id, comment);
    }
  }
  return [...byId.values()].toSorted(compareCommentsChronological);
}
