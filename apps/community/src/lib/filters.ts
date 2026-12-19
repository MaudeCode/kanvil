import {
  feedbackKinds,
  feedbackSorts,
  moderationDispositions,
  moderationQueueFilterTypes,
  notificationDeliveryStatuses,
  type BoardVotingMode,
  type FeedbackItem,
  type FeedbackKind,
  type FeedbackSort,
  type FeedbackStatus,
  type ModerationDisposition,
  type ModerationQueueFilterType,
  type NotificationDeliveryStatus,
  type PortalBoard,
  type ViewerVote,
} from "../../convex/exampleContent.ts";
import {
  COMMUNITY_INPUT_LIMITS,
  communityAuditActions,
  matchesSearchTokens,
  tokenizeSearchText,
  type CommunityAuditAction,
} from "../../convex/policy.ts";

export {
  feedbackKinds,
  feedbackSorts,
  moderationDispositions,
  moderationQueueFilterTypes,
  notificationDeliveryStatuses,
  type FeedbackSort,
  type ModerationDisposition,
  type ModerationQueueFilterType,
  type NotificationDeliveryStatus,
};

export const feedbackStatuses: readonly FeedbackStatus[] = [
  "under_review",
  "planned",
  "in_progress",
  "shipped",
];

export const portalViews = ["feedback", "roadmap", "changelog"] as const;
export type PortalView = (typeof portalViews)[number];

export const manageSections = [
  "moderation",
  "boards",
  "accounts",
  "limits",
  "notifications",
  "audit",
] as const;
export type ManageSection = (typeof manageSections)[number];

export interface BoardFilterState {
  sort: FeedbackSort;
  q: string;
  status: FeedbackStatus | null;
  itemKind: FeedbackKind | null;
  category: string | null;
}

export interface ManageFilterState {
  section: ManageSection;
  boardDetailSlug?: string | null;
  q: string;
  board: string | null;
  action: CommunityAuditAction | null;
  type: ModerationQueueFilterType | null;
  disposition: ModerationDisposition | null;
  deliveryStatus: NotificationDeliveryStatus | null;
}

export interface FollowingFilterState {
  q: string;
  board: string | null;
}

export type PortalRouteState =
  | { kind: "directory"; q: string }
  | ({ kind: "manage" } & ManageFilterState)
  | ({ kind: "following" } & FollowingFilterState)
  | { kind: "unsubscribe"; token: string }
  | { kind: "sign-in-with-link"; code: string; mode: "sign-in" | "link" }
  | ({ kind: "board"; boardSlug: string; view: PortalView } & BoardFilterState)
  | { kind: "item"; boardSlug: string; itemSlug: string };

const isFeedbackStatus = (value: string | null): value is FeedbackStatus =>
  feedbackStatuses.some((candidate) => candidate === value);

const isFeedbackKind = (value: string | null): value is FeedbackKind =>
  feedbackKinds.some((candidate) => candidate === value);

const isFeedbackSort = (value: string | null): value is FeedbackSort =>
  feedbackSorts.some((candidate) => candidate === value);

const isAuditAction = (value: string | null): value is CommunityAuditAction =>
  communityAuditActions.some((candidate) => candidate === value);

const isModerationFilterType = (value: string | null): value is ModerationQueueFilterType =>
  moderationQueueFilterTypes.some((candidate) => candidate === value);

const isModerationDisposition = (value: string | null): value is ModerationDisposition =>
  moderationDispositions.some((candidate) => candidate === value);

const isNotificationDeliveryStatus = (value: string | null): value is NotificationDeliveryStatus =>
  notificationDeliveryStatuses.some((candidate) => candidate === value);

const isManageSection = (value: string | undefined): value is ManageSection =>
  manageSections.some((candidate) => candidate === value);

export const managePath = "/manage";
export function manageSectionPath(section: ManageSection, boardDetailSlug?: string | null): string {
  if (section === "boards" && boardDetailSlug) {
    return `${managePath}/boards/${encodeURIComponent(boardDetailSlug)}`;
  }
  return section === "moderation" ? managePath : `${managePath}/${section}`;
}
export const followingPath = "/following";
export const unsubscribePath = "/unsubscribe";
export const signInWithLinkPath = "/sign-in-with-link";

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

const commentHashIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;

export function commentAnchorId(commentId: string): string {
  return `comment-${commentId}`;
}

