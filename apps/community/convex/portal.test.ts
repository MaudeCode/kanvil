import { convexTest } from "convex-test";
import { describe, expect, it } from "vite-plus/test";
import { api, internal } from "./_generated/api";
import { exampleBoards, exampleFeedbackItems } from "./exampleContent";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

describe("community portal query", () => {
  it("returns populated example boards and items when the database is empty", async () => {
    const t = convexTest(schema, modules);
    const result = await t.query(api.portal.status, {});
    expect(result).toEqual({
      state: "ready",
      configured: false,
      boards: exampleBoards,
      items: exampleFeedbackItems,
    });
  });

  it("returns stored boards and items with per-project branding", async () => {
    const t = convexTest(schema, modules);
    const insertedItemId = await t.run(async (ctx) => {
      await ctx.db.insert("boards", {
        slug: "xenon",
        name: "Xenon Browser",
        summary: "Public feedback for Xenon.",
        brandMarkUrl: "https://xenon.example.test/mark.svg",
        accentColor: "#4f46e5",
      });
      return await ctx.db.insert("feedbackItems", {
        projectSlug: "xenon",
        slug: "custom-item",
        title: "Pin favorite workspaces",
        summary: "Keep top workspaces pinned across restarts.",
        status: "planned",
        category: "Workspaces",
        votes: 12,
        commentCount: 1,
        authorName: "Synthetic Tester",
        createdAt: 1_765_000_000_000,
        comments: [
          {
            id: "c-1",
            authorName: "Maintainer",
            authorRole: "team",
            body: "Tracking for the next milestone.",
            createdAt: 1_765_003_600_000,
          },
        ],
      });
    });

    const result = await t.query(api.portal.status, {});
    expect(result).toEqual({
      state: "ready",
      configured: true,
      boards: [
        {
          slug: "xenon",
          name: "Xenon Browser",
          summary: "Public feedback for Xenon.",
          brandMarkUrl: "https://xenon.example.test/mark.svg",
          accentColor: "#4f46e5",
        },
      ],
      items: [
        {
          id: insertedItemId,
          projectSlug: "xenon",
          slug: "custom-item",
          title: "Pin favorite workspaces",
          summary: "Keep top workspaces pinned across restarts.",
          kind: "feature",
          status: "planned",
          category: "Workspaces",
          visibility: "public",
          version: 1,
          votes: 12,
          upvotes: 12,
          downvotes: 0,
          affectedCount: 0,
          netScore: 12,
          trendingScore: 0,
          viewerVote: null,
          commentCount: 1,
          authorName: "Synthetic Tester",
          createdAt: 1_765_000_000_000,
          updatedAt: 1_765_000_000_000,
          comments: [
            {
              id: "c-1",
              authorName: "Maintainer",
              authorRole: "team",
              body: "Tracking for the next milestone.",
              createdAt: 1_765_003_600_000,
            },
          ],
        },
      ],
    });
  });

  it("returns an empty item list for configured boards without stored feedback", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("boards", {
        slug: "xenon",
        name: "Xenon",
        summary: "Empty configured board.",
      });
    });

    const result = await t.query(api.portal.status, {});
    expect(result).toEqual({
      state: "ready",
      configured: true,
      boards: [
        {
          slug: "xenon",
          name: "Xenon",
          summary: "Empty configured board.",
        },
      ],
      items: [],
    });
  });

  it("rejects unexpected query arguments", async () => {
    const t = convexTest(schema, modules);
    // @ts-expect-error runtime validator rejects undeclared fields
    await expect(t.query(api.portal.status, { unexpected: true })).rejects.toThrow();
  });

  it("exposes canonical request identity, kind, visibility, and version in public board reads without private fields", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const boardId = await ctx.db.insert("boards", {
        slug: "xenon",
        name: "Xenon Browser",
        summary: "Public feedback for Xenon.",
        categories: ["Navigation", "Sync"],
        published: true,
        archived: false,
      });
      await ctx.db.insert("feedbackItems", {
        boardId,
        projectSlug: "xenon",
        slug: "canonical-check",
        title: "Keep pinned tabs across sessions",
        summary: "Preserve pinned tabs after browser restart.",
        status: "under_review",
        category: "Navigation",
        votes: 1,
        commentCount: 0,
        authorName: "Synthetic Member",
        authorHandle: "p_internal_handle",
        published: true,
        createdAt: 1_765_000_000_000,
        comments: [],
      });
    });

    const board = await t.query(api.portal.getBoard, { slug: "xenon" });
    expect(board?.items).toHaveLength(1);
    const item = board?.items[0];
    expect(item).toMatchObject({
      projectSlug: "xenon",
      slug: "canonical-check",
      kind: "feature",
      status: "under_review",
      visibility: "public",
      version: 1,
      updatedAt: 1_765_000_000_000,
    });
    expect(Reflect.get(board ?? {}, "votingMode")).toBe("positive");
    expect(Reflect.get(item ?? {}, "netScore")).toBe(1);
    expect(Reflect.get(item ?? {}, "trendingScore")).toBe(0);
    expect(Reflect.get(item ?? {}, "viewerVote")).toBeNull();
    expect(typeof Reflect.get(item ?? {}, "id")).toBe("string");
    expect(Reflect.get(item ?? {}, "authorHandle")).toBeUndefined();

    // Legacy unbackfilled items (without searchText, visibility, categoryKey, kind) stay searchable,
    // category-filterable (case-insensitively), and discoverable in similar-request suggestions.
    const legacySearch = await t.query(api.portal.getBoard, {
      slug: "xenon",
      q: "pinned tabs",
      category: "navigation",
    });
    expect(legacySearch?.items.map((entry) => entry.slug)).toEqual(["canonical-check"]);

    const legacySuggestions = await t.query(api.portal.suggestSimilar, {
      boardSlug: "xenon",
      query: "pinned tabs",
    });
    expect(legacySuggestions.map((entry) => entry.slug)).toEqual(["canonical-check"]);

    // Idempotent operator backfill populates metadata on legacy documents.
    const firstBackfill = await t.mutation(internal.portal.backfillRequestMetadata, { limit: 10 });
    expect(firstBackfill).toEqual({ patched: 1, hasMore: false });
    const secondBackfill = await t.mutation(internal.portal.backfillRequestMetadata, { limit: 10 });
    expect(secondBackfill).toEqual({ patched: 0, hasMore: false });
  });

  it("advances search pagination newest-first across more than 200 matching requests on one board", async () => {
    const t = convexTest(schema, modules);
    const totalMatches = 225;
    await t.run(async (ctx) => {
      const boardId = await ctx.db.insert("boards", {
        slug: "scale-board",
        name: "Scale Board",
        summary: "Board with >200 matching search results.",
        categories: ["Sync"],
        published: true,
        archived: false,
      });
      const base = 1_765_000_000_000;
      for (let i = 1; i <= totalMatches; i += 1) {
        await ctx.db.insert("feedbackItems", {
          boardId,
          projectSlug: "scale-board",
          slug: `sync-request-${i}`,
          title: `Sync request ${i}`,
          summary: `Body for sync request ${i}`,
          kind: "feature",
          status: "under_review",
          category: "Sync",
          categoryKey: "sync",
          visibility: "public",
          version: 1,
          votes: 1,
          commentCount: 0,
          authorName: "Synthetic Member",
          published: true,
          createdAt: base + i * 1000,
          updatedAt: base + i * 1000,
          searchText: `sync request ${i} body for sync request ${i} sync`,
          comments: [],
        });
      }
    });

    const seenSlugs: string[] = [];
    let beforeCreatedAt: number | undefined;
    let beforeId: string | undefined;
    let pages = 0;

    while (pages < 10) {
      pages += 1;
      const page = await t.query(api.portal.getBoard, {
        slug: "scale-board",
        q: "sync",
        limit: 50,
        ...(beforeCreatedAt !== undefined ? { beforeCreatedAt } : {}),
        ...(beforeId !== undefined ? { beforeId } : {}),
      });
      expect(page).not.toBeNull();
      if (!page) break;
      for (const item of page.items) {
        seenSlugs.push(item.slug);
      }
      if (!page.hasMore) break;
      beforeCreatedAt = page.nextBeforeCreatedAt;
      beforeId = page.nextBeforeId;
    }

    expect(seenSlugs).toHaveLength(totalMatches);
    expect(new Set(seenSlugs).size).toBe(totalMatches);
    expect(seenSlugs[0]).toBe(`sync-request-${totalMatches}`);
    expect(seenSlugs[totalMatches - 1]).toBe("sync-request-1");
  });
});
