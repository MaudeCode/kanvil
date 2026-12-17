import { describe, expect, it } from "vite-plus/test";
import { exampleBoards, exampleFeedbackItems } from "../../convex/exampleContent.ts";
import {
  boardPath,
  collectBoardCategories,
  filterBoards,
  filterFeedbackItems,
  itemPath,
  parsePortalLocation,
  serializePortalLocation,
} from "./filters.ts";

describe("community multi-board routing and filters", () => {
  it("parses and serializes directory, board views, filters, and permanent item routes", () => {
    expect(parsePortalLocation("/", "?q=xenon")).toEqual({ kind: "directory", q: "xenon" });

    expect(
      parsePortalLocation("/xenon", "?sort=recent&q=sync&status=in_progress&category=Sync"),
    ).toEqual({
      kind: "board",
      boardSlug: "xenon",
      view: "feedback",
      sort: "recent",
      q: "sync",
      status: "in_progress",
      category: "Sync",
    });

    expect(
      parsePortalLocation("/xenon/roadmap", "?q=split&status=planned&category=Navigation"),
    ).toEqual({
      kind: "board",
      boardSlug: "xenon",
      view: "roadmap",
      sort: "top",
      q: "split",
      status: "planned",
      category: "Navigation",
    });

    expect(
      serializePortalLocation({
        kind: "board",
        boardSlug: "xenon",
        view: "roadmap",
        sort: "top",
        q: " split ",
        status: "planned",
        category: "Navigation",
      }),
    ).toBe("/xenon/roadmap?q=split&status=planned&category=Navigation");

    expect(parsePortalLocation("/xenon/p/vertical-tab-groups-sync", "")).toEqual({
      kind: "item",
      boardSlug: "xenon",
      itemSlug: "vertical-tab-groups-sync",
    });

    expect(parsePortalLocation("/xenon", "?sort=invalid&status=bogus&q=   ")).toEqual({
      kind: "board",
      boardSlug: "xenon",
      view: "feedback",
      sort: "top",
      q: "",
      status: null,
      category: null,
    });

    expect(serializePortalLocation({ kind: "directory", q: "" })).toBe("/");
    expect(serializePortalLocation({ kind: "directory", q: "  talaria " })).toBe("/?q=talaria");
    expect(
      serializePortalLocation({
        kind: "board",
        boardSlug: "xenon",
        view: "feedback",
        sort: "recent",
        q: " reader ",
        status: "under_review",
        category: "Reading",
      }),
    ).toBe("/xenon?sort=recent&q=reader&status=under_review&category=Reading");
    expect(boardPath("xenon", "changelog")).toBe("/xenon/changelog");
    expect(itemPath("xenon", "vertical-tab-groups-sync")).toBe("/xenon/p/vertical-tab-groups-sync");

    expect(parsePortalLocation("/manage", "?board=xenon&action=board_grant.grant&q=alex")).toEqual({
      kind: "manage",
      q: "alex",
      board: "xenon",
      action: "board_grant.grant",
    });
    expect(parsePortalLocation("/manage", "?action=bogus&q=   ")).toEqual({
      kind: "manage",
      q: "",
      board: null,
      action: null,
    });
    expect(
      serializePortalLocation({
        kind: "manage",
        q: " owner ",
        board: "alpha",
        action: "owner.bootstrap",
      }),
    ).toBe("/manage?q=owner&board=alpha&action=owner.bootstrap");
    expect(
      serializePortalLocation({
        kind: "manage",
        q: "",
        board: null,
        action: null,
      }),
    ).toBe("/manage");
  });

  it("filters boards and feedback items by query, status, category, and sort order", () => {
    expect(filterBoards(exampleBoards, "browser").map((board) => board.slug)).toEqual(["xenon"]);

    const xenonItems = exampleFeedbackItems.filter((item) => item.projectSlug === "xenon");
    const byTop = filterFeedbackItems(xenonItems, {
      q: "",
      status: null,
      category: null,
      sort: "top",
    });
    expect(byTop[0]?.slug).toBe("hardware-accelerated-smooth-scroll");

    const byRecent = filterFeedbackItems(xenonItems, {
      q: "",
      status: null,
      category: null,
      sort: "recent",
    });
    expect(byRecent[0]?.slug).toBe("vertical-tab-groups-sync");

    const byQuery = filterFeedbackItems(xenonItems, {
      q: "reader",
      status: null,
      category: "Reading",
      sort: "top",
    });
    expect(byQuery.map((item) => item.slug)).toEqual(["per-site-reader-typography"]);

    // Case-insensitive category matching stays aligned with collectBoardCategories deduplication.
    const byLowercaseCategory = filterFeedbackItems(xenonItems, {
      q: "",
      status: null,
      category: "sync",
      sort: "top",
    });
    expect(byLowercaseCategory.map((item) => item.slug)).toEqual(["vertical-tab-groups-sync"]);

    expect(collectBoardCategories(["Performance", "Sync", "Accessibility"], xenonItems)).toEqual([
      "Performance",
      "Sync",
      "Accessibility",
      "Navigation",
      "Reading",
      "Profiles",
      "Security",
    ]);
  });
});
