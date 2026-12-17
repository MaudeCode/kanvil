import { describe, expect, it } from "vite-plus/test";
import type { PublicComment } from "../../convex/comments.ts";
import { compareCommentsChronological, mergeChronologicalComments } from "./discussion-merge.ts";

function makeComment(
  id: string,
  createdAt: number,
  overrides: Partial<PublicComment> = {},
): PublicComment {
  return {
    id,
    boardId: "b1",
    feedbackItemId: "i1",
    authorName: "Alice",
    body: `Body ${id}`,
    visibility: "public",
    withdrawn: false,
    version: 1,
    createdAt,
    updatedAt: createdAt,
    canEdit: false,
    canWithdraw: false,
    ...overrides,
  };
}

describe("community discussion merge helpers", () => {
  it("merges older, live, and newer pages in stable chronological order without duplicates and lets live updates supersede stale entries", () => {
    const older = [
      makeComment("c1", 1000),
      makeComment("c2", 2000),
      makeComment("c3", 3000, { body: "Stale body", authorRole: "team" }),
    ];
    const live = [
      makeComment("c3", 3000, { body: "Edited live body", version: 2 }),
      makeComment("c4", 3000),
      makeComment("c5", 4000),
    ];
    const newer = [makeComment("c5", 4000, { body: "Duplicate" }), makeComment("c6", 5000)];

    const merged = mergeChronologicalComments(older, live, newer);
    expect(merged.map((c) => c.id)).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
    expect(merged[2]?.body).toBe("Edited live body");
    expect(merged[2]?.authorRole).toBeUndefined();
    expect(merged[4]?.body).toBe("Body c5");
  });

  it("orders equal-timestamp comments deterministically and drops entries removed from subscribed windows", () => {
    expect(compareCommentsChronological(makeComment("a", 1000), makeComment("b", 1000))).toBe(-1);
    const merged = mergeChronologicalComments(
      [makeComment("c1", 1000), makeComment("c2", 2000)],
      [makeComment("c3", 3000), makeComment("c5", 5000)],
    );
    expect(merged.map((c) => c.id)).toEqual(["c1", "c2", "c3", "c5"]);
  });
});
