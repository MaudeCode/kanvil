import { describe, expect, it } from "vite-plus/test";
import {
  filterIdentity,
  hasExplicitTicketFilter,
  projectSearchSchema,
  resolveActiveView,
  searchSchema,
  workSearchSchema,
} from "./search.ts";

describe("saved view matching", () => {
  it("treats filter values as a set and single values as one-item lists", () => {
    expect(filterIdentity({ status: ["in_progress", "todo"] })).toBe(
      filterIdentity({ status: ["todo", "in_progress"], offset: 25 }),
    );
    expect(filterIdentity({ label: "bug" })).toBe(filterIdentity({ label: ["bug"] }));
    expect(filterIdentity({ status: ["todo"] })).not.toBe(filterIdentity({ statusNot: ["todo"] }));
    expect(
      filterIdentity({
        kind: ["bug", "chore"],
        difficultyNot: ["low"],
        view: "11111111-1111-4111-8111-111111111111",
      }),
    ).toBe(filterIdentity({ kind: ["chore", "bug"], difficultyNot: "low" }));
  });

  it("preserves My work projectId alongside search and sort while dropping project-only filters", () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const parsed = workSearchSchema.parse({
      projectId,
      q: "triage",
      sort: "due",
      order: "asc",
      status: "todo",
    });
    expect(parsed).toMatchObject({
      projectId,
      q: "triage",
      sort: "due",
      order: "asc",
    });
    expect(parsed.status).toBeUndefined();
    expect(workSearchSchema.parse({ projectId: "not-a-uuid", q: "triage" })).not.toHaveProperty(
      "projectId",
      "not-a-uuid",
    );
  });

  it("distinguishes bare project URLs from explicit filters and explicit empty filters", () => {
    expect(projectSearchSchema.parse({})).toEqual({});
    expect(hasExplicitTicketFilter("")).toBe(false);
    expect(hasExplicitTicketFilter("?peek=abc&period=2026-10-01&offset=0")).toBe(false);
    expect(hasExplicitTicketFilter("?view=all")).toBe(true);
    expect(hasExplicitTicketFilter("?view=11111111-1111-4111-8111-111111111111")).toBe(true);
    expect(hasExplicitTicketFilter("?q=")).toBe(true);
    expect(hasExplicitTicketFilter("?archived=exclude")).toBe(true);
    expect(hasExplicitTicketFilter("?sort=priority")).toBe(true);
    expect(hasExplicitTicketFilter("?kind=bug")).toBe(true);
  });

  it("keeps stable saved-view identity across edits, duplicates, explicit All tickets, and deletion", () => {
    const first = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Bugs",
      filters: searchSchema.parse({ kind: ["bug"] }),
      pinned: true,
      isDefault: true,
      version: 2,
    };
    const sameFilters = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Sprint bugs",
      filters: searchSchema.parse({ kind: ["bug"] }),
      pinned: false,
      isDefault: false,
      version: 1,
    };
    // Explicit view ID picks the exact view even when another view shares the same filters.
    expect(
      resolveActiveView(
        [first, sameFilters],
        searchSchema.parse({ kind: ["bug"], view: sameFilters.id }),
      ),
    ).toEqual({ activeView: sameFilters, modified: false });
    // Modifying filters while bound to a view ID preserves identity and flags it modified.
    expect(
      resolveActiveView(
        [first, sameFilters],
        searchSchema.parse({ kind: ["bug"], difficulty: ["high"], view: first.id }),
      ),
    ).toEqual({ activeView: first, modified: true });
    // Explicit view=all stays on All tickets even when a view has empty filters.
    const emptyView = {
      ...sameFilters,
      id: "33333333-3333-4333-8333-333333333333",
      filters: searchSchema.parse({}),
    };
    expect(resolveActiveView([emptyView], searchSchema.parse({ view: "all" }))).toEqual({
      activeView: undefined,
      modified: false,
    });
    // A deleted view ID falls back safely to filter matching (or custom/all).
    expect(
      resolveActiveView(
        [first],
        searchSchema.parse({ kind: ["bug"], view: "44444444-4444-4444-8444-444444444444" }),
      ),
    ).toEqual({ activeView: first, modified: false });
    expect(
      resolveActiveView(
        [first],
        searchSchema.parse({ kind: ["chore"], view: "44444444-4444-4444-8444-444444444444" }),
      ),
    ).toEqual({ activeView: undefined, modified: false });
  });
});
