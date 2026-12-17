import { describe, expect, it } from "vite-plus/test";
import { t } from "@kanvil/contracts/i18n";
import {
  clearPrivateCommunityAuthCache,
  COMMUNITY_AUTH_ERROR_STORAGE_KEY,
  COMMUNITY_AUTH_STORAGE_PREFIX,
  COMMUNITY_PENDING_SUBMIT_STORAGE_KEY,
  extractOtpChallenge,
  formatCommunityError,
  mapCommunityAuthError,
  sanitizeReturnPath,
} from "./auth-client.ts";

describe("community auth client helpers", () => {
  it("preserves safe local return paths with board filters while refusing external redirects", () => {
    expect(sanitizeReturnPath("/xenon?status=planned&sort=recent")).toBe(
      "/xenon?status=planned&sort=recent",
    );
    expect(
      sanitizeReturnPath(
        "/xenon?status=shipped&ott=secret&error=access_denied&error_description=x",
      ),
    ).toBe("/xenon?status=shipped");
    expect(sanitizeReturnPath("https://evil.example/phish")).toBe("/");
    expect(sanitizeReturnPath("//evil.example/phish")).toBe("/");
    expect(sanitizeReturnPath("/\\evil.example/phish")).toBe("/");
    expect(sanitizeReturnPath("javascript:alert(1)")).toBe("/");
    expect(sanitizeReturnPath("/xenon\r\nSet-Cookie: a=1")).toBe("/");
  });

  it("maps known auth errors to localized non-leaking messages and clears only private auth storage on sign-out", () => {
    expect(mapCommunityAuthError("access_denied")).toBe(t("community.auth.error.cancelled"));
    expect(mapCommunityAuthError("OTP_EXPIRED")).toBe(t("community.auth.error.expired"));
    expect(mapCommunityAuthError("INVALID_OTP")).toBe(t("community.auth.error.invalidCode"));
    expect(mapCommunityAuthError("TOO_MANY_ATTEMPTS")).toBe(
      t("community.auth.error.tooManyAttempts"),
    );
    expect(mapCommunityAuthError("RATE_LIMITED")).toBe(t("community.auth.error.rateLimited"));
    expect(mapCommunityAuthError("EMAIL_DELIVERY_FAILED")).toBe(
      t("community.auth.error.deliveryFailed"),
    );
    expect(mapCommunityAuthError("account_not_linked")).toBe(t("community.auth.error.notLinked"));
    expect(mapCommunityAuthError("account_already_linked_to_different_user")).toBe(
      t("community.auth.error.linkedElsewhere"),
    );
    expect(mapCommunityAuthError("sign_out_failed")).toBe(t("community.auth.error.signOutFailed"));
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
      [`${COMMUNITY_AUTH_STORAGE_PREFIX}_session_data`, '{"user":{"email":"a@b.test"}}'],
      ["kanvil-community-theme", "dark"],
    ]);
    const sessionStore = new Map<string, string>([
      [COMMUNITY_AUTH_ERROR_STORAGE_KEY, "access_denied"],
      [COMMUNITY_PENDING_SUBMIT_STORAGE_KEY, "xenon"],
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

    clearPrivateCommunityAuthCache(localMock, sessionMock);
    expect([...localStore.keys()]).toEqual(["kanvil-community-theme"]);
    expect(sessionStore.size).toBe(0);

    expect(extractOtpChallenge({ success: true, challenge: "  abc123  " })).toBe("abc123");
    expect(extractOtpChallenge({ success: true, challenge: "   " })).toBeNull();
    expect(extractOtpChallenge({ success: true })).toBeNull();
    expect(extractOtpChallenge(null)).toBeNull();
  });
});
