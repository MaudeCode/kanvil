import { createContext, useContext, useEffect, useMemo } from "react";
import { useQuery, type ConvexReactClient } from "convex/react";
import {
  getFunctionName,
  type FunctionArgs,
  type FunctionReference,
  type FunctionReturnType,
} from "convex/server";
import { api } from "../../convex/_generated/api";
import type { FeedbackItem, PortalBoard } from "../../convex/exampleContent.ts";
import { COMMUNITY_QUERY_LIMITS } from "../../convex/policy.ts";
import {
  parsePortalLocation,
  sanitizeBoardCategoryParam,
  sanitizeBoardSearchInput,
} from "./filters.ts";

const MAX_CACHE_ENTRIES = 80;
const PREWARM_EXTEND_MS = 8_000;

interface Clearable {
  clear(): void;
}

const registeredCaches = new Set<Clearable>();

class BoundedCache<K, V> {
  private readonly map = new Map<K, V>();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
    registeredCaches.add(this);
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.limit) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    this.map.clear();
  }
}

export function createQueryCache<Query extends FunctionReference<"query">>(
  limit = MAX_CACHE_ENTRIES,
): BoundedCache<string, FunctionReturnType<Query>> {
  return new BoundedCache<string, FunctionReturnType<Query>>(limit);
}

export const portalCaches = {
  boardPage: createQueryCache<typeof api.portal.getBoard>(),
  boardItem: createQueryCache<typeof api.portal.getItem>(),
  itemSubscription: createQueryCache<typeof api.notifications.getItemSubscription>(),
  comments: createQueryCache<typeof api.comments.list>(),
  manageOverview: createQueryCache<typeof api.access.managementOverview>(4),
  moderationQueue: createQueryCache<typeof api.moderation.listQueue>(),
  boardSuspensions: createQueryCache<typeof api.moderation.listBoardSuspensions>(),
  operatorDeliveries: createQueryCache<typeof api.notifications.listOperatorDeliveries>(),
  auditLogs: createQueryCache<typeof api.access.listAuditLogs>(),
  followingList: createQueryCache<typeof api.notifications.listMySubscriptions>(),
  notificationPrefs: createQueryCache<typeof api.notifications.getPreferences>(4),
};

const itemSeedCache = new BoundedCache<string, FeedbackItem>(MAX_CACHE_ENTRIES * 2);
const boardSeedCache = new BoundedCache<string, PortalBoard>(MAX_CACHE_ENTRIES);

export function seedCachedItems(items: readonly FeedbackItem[]): void {
  for (const item of items) {
    // Strip viewer-specific vote state so seeded item metadata can never bleed across users.
    itemSeedCache.set(`${item.projectSlug}/${item.slug}`, {
      ...item,
      viewerVote: null,
    });
  }
}

export function getSeededItem(boardSlug: string, itemSlug: string): FeedbackItem | undefined {
  return itemSeedCache.get(`${boardSlug}/${itemSlug}`);
}

export function seedCachedBoards(boards: readonly PortalBoard[]): void {
  for (const board of boards) {
    boardSeedCache.set(board.slug, board);
  }
}

export function getSeededBoard(boardSlug: string): PortalBoard | undefined {
  return boardSeedCache.get(boardSlug);
}

const prewarmedRecently = new Map<string, number>();

export function clearPortalCache(): void {
  for (const cache of registeredCaches) {
    cache.clear();
  }
  prewarmedRecently.clear();
}

export const PortalCacheScopeContext = createContext<string>("guest");

export function buildScopedCacheKey<Query extends FunctionReference<"query">>(
  viewerScope: string,
  query: Query,
  args: FunctionArgs<Query> | "skip",
): string | null {
  if (args === "skip") return null;
  return `${viewerScope}::${getFunctionName(query)}::${JSON.stringify(args)}`;
}

/**
 * Wraps Convex `useQuery` with a typed in-memory warm cache scoped by the active
 * viewer identity, function name, and serialized args so switching tabs, routes,
 * or admin sections renders the last known snapshot for the current viewer
 * immediately on frame 0 without leaking data across sign-outs or account changes.
 */
export function useCachedQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
  cache: BoundedCache<string, FunctionReturnType<Query>>,
): FunctionReturnType<Query> | undefined {
  const viewerScope = useContext(PortalCacheScopeContext);
  const skipped = args === "skip";
  const scopedKey = buildScopedCacheKey(viewerScope, query, args);
  const live = useQuery(query, args);
  const cached = useMemo(() => (scopedKey ? cache.get(scopedKey) : undefined), [cache, scopedKey]);

  useEffect(() => {
    if (scopedKey && live !== undefined) {
      cache.set(scopedKey, live);
    }
  }, [cache, scopedKey, live]);

  if (skipped) return undefined;
  return live !== undefined ? live : cached;
}

