import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { api } from "../../convex/_generated/api";
import { exampleFeedbackItems } from "../../convex/exampleContent.ts";
import {
  PortalCacheScopeContext,
  buildScopedCacheKey,
  clearPortalCache,
  getSeededItem,
  portalCaches,
  seedCachedItems,
  useCachedQuery,
} from "./portal-cache.ts";

vi.mock("convex/react", () => ({
  useQuery: () => undefined,
}));

function PreferencesProbe() {
  const prefs = useCachedQuery(
    api.notifications.getPreferences,
    {},
    portalCaches.notificationPrefs,
  );
  return <div>{prefs ? `email:${String(prefs.emailEnabled)}` : "loading"}</div>;
}

describe("community viewer-scoped portal cache", () => {
  afterEach(() => {
    clearPortalCache();
  });

  it("isolates cached query entries by viewer scope and clears them on sign-out or viewer switch", () => {
    const aliceKey = buildScopedCacheKey("user:alice", api.notifications.getPreferences, {});
    const bobKey = buildScopedCacheKey("user:bob", api.notifications.getPreferences, {});
    expect(aliceKey).toBeTruthy();
    expect(bobKey).toBeTruthy();
    expect(aliceKey).not.toBe(bobKey);
    expect(buildScopedCacheKey("user:alice", api.notifications.getPreferences, "skip")).toBeNull();

    portalCaches.notificationPrefs.set(aliceKey!, {
      emailEnabled: true,
      newReplyEnabled: true,
      statusChangeEnabled: true,
      releasePublishedEnabled: true,
      mailConfigured: true,
    });

    // Alice sees her cached snapshot immediately while the live query loads.
    const aliceHtml = renderToStaticMarkup(
      <PortalCacheScopeContext.Provider value="user:alice">
        <PreferencesProbe />
      </PortalCacheScopeContext.Provider>,
    );
    expect(aliceHtml).toContain("email:true");

    // Switching to another signed-in user or guest must never return Alice's cached entry.
    const bobHtml = renderToStaticMarkup(
      <PortalCacheScopeContext.Provider value="user:bob">
        <PreferencesProbe />
      </PortalCacheScopeContext.Provider>,
    );
    expect(bobHtml).toContain("loading");
    expect(bobHtml).not.toContain("email:true");

    const guestHtml = renderToStaticMarkup(
      <PortalCacheScopeContext.Provider value="guest">
        <PreferencesProbe />
      </PortalCacheScopeContext.Provider>,
    );
    expect(guestHtml).toContain("loading");

    // Clearing the cache removes Alice's entry too.
    clearPortalCache();
    const aliceAfterClear = renderToStaticMarkup(
      <PortalCacheScopeContext.Provider value="user:alice">
        <PreferencesProbe />
      </PortalCacheScopeContext.Provider>,
    );
    expect(aliceAfterClear).toContain("loading");
  });

  it("strips viewer-specific vote state from seeded items", () => {
    const sample = exampleFeedbackItems[0]!;
    seedCachedItems([{ ...sample, viewerVote: "up" }]);
    expect(getSeededItem(sample.projectSlug, sample.slug)?.viewerVote).toBeNull();
  });
});
