import type { FeedbackItem, FeedbackStatus, PortalBoard } from "../../convex/exampleContent.ts";
import { communityAuditActions, type CommunityAuditAction } from "../../convex/policy.ts";

export const feedbackStatuses: readonly FeedbackStatus[] = [
  "under_review",
  "planned",
  "in_progress",
  "shipped",
];

export const portalViews = ["feedback", "roadmap", "changelog"] as const;
export type PortalView = (typeof portalViews)[number];

export const feedbackSorts = ["top", "recent"] as const;
export type FeedbackSort = (typeof feedbackSorts)[number];

export interface BoardFilterState {
  sort: FeedbackSort;
  q: string;
  status: FeedbackStatus | null;
  category: string | null;
}

export interface ManageFilterState {
  q: string;
  board: string | null;
  action: CommunityAuditAction | null;
}

export type PortalRouteState =
  | { kind: "directory"; q: string }
  | ({ kind: "manage" } & ManageFilterState)
  | ({ kind: "board"; boardSlug: string; view: PortalView } & BoardFilterState)
  | { kind: "item"; boardSlug: string; itemSlug: string };

const isFeedbackStatus = (value: string | null): value is FeedbackStatus =>
  feedbackStatuses.some((candidate) => candidate === value);

const isFeedbackSort = (value: string | null): value is FeedbackSort =>
  feedbackSorts.some((candidate) => candidate === value);

const isAuditAction = (value: string | null): value is CommunityAuditAction =>
  communityAuditActions.some((candidate) => candidate === value);

export const managePath = "/manage";

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function boardPath(boardSlug: string, view: PortalView = "feedback"): string {
  const base = `/${encodeURIComponent(boardSlug)}`;
  return view === "feedback" ? base : `${base}/${view}`;
}

export function itemPath(boardSlug: string, itemSlug: string): string {
  return `/${encodeURIComponent(boardSlug)}/p/${encodeURIComponent(itemSlug)}`;
}

export function parsePortalLocation(pathname: string, search: string): PortalRouteState {
  const params = new URLSearchParams(search);
  const q = params.get("q")?.trim() ?? "";
  const segments = pathname.split("/").filter(Boolean).map(decodeSegment);

  if (segments.length === 0) {
    return { kind: "directory", q };
  }

  if (segments[0] === "manage") {
    const rawBoard = params.get("board")?.trim() ?? "";
    const rawAction = params.get("action");
    return {
      kind: "manage",
      q,
      board: rawBoard.length > 0 ? rawBoard : null,
      action: isAuditAction(rawAction) ? rawAction : null,
    };
  }

  const boardSlug = segments[0] ?? "";
  if (segments[1] === "p" && segments[2]) {
    return { kind: "item", boardSlug, itemSlug: segments[2] };
  }

  const view: PortalView =
    segments[1] === "roadmap" ? "roadmap" : segments[1] === "changelog" ? "changelog" : "feedback";
  const rawSort = params.get("sort");
  const rawStatus = params.get("status");
  const rawCategory = params.get("category")?.trim() ?? "";

  return {
    kind: "board",
    boardSlug,
    view,
    sort: isFeedbackSort(rawSort) ? rawSort : "top",
    q,
    status: isFeedbackStatus(rawStatus) ? rawStatus : null,
    category: rawCategory.length > 0 ? rawCategory : null,
  };
}

export function serializePortalLocation(state: PortalRouteState): string {
  const params = new URLSearchParams();

  if (state.kind === "directory") {
    if (state.q.trim()) params.set("q", state.q.trim());
    const query = params.toString();
    return query ? `/?${query}` : "/";
  }

  if (state.kind === "manage") {
    if (state.q.trim()) params.set("q", state.q.trim());
    if (state.board) params.set("board", state.board);
    if (state.action) params.set("action", state.action);
    const query = params.toString();
    return query ? `${managePath}?${query}` : managePath;
  }

  if (state.kind === "item") {
    return itemPath(state.boardSlug, state.itemSlug);
  }

  const path = boardPath(state.boardSlug, state.view);
  if (state.view === "feedback" || state.view === "roadmap") {
    if (state.view === "feedback" && state.sort !== "top") params.set("sort", state.sort);
    if (state.q.trim()) params.set("q", state.q.trim());
    if (state.status) params.set("status", state.status);
    if (state.category) params.set("category", state.category);
  }
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

export function filterBoards(boards: readonly PortalBoard[], query: string): PortalBoard[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...boards];
  return boards.filter((board) =>
    `${board.name} ${board.summary} ${board.slug}`.toLowerCase().includes(needle),
  );
}

export function normalizeCategoryKey(value: string): string {
  return value.trim().toLowerCase();
}

export function collectBoardCategories(
  configuredCategories: readonly string[] | undefined,
  items: readonly FeedbackItem[],
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = normalizeCategoryKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(trimmed);
  };
  for (const category of configuredCategories ?? []) {
    add(category);
  }
  for (const item of items) {
    add(item.category);
  }
  return result;
}

export function filterFeedbackItems(
  items: readonly FeedbackItem[],
  state: BoardFilterState,
  votedSlugs: ReadonlySet<string> = new Set(),
): FeedbackItem[] {
  const needle = state.q.trim().toLowerCase();
  const targetCategory = state.category ? normalizeCategoryKey(state.category) : null;
  const matched = items.filter((item) => {
    if (state.status && item.status !== state.status) return false;
    if (targetCategory && normalizeCategoryKey(item.category) !== targetCategory) return false;
    if (needle) {
      const haystack =
        `${item.title} ${item.summary} ${item.category} ${item.authorName}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });
  return matched.toSorted((a, b) => {
    if (state.sort === "recent") return b.createdAt - a.createdAt;
    const votesA = a.votes + (votedSlugs.has(`${a.projectSlug}/${a.slug}`) ? 1 : 0);
    const votesB = b.votes + (votedSlugs.has(`${b.projectSlug}/${b.slug}`) ? 1 : 0);
    return votesB - votesA || b.createdAt - a.createdAt;
  });
}