function shouldPrewarm(key: string): boolean {
  const now = Date.now();
  const prev = prewarmedRecently.get(key);
  if (prev !== undefined && now - prev < 3_000) return false;
  prewarmedRecently.set(key, now);
  if (prewarmedRecently.size > 120) {
    const oldest = prewarmedRecently.keys().next().value;
    if (oldest !== undefined) prewarmedRecently.delete(oldest);
  }
  return true;
}

export function prewarmPortalRoute(
  convexClient: ConvexReactClient | null | undefined,
  href: string,
  options?: {
    configured?: boolean;
    onPreloadChunk?: (kind: "item" | "manage" | "following" | "unsubscribe") => void;
  },
): void {
  if (!href || href.startsWith("#")) return;
  let url: URL;
  try {
    url = new URL(
      href,
      typeof window === "undefined" ? "http://localhost" : window.location.origin,
    );
  } catch {
    return;
  }
  if (typeof window !== "undefined" && url.origin !== window.location.origin) return;

  const target = parsePortalLocation(url.pathname, url.search);
  const prewarmKey = `${url.pathname}${url.search}`;
  if (!shouldPrewarm(prewarmKey)) return;

  if (target.kind === "item") {
    options?.onPreloadChunk?.("item");
  } else if (target.kind === "manage") {
    options?.onPreloadChunk?.("manage");
  } else if (target.kind === "following") {
    options?.onPreloadChunk?.("following");
  } else if (target.kind === "unsubscribe") {
    options?.onPreloadChunk?.("unsubscribe");
  }

  if (!convexClient || !options?.configured) return;

  try {
    if (target.kind === "board") {
      const pageLimit =
        target.view === "feedback"
          ? COMMUNITY_QUERY_LIMITS.defaultBoardItemsLimit
          : COMMUNITY_QUERY_LIMITS.maxBoardItemsLimit;
      const safeQuery = sanitizeBoardSearchInput(target.q).trim();
      const safeCategory = target.category ? sanitizeBoardCategoryParam(target.category) : null;
      const args =
        target.view === "changelog"
          ? {
              slug: target.boardSlug,
              status: "shipped" as const,
              limit: pageLimit,
            }
          : {
              slug: target.boardSlug,
              sort: target.view === "feedback" ? target.sort : ("recent" as const),
              ...(safeQuery ? { q: safeQuery } : {}),
              ...(target.status ? { status: target.status } : {}),
              ...(target.itemKind ? { kind: target.itemKind } : {}),
              ...(safeCategory ? { category: safeCategory } : {}),
              limit: pageLimit,
            };
      convexClient.prewarmQuery({
        query: api.portal.getBoard,
        args,
        extendSubscriptionFor: PREWARM_EXTEND_MS,
      });
    } else if (target.kind === "item") {
      convexClient.prewarmQuery({
        query: api.portal.getItem,
        args: { boardSlug: target.boardSlug, itemSlug: target.itemSlug },
        extendSubscriptionFor: PREWARM_EXTEND_MS,
      });
      convexClient.prewarmQuery({
        query: api.comments.list,
        args: {
          boardSlug: target.boardSlug,
          itemSlug: target.itemSlug,
          limit: COMMUNITY_QUERY_LIMITS.defaultCommentsLimit,
        },
        extendSubscriptionFor: PREWARM_EXTEND_MS,
      });
    } else if (target.kind === "manage") {
      convexClient.prewarmQuery({
        query: api.access.managementOverview,
        args: {},
        extendSubscriptionFor: PREWARM_EXTEND_MS,
      });
      convexClient.prewarmQuery({
        query: api.moderation.listQueue,
        args: { disposition: "open", limit: 25 },
        extendSubscriptionFor: PREWARM_EXTEND_MS,
      });
    } else if (target.kind === "following") {
      convexClient.prewarmQuery({
        query: api.notifications.listMySubscriptions,
        args: { limit: 25 },
        extendSubscriptionFor: PREWARM_EXTEND_MS,
      });
      convexClient.prewarmQuery({
        query: api.notifications.getPreferences,
        args: {},
        extendSubscriptionFor: PREWARM_EXTEND_MS,
      });
    }
  } catch {
    // Prewarming is purely opportunistic.
  }
}
