import { describe, expect, it } from "vite-plus/test";
import { exampleBoards, exampleFeedbackItems } from "../../convex/exampleContent.ts";
import {
  boardPath,
  collectBoardCategories,
  commentAnchorId,
  commentPath,
  filterBoards,
  filterFeedbackItems,
  itemPath,
  parseCommentHash,
  parsePortalLocation,
  serializePortalLocation,
} from "./filters.ts";

describe("community multi-board routing and filters", () => {
  it("parses and serializes directory, board views, kind/status/category/search filters, and permanent item routes", () => {
    expect(parsePortalLocation("/", "?q=xenon")).toEqual({ kind: "directory", q: "xenon" });

    expect(
      parsePortalLocation("/xenon", "?sort=top&q=sync&status=in_progress&kind=bug&category=Sync"),
    ).toEqual({
      kind: "board",
      boardSlug: "xenon",
      view: "feedback",
      sort: "top",
      q: "sync",
      status: "in_progress",
      itemKind: "bug",
      category: "Sync",
    });

    expect(
      parsePortalLocation(
        "/xenon/roadmap",
        "?q=split&status=planned&kind=feature&category=Navigation",
      ),
    ).toEqual({
      kind: "board",
      boardSlug: "xenon",
      view: "roadmap",
      sort: "recent",
      q: "split",
      status: "planned",
      itemKind: "feature",
      category: "Navigation",
    });

    expect(
      serializePortalLocation({
        kind: "board",
        boardSlug: "xenon",
        view: "roadmap",
        sort: "recent",
        q: " split ",
        status: "planned",
        itemKind: "feature",
        category: "Navigation",
      }),
    ).toBe("/xenon/roadmap?q=split&status=planned&kind=feature&category=Navigation");

    expect(parsePortalLocation("/xenon/p/vertical-tab-groups-sync", "")).toEqual({
      kind: "item",
      boardSlug: "xenon",
      itemSlug: "vertical-tab-groups-sync",
    });

    expect(parsePortalLocation("/xenon", "?sort=trending")).toEqual({
      kind: "board",
      boardSlug: "xenon",
      view: "feedback",
      sort: "trending",
      q: "",
      status: null,
      itemKind: null,
      category: null,
    });

    expect(parsePortalLocation("/xenon", "?sort=invalid&status=bogus&kind=bogus&q=   ")).toEqual({
      kind: "board",
      boardSlug: "xenon",
      view: "feedback",
      sort: "recent",
      q: "",
      status: null,
      itemKind: null,
      category: null,
    });

    // Oversized or control-char search/category URL params are clamped cleanly before reaching live queries.
    const oversizedRoute = parsePortalLocation(
      "/xenon",
      `?q=${"a".repeat(220)}&category=${"b".repeat(80)}`,
    );
    expect(oversizedRoute).toEqual({
      kind: "board",
      boardSlug: "xenon",
      view: "feedback",
      sort: "recent",
      q: "a".repeat(140),
      status: null,
      itemKind: null,
      category: "b".repeat(40),
    });

    expect(serializePortalLocation({ kind: "directory", q: "" })).toBe("/");
    expect(serializePortalLocation({ kind: "directory", q: "  talaria " })).toBe("/?q=talaria");
    expect(
      serializePortalLocation({
        kind: "board",
        boardSlug: "xenon",
        view: "feedback",
        sort: "top",
        q: " reader ",
        status: "under_review",
        itemKind: "suggestion",
        category: "Reading",
      }),
    ).toBe("/xenon?sort=top&q=reader&status=under_review&kind=suggestion&category=Reading");
    expect(boardPath("xenon", "changelog")).toBe("/xenon/changelog");
    expect(itemPath("xenon", "vertical-tab-groups-sync")).toBe("/xenon/p/vertical-tab-groups-sync");
    expect(commentAnchorId("c-vtg-2")).toBe("comment-c-vtg-2");
    expect(commentPath("xenon", "vertical-tab-groups-sync", "c-vtg-2")).toBe(
      "/xenon/p/vertical-tab-groups-sync#comment-c-vtg-2",
    );
    expect(parseCommentHash("#comment-c-vtg-2")).toBe("c-vtg-2");
    expect(parseCommentHash("comment-abc_123:4")).toBe("abc_123:4");
    expect(parseCommentHash("#other-anchor")).toBeNull();
    expect(parseCommentHash("#comment-../evil")).toBeNull();
    expect(parseCommentHash(`#comment-${"a".repeat(200)}`)).toBeNull();

    expect(
      parsePortalLocation(
        "/manage",
        "?board=xenon&action=board_grant.grant&type=suspected_spam&disposition=open&deliveryStatus=failed&q=alex",
      ),
    ).toEqual({
      kind: "manage",
      section: "moderation",
      q: "alex",
      board: "xenon",
      action: "board_grant.grant",
      type: "suspected_spam",
      disposition: "open",
      deliveryStatus: "failed",
    });
    expect(parsePortalLocation("/manage", "?board=xenon&action=board_grant.grant")).toEqual({
      kind: "manage",
      section: "audit",
      q: "",
      board: "xenon",
      action: "board_grant.grant",
      type: null,
      disposition: null,
      deliveryStatus: null,
    });
    expect(parsePortalLocation("/manage", "?board=xenon&deliveryStatus=failed")).toEqual({
      kind: "manage",
      section: "notifications",
      q: "",
      board: "xenon",
      action: null,
      type: null,
      disposition: null,
      deliveryStatus: "failed",
    });
    expect(parsePortalLocation("/manage/boards", "?board=xenon")).toEqual({
      kind: "manage",
      section: "boards",
      q: "",
      board: "xenon",
      action: null,
      type: null,
      disposition: null,
      deliveryStatus: null,
    });
    expect(parsePortalLocation("/manage/boards/xenon", "")).toEqual({
      kind: "manage",
      section: "boards",
      boardDetailSlug: "xenon",
      q: "",
      board: null,
      action: null,
      type: null,
      disposition: null,
      deliveryStatus: null,
    });
    expect(
      serializePortalLocation({
        kind: "manage",
        section: "boards",
        boardDetailSlug: "xenon",
        q: "",
        board: null,
        action: null,
        type: null,
        disposition: null,
        deliveryStatus: null,
      }),
    ).toBe("/manage/boards/xenon");
    expect(
      parsePortalLocation(
        "/manage",
        "?action=bogus&type=invalid&disposition=nope&deliveryStatus=bogus&q=   ",
      ),
    ).toEqual({
      kind: "manage",
      section: "moderation",
      q: "",
      board: null,
      action: null,
      type: null,
      disposition: null,
      deliveryStatus: null,
    });
    expect(
      serializePortalLocation({
        kind: "manage",
        section: "audit",
        q: " owner ",
        board: "alpha",
        action: "owner.bootstrap",
        type: "comment",
        disposition: "actioned",
        deliveryStatus: "retry_scheduled",
      }),
    ).toBe(
      "/manage/audit?q=owner&board=alpha&action=owner.bootstrap&type=comment&disposition=actioned&deliveryStatus=retry_scheduled",
    );
    expect(
      serializePortalLocation({
        kind: "manage",
        section: "moderation",
        q: "",
        board: null,
        action: null,
        type: null,
        disposition: null,
        deliveryStatus: null,
      }),
    ).toBe("/manage");
    expect(
      serializePortalLocation({
        kind: "manage",
        section: "boards",
        q: "",
        board: null,
        action: null,
        type: null,
        disposition: null,
        deliveryStatus: null,
      }),
    ).toBe("/manage/boards");

    expect(parsePortalLocation("/following", "?board=xenon&q=sync")).toEqual({
      kind: "following",
      q: "sync",
      board: "xenon",
    });
    expect(
      serializePortalLocation({
        kind: "following",
        q: " sync ",
        board: "xenon",
      }),
    ).toBe("/following?q=sync&board=xenon");
    expect(
      serializePortalLocation({
        kind: "following",
        q: "",
        board: null,
      }),
    ).toBe("/following");

    expect(parsePortalLocation("/unsubscribe", "?token=abc123")).toEqual({
      kind: "unsubscribe",
      token: "abc123",
    });
    expect(
      serializePortalLocation({
        kind: "unsubscribe",
        token: "abc123",
      }),
    ).toBe("/unsubscribe?token=abc123");
  });

  it("filters boards and feedback items by query, status, kind, category, and sort order with stable tie-breaking", () => {
    expect(filterBoards(exampleBoards, "browser").map((board) => board.slug)).toEqual(["xenon"]);

    const xenonItems = exampleFeedbackItems.filter((item) => item.projectSlug === "xenon");
    const byTop = filterFeedbackItems(xenonItems, {
      q: "",
      status: null,
      itemKind: null,
      category: null,
      sort: "top",
    });
    expect(byTop[0]?.slug).toBe("hardware-accelerated-smooth-scroll");

    const byTrending = filterFeedbackItems(xenonItems, {
      q: "",
      status: null,
      itemKind: null,
      category: null,
      sort: "trending",
    });
    expect(byTrending[0]?.slug).toBe("vertical-tab-groups-sync");

    expect(
      serializePortalLocation({
        kind: "board",
        boardSlug: "xenon",
        view: "feedback",
        sort: "trending",
        q: "",
        status: null,
        itemKind: null,
        category: null,
      }),
    ).toBe("/xenon?sort=trending");

    const byRecent = filterFeedbackItems(xenonItems, {
      q: "",
      status: null,
      itemKind: null,
      category: null,
      sort: "recent",
    });
    expect(byRecent[0]?.slug).toBe("vertical-tab-groups-sync");

    const byKind = filterFeedbackItems(xenonItems, {
      q: "",
      status: null,
      itemKind: "bug",
      category: null,
      sort: "recent",
    });
    expect(byKind.map((item) => item.slug)).toEqual(["hardware-accelerated-smooth-scroll"]);

    const byQuery = filterFeedbackItems(xenonItems, {
      q: "reader",
      status: null,
      itemKind: "suggestion",
      category: "Reading",
      sort: "recent",
    });
    expect(byQuery.map((item) => item.slug)).toEqual(["per-site-reader-typography"]);

    // Case-insensitive category matching stays aligned with collectBoardCategories deduplication.
    const byLowercaseCategory = filterFeedbackItems(xenonItems, {
      q: "",
      status: null,
      itemKind: null,
      category: "sync",
      sort: "recent",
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
