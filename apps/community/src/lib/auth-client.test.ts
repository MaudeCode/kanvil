import { describe, expect, it } from "vite-plus/test";
import { t } from "@kanvil/contracts/i18n";
import {
  clearPrivateCommunityAuthCache,
  COMMUNITY_AUTH_ERROR_STORAGE_KEY,
  COMMUNITY_AUTH_STORAGE_PREFIX,
  COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY,
  COMMUNITY_PENDING_OAUTH_STORAGE_KEY,
  COMMUNITY_PENDING_SUBMIT_STORAGE_KEY,
  formatCommunityError,
  mapCommunityAuthError,
  readPendingMagicLink,
  sanitizeReturnPath,
  savePendingMagicLink,
} from "./auth-client.ts";
import { getSeededBoard, seedCachedBoards } from "./portal-cache.ts";

describe("community auth client helpers", () => {
  it("preserves safe local return paths with board filters while refusing external redirects", () => {
    expect(sanitizeReturnPath("/xenon?status=planned&sort=recent")).toBe(
      "/xenon?status=planned&sort=recent",
    );
    expect(
      sanitizeReturnPath(
        "/xenon?status=shipped&convexAuthCode=secret&convexAuthError=access_denied&error=access_denied&error_description=x",
      ),
    ).toBe("/xenon?status=shipped");
    // Generic non-auth query params like `code` or `mode` are preserved.
    expect(sanitizeReturnPath("/xenon?status=shipped&code=demo&mode=compact")).toBe(
      "/xenon?status=shipped&code=demo&mode=compact",
    );
    expect(sanitizeReturnPath("https://evil.example/phish")).toBe("/");
    expect(sanitizeReturnPath("//evil.example/phish")).toBe("/");
    expect(sanitizeReturnPath("/\\evil.example/phish")).toBe("/");
    expect(sanitizeReturnPath("javascript:alert(1)")).toBe("/");
    expect(sanitizeReturnPath("/xenon\r\nSet-Cookie: a=1")).toBe("/");
  });

  it("maps known auth errors to localized non-leaking messages and clears only private auth storage on sign-out", () => {
    expect(mapCommunityAuthError("access_denied")).toBe(t("community.auth.error.cancelled"));
    expect(mapCommunityAuthError("expired")).toBe(t("community.auth.error.expired"));
    expect(mapCommunityAuthError("RATE_LIMITED")).toBe(t("community.auth.error.rateLimited"));
    expect(mapCommunityAuthError("EMAIL_DELIVERY_FAILED")).toBe(
      t("community.auth.error.deliveryFailed"),
    );
    expect(mapCommunityAuthError("account_not_linked")).toBe(t("community.auth.error.notLinked"));
    expect(mapCommunityAuthError("account_already_linked_to_different_user")).toBe(
      t("community.auth.error.linkedElsewhere"),
    );
    expect(mapCommunityAuthError("sign_out_failed")).toBe(t("community.auth.error.signOutFailed"));
    expect(mapCommunityAuthError("AUTH_CANCELLED")).toBe(t("community.auth.error.cancelled"));
    expect(mapCommunityAuthError("ERROR_CEREMONY_ABORTED")).toBe(
      t("community.auth.error.cancelled"),
    );
    expect(mapCommunityAuthError("INVALID_EMAIL")).toBe(t("community.auth.error.invalidEmail"));
    expect(mapCommunityAuthError("MISSING_SECRET")).toBe(
      t("community.auth.error.magicLinkWrongBrowser"),
    );
    expect(mapCommunityAuthError("INVALID_CHALLENGE")).toBe(
      t("community.auth.error.magicLinkInvalid"),
    );
    expect(mapCommunityAuthError("UNKNOWN_CREDENTIAL")).toBe(
      t("community.auth.error.passkeyNotFound"),
    );
    expect(mapCommunityAuthError("CHALLENGE_EXPIRED")).toBe(t("community.auth.error.expired"));
    expect(mapCommunityAuthError("PROTOCOL_ERROR")).toBe(t("community.auth.error.passkeyFailed"));
    expect(mapCommunityAuthError("EMAIL_TAKEN")).toBe(t("community.auth.error.linkedElsewhere"));
    expect(mapCommunityAuthError("PASSKEY_NOT_FOUND")).toBe(
      t("community.auth.error.passkeyNotFound"),
    );
    expect(mapCommunityAuthError("ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED")).toBe(
      t("community.auth.error.passkeyAlreadyRegistered"),
    );
    expect(mapCommunityAuthError("AUTHENTICATION_FAILED")).toBe(
      t("community.auth.error.passkeyFailed"),
    );
    expect(mapCommunityAuthError("raw provider stack trace")).toBe(
      t("community.auth.error.providerFailed"),
    );
    expect(formatCommunityError({ data: { code: "forbidden", message: "raw" } })).toBe(
      t("community.manage.error.forbidden"),
    );
    expect(formatCommunityError({ data: { code: "version_conflict", message: "raw" } })).toBe(
      t("community.manage.error.versionConflict"),
    );
    expect(formatCommunityError({ data: { code: "last_owner_required", message: "raw" } })).toBe(
      t("community.manage.error.lastOwnerRequired"),
    );
    expect(
      formatCommunityError({
        data: { code: "unsupported_markup", field: "summary", message: "raw" },
      }),
    ).toBe(t("community.submit.error.unsupportedMarkup"));
    expect(
      formatCommunityError({
        data: { code: "invalid_input", field: "category", message: "raw" },
      }),
    ).toBe(t("community.submit.error.invalidCategory"));
    expect(
      formatCommunityError({
        data: { code: "conflict", field: "requestId", message: "raw" },
      }),
    ).toBe(t("community.submit.error.duplicateRequest"));
    expect(
      formatCommunityError({
        data: { code: "rate_limited", retryAfterMs: 12_400, scope: "board" },
      }),
    ).toBe(t("community.manage.error.rateLimitedRetry", { seconds: 13 }));

    const localStore = new Map<string, string>([
      [`${COMMUNITY_AUTH_STORAGE_PREFIX}_cookie`, '{"token":"secret"}'],
      [COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY, '{"browserBindings":["b1"]}'],
      [`__convexAuthJWT_${COMMUNITY_AUTH_STORAGE_PREFIX}`, "jwt-token"],
      [`__convexAuthRefreshToken_${COMMUNITY_AUTH_STORAGE_PREFIX}`, "refresh-token"],
      ["kanvil-community-theme", "dark"],
    ]);
    const sessionStore = new Map<string, string>([
      [COMMUNITY_AUTH_ERROR_STORAGE_KEY, "access_denied"],
      [COMMUNITY_PENDING_SUBMIT_STORAGE_KEY, "xenon"],
      [COMMUNITY_PENDING_OAUTH_STORAGE_KEY, '{"provider":"github"}'],
    ]);
    const localMock = {
      get length() {
        return localStore.size;
      },
      key: (index: number) => [...localStore.keys()][index] ?? null,
      removeItem: (key: string) => {
        localStore.delete(key);
      },
    };
    const sessionMock = {
      removeItem: (key: string) => {
        sessionStore.delete(key);
      },
    };

    seedCachedBoards([{ slug: "xenon", name: "Xenon", summary: "Browser" }]);
    expect(getSeededBoard("xenon")?.name).toBe("Xenon");
    clearPrivateCommunityAuthCache(localMock, sessionMock);
    expect(getSeededBoard("xenon")).toBeUndefined();
    expect([...localStore.keys()]).toEqual(["kanvil-community-theme"]);
    expect(sessionStore.size).toBe(0);
  });

  it("retains the last 3 magic-link browser bindings and expires stale entries after TTL", () => {
    const store = new Map<string, string>();
    const originalWindow = globalThis.window;
    const mockStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    };
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: mockStorage },
      configurable: true,
      writable: true,
    });
    try {
      savePendingMagicLink({ browserBinding: "b1", mode: "sign-in", returnPath: "/xenon" });
      savePendingMagicLink({ browserBinding: "b2", mode: "sign-in", returnPath: "/xenon" });
      savePendingMagicLink({ browserBinding: "b3", mode: "sign-in", returnPath: "/xenon" });
      savePendingMagicLink({ browserBinding: "b4", mode: "sign-in", returnPath: "/xenon" });
      const pending = readPendingMagicLink();
      expect(pending?.browserBindings).toEqual(["b4", "b3", "b2"]);

      // Expired entries are rejected and removed from storage.
      store.set(
        COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY,
        JSON.stringify({
          browserBindings: ["expired-binding"],
          mode: "sign-in",
          returnPath: "/xenon",
          expiresAt: Date.now() - 1_000,
        }),
      );
      expect(readPendingMagicLink()).toBeNull();
      expect(store.has(COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY)).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });
});
