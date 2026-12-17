import { convexTest } from "convex-test";
import { describe, expect, it } from "vite-plus/test";
import { api } from "./_generated/api";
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
    await t.run(async (ctx) => {
      await ctx.db.insert("boards", {
        slug: "xenon",
        name: "Xenon Browser",
        summary: "Public feedback for Xenon.",
        brandMarkUrl: "https://xenon.example.test/mark.svg",
        accentColor: "#4f46e5",
      });
      await ctx.db.insert("feedbackItems", {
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
});
