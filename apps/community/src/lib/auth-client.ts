import { convexClient, crossDomainClient } from "@convex-dev/better-auth/client/plugins";
import { emailOTPClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { t } from "@kanvil/contracts/i18n";

export const COMMUNITY_AUTH_BASE_PATH = "/api/community-auth";
export const COMMUNITY_AUTH_STORAGE_PREFIX = "kanvil-community-auth";
export const COMMUNITY_AUTH_ERROR_STORAGE_KEY = `${COMMUNITY_AUTH_STORAGE_PREFIX}_error`;

const transientAuthParams = ["ott", "error", "error_description"] as const;

function hasUnsafeReturnChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

export function sanitizeReturnPath(raw: string | null | undefined, fallback = "/"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return fallback;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return fallback;
  }
  if (hasUnsafeReturnChars(trimmed)) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://community.invalid");
  } catch {
    return fallback;
  }
  if (parsed.origin !== "https://community.invalid") return fallback;
  for (const key of transientAuthParams) {
    parsed.searchParams.delete(key);
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function currentSafeReturnPath(
  loc: Pick<Location, "pathname" | "search" | "hash"> = window.location,
): string {
  return sanitizeReturnPath(`${loc.pathname}${loc.search}${loc.hash}`);
}

export function mapCommunityAuthError(codeOrMessage: string | null | undefined): string {
  const normalized = (codeOrMessage ?? "").trim().toLowerCase();
  if (!normalized) return t("community.auth.error.providerFailed");
  if (normalized === "access_denied" || normalized.includes("cancel")) {
    return t("community.auth.error.cancelled");
  }
  if (
    normalized === "otp_expired" ||
    normalized === "state_mismatch" ||
    normalized === "invalid_state" ||
    normalized === "expired" ||
    normalized.includes("expired")
  ) {
    return t("community.auth.error.expired");
  }
  if (normalized === "invalid_otp" || normalized.includes("invalid otp")) {
    return t("community.auth.error.invalidCode");
  }
  if (normalized === "too_many_attempts" || normalized.includes("too many attempts")) {
    return t("community.auth.error.tooManyAttempts");
  }
  if (normalized === "rate_limited" || normalized.includes("too many")) {
    return t("community.auth.error.rateLimited");
  }
  if (normalized === "email_delivery_failed") {
    return t("community.auth.error.deliveryFailed");
  }
  if (normalized === "account_not_linked" || normalized.includes("account not linked")) {
    return t("community.auth.error.notLinked");
  }
  if (
    normalized === "account_already_linked_to_different_user" ||
    normalized.includes("already linked")
  ) {
    return t("community.auth.error.linkedElsewhere");
  }
  if (normalized === "email_not_verified") {
    return t("community.auth.error.emailNotVerified");
  }
  if (normalized === "invalid_display_name") {
    return t("community.auth.error.invalidDisplayName");
  }
  if (normalized === "sign_out_failed") {
    return t("community.auth.error.signOutFailed");
  }
  return t("community.auth.error.providerFailed");
}

export function extractAuthErrorCode(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    const code: unknown = Reflect.get(error, "code");
    if (typeof code === "string" && code.trim()) return code;
    const data: unknown = Reflect.get(error, "data");
    if (typeof data === "string" && data.trim()) return data;
    const message: unknown = Reflect.get(error, "message");
    if (typeof message === "string" && message.trim()) return message;
  }
  return "";
}

export function clearPrivateCommunityAuthCache(
  local: Pick<Storage, "length" | "key" | "removeItem"> | undefined = typeof window === "undefined"
    ? undefined
    : window.localStorage,
  session: Pick<Storage, "removeItem"> | undefined = typeof window === "undefined"
    ? undefined
    : window.sessionStorage,
): void {
  if (local) {
    const keysToRemove: string[] = [];
    for (let i = 0; i < local.length; i++) {
      const key = local.key(i);
      if (key && key.startsWith(COMMUNITY_AUTH_STORAGE_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      local.removeItem(key);
    }
  }
  session?.removeItem(COMMUNITY_AUTH_ERROR_STORAGE_KEY);
}

export function readAndConsumeCallbackAuthError(): string | null {
  if (typeof window === "undefined") return null;
  const url = new URL(window.location.href);
  const urlError = url.searchParams.get("error");
  if (urlError) {
    url.searchParams.delete("error");
    url.searchParams.delete("error_description");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    try {
      window.sessionStorage.setItem(COMMUNITY_AUTH_ERROR_STORAGE_KEY, urlError);
    } catch {
      // Ignore storage failures in restricted browsing modes.
    }
    return urlError;
  }
  try {
    return window.sessionStorage.getItem(COMMUNITY_AUTH_ERROR_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearStoredCallbackAuthError(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(COMMUNITY_AUTH_ERROR_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export function createCommunityAuthClient(convexSiteUrl: string) {
  return createAuthClient({
    baseURL: convexSiteUrl,
    basePath: COMMUNITY_AUTH_BASE_PATH,
    plugins: [
      emailOTPClient(),
      convexClient(),
      crossDomainClient({
        storagePrefix: COMMUNITY_AUTH_STORAGE_PREFIX,
        disableCache: true,
      }),
    ],
  });
}

export type CommunityAuthClient = ReturnType<typeof createCommunityAuthClient>;