export function commentPath(boardSlug: string, itemSlug: string, commentId: string): string {
  return `${itemPath(boardSlug, itemSlug)}#${commentAnchorId(encodeURIComponent(commentId))}`;
}

export function parseCommentHash(hash: string): string | null {
  const normalized = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!normalized.startsWith("comment-")) return null;
  const rawId = decodeSegment(normalized.slice("comment-".length)).trim();
  if (!rawId || !commentHashIdPattern.test(rawId)) return null;
  return rawId;
}

export function sanitizeBoardSearchInput(raw: string): string {
  let clean = "";
  for (let i = 0; i < raw.length && clean.length < COMMUNITY_INPUT_LIMITS.searchQueryMax; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      clean += raw[i] ?? "";
    }
  }
  return clean;
}

export function sanitizeBoardCategoryParam(raw: string): string | null {
  let clean = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      clean += raw[i] ?? "";
    }
  }
  const normalized = clean
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, COMMUNITY_INPUT_LIMITS.feedbackCategoryMax)
    .trim();
  return normalized.length > 0 ? normalized : null;
}

export function parsePortalLocation(pathname: string, search: string): PortalRouteState {
  const params = new URLSearchParams(search);
  const q = sanitizeBoardSearchInput(params.get("q") ?? "").trim();
  const segments = pathname.split("/").filter(Boolean).map(decodeSegment);

  if (segments.length === 0) {
    return { kind: "directory", q };
  }

  if (segments[0] === "manage") {
    const rawBoard = params.get("board")?.trim() ?? "";
    const rawAction = params.get("action");
    const rawType = params.get("type");
    const rawDisposition = params.get("disposition");
    const rawDeliveryStatus = params.get("deliveryStatus");
    const action = isAuditAction(rawAction) ? rawAction : null;
    const type = isModerationFilterType(rawType) ? rawType : null;
    const disposition = isModerationDisposition(rawDisposition) ? rawDisposition : null;
    const deliveryStatus = isNotificationDeliveryStatus(rawDeliveryStatus)
      ? rawDeliveryStatus
      : null;
    const explicitSection = isManageSection(segments[1]) ? segments[1] : null;
    const boardDetailSlug =
      explicitSection === "boards" && segments[2] ? segments[2].trim() || null : null;
    const inferredSection: ManageSection =
      explicitSection ??
      (type || disposition
        ? "moderation"
        : deliveryStatus
          ? "notifications"
          : action
            ? "audit"
            : "moderation");
    return {
      kind: "manage",
      section: inferredSection,
      ...(boardDetailSlug ? { boardDetailSlug } : {}),
      q,
      board: rawBoard.length > 0 ? rawBoard : null,
      action,
      type,
      disposition,
      deliveryStatus,
    };
  }

  if (segments[0] === "following") {
    const rawBoard = params.get("board")?.trim() ?? "";
    return {
      kind: "following",
      q,
      board: rawBoard.length > 0 ? rawBoard : null,
    };
  }

  if (segments[0] === "unsubscribe") {
    const token = (params.get("token") ?? "").trim();
    return {
      kind: "unsubscribe",
      token,
    };
  }

  if (segments[0] === "sign-in-with-link") {
    const code = (params.get("code") ?? "").trim();
    const mode = params.get("mode") === "link" ? "link" : "sign-in";
    return {
      kind: "sign-in-with-link",
      code,
      mode,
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
  const rawKind = params.get("kind");
  const category = sanitizeBoardCategoryParam(params.get("category") ?? "");

  return {
    kind: "board",
    boardSlug,
    view,
    sort: isFeedbackSort(rawSort) ? rawSort : "recent",
    q,
    status: isFeedbackStatus(rawStatus) ? rawStatus : null,
    itemKind: isFeedbackKind(rawKind) ? rawKind : null,
    category,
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
    const base = manageSectionPath(state.section, state.boardDetailSlug);
    if (state.q.trim()) params.set("q", state.q.trim());
    if (state.board) params.set("board", state.board);
    if (state.action) params.set("action", state.action);
    if (state.type) params.set("type", state.type);
    if (state.disposition) params.set("disposition", state.disposition);
    if (state.deliveryStatus) params.set("deliveryStatus", state.deliveryStatus);
    const query = params.toString();
    return query ? `${base}?${query}` : base;
  }

  if (state.kind === "following") {
    if (state.q.trim()) params.set("q", state.q.trim());
    if (state.board) params.set("board", state.board);
    const query = params.toString();
    return query ? `${followingPath}?${query}` : followingPath;
  }

  if (state.kind === "unsubscribe") {
    if (state.token.trim()) params.set("token", state.token.trim());
    const query = params.toString();
    return query ? `${unsubscribePath}?${query}` : unsubscribePath;
  }

  if (state.kind === "sign-in-with-link") {
    if (state.mode === "link") params.set("mode", "link");
    if (state.code.trim()) params.set("code", state.code.trim());
    const query = params.toString();
    return query ? `${signInWithLinkPath}?${query}` : signInWithLinkPath;
  }

  if (state.kind === "item") {
    return itemPath(state.boardSlug, state.itemSlug);
  }

  const path = boardPath(state.boardSlug, state.view);
  if (state.view === "feedback" || state.view === "roadmap") {
    if (state.view === "feedback" && state.sort !== "recent") params.set("sort", state.sort);
    if (state.q.trim()) params.set("q", state.q.trim());
    if (state.status) params.set("status", state.status);
    if (state.itemKind) params.set("kind", state.itemKind);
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

function compareItemIdDesc(a: FeedbackItem, b: FeedbackItem): number {
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

export function applyLocalDemoVote(
  item: FeedbackItem,
  demoVote: ViewerVote,
  votingMode: BoardVotingMode = "positive",
): FeedbackItem {
  if (votingMode === "disabled") {
    return {
      ...item,
      votes: 0,
      upvotes: 0,
      downvotes: 0,
      affectedCount: 0,
      netScore: 0,
      trendingScore: 0,
      viewerVote: null,
    };
  }
  const effectiveVote: ViewerVote =
    demoVote === "down" && (votingMode !== "up_down" || item.kind === "bug") ? null : demoVote;
  if (!effectiveVote) return item;
  const delta = effectiveVote === "up" ? 1 : -1;
  const upvotes = item.upvotes + (effectiveVote === "up" ? 1 : 0);
  const downvotes = item.downvotes + (effectiveVote === "down" ? 1 : 0);
  const netScore = item.netScore + delta;
  return {
    ...item,
    votes: netScore,
    upvotes,
    downvotes,
    affectedCount: item.kind === "bug" ? upvotes : 0,
    netScore,
    trendingScore: item.trendingScore + delta,
    viewerVote: effectiveVote,
  };
}

export function sortFeedbackItems(
  items: readonly FeedbackItem[],
  sort: FeedbackSort,
  demoVotes: ReadonlyMap<string, ViewerVote> = new Map(),
): FeedbackItem[] {
  const adjusted =
    demoVotes.size > 0
      ? items.map((item) =>
          applyLocalDemoVote(
            item,
            demoVotes.get(`${item.projectSlug}/${item.slug}`) ?? null,
            "up_down",
          ),
        )
      : [...items];
  return adjusted.toSorted((a, b) => {
    if (sort === "recent") {
      return b.createdAt - a.createdAt || compareItemIdDesc(a, b);
    }
    if (sort === "trending") {
      return (
        b.trendingScore - a.trendingScore || b.createdAt - a.createdAt || compareItemIdDesc(a, b)
      );
    }
    return b.netScore - a.netScore || b.createdAt - a.createdAt || compareItemIdDesc(a, b);
  });
}

export function filterFeedbackItems(
  items: readonly FeedbackItem[],
  state: BoardFilterState,
  demoVotes: ReadonlyMap<string, ViewerVote> = new Map(),
): FeedbackItem[] {
  const trimmedQuery = state.q.trim();
  const queryTokens = tokenizeSearchText(trimmedQuery);
  const targetCategory = state.category ? normalizeCategoryKey(state.category) : null;
  const matched = items.filter((item) => {
    if (state.status && item.status !== state.status) return false;
    if (state.itemKind && item.kind !== state.itemKind) return false;
    if (targetCategory && normalizeCategoryKey(item.category) !== targetCategory) return false;
    if (trimmedQuery.length > 0) {
      if (queryTokens.length === 0 || !matchesSearchTokens(item, queryTokens)) return false;
    }
    return true;
  });
  return sortFeedbackItems(matched, state.sort, demoVotes);
}
