import { describe, expect, it } from "vite-plus/test";
import type { PublicComment } from "../../convex/comments.ts";
import { mergeChronologicalComments, retainScrolledOffOlderComments } from "./discussion-merge.ts";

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

  it("drops comments removed from within the live window while retaining scrolled-off older comments when new live replies arrive", () => {
    const prevLive = [makeComment("c2", 2000), makeComment("c3", 3000), makeComment("c4", 4000)];
    const nextLive = [makeComment("c3", 3000), makeComment("c4", 4000), makeComment("c5", 5000)];

    const scrolled = retainScrolledOffOlderComments([makeComment("c1", 1000)], prevLive, nextLive);
    expect(scrolled.map((c) => c.id)).toEqual(["c1", "c2"]);

    // If c4 is later withdrawn (removed without placeholder) inside the live window, it disappears cleanly.
    const afterRemoval = mergeChronologicalComments(scrolled, [
      makeComment("c3", 3000),
      makeComment("c5", 5000),
    ]);
    expect(afterRemoval.map((c) => c.id)).toEqual(["c1", "c2", "c3", "c5"]);
  });
});
