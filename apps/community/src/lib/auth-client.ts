import { convexClient, crossDomainClient } from "@convex-dev/better-auth/client/plugins";
import { emailOTPClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { t } from "@kanvil/contracts/i18n";
import { COMMUNITY_ATTACHMENT_LIMITS } from "../../convex/policy.ts";

export const COMMUNITY_AUTH_BASE_PATH = "/api/community-auth";
export const COMMUNITY_AUTH_STORAGE_PREFIX = "kanvil-community-auth";
export const COMMUNITY_AUTH_ERROR_STORAGE_KEY = `${COMMUNITY_AUTH_STORAGE_PREFIX}_error`;
export const COMMUNITY_PENDING_SUBMIT_STORAGE_KEY = `${COMMUNITY_AUTH_STORAGE_PREFIX}_pending_submit`;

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

export interface ExtractedCommunityError {
  code: string;
  retryAfterMs?: number;
  scope?: string;
  field?: string;
}

export function extractCommunityError(error: unknown): ExtractedCommunityError {
  if (!error) return { code: "" };
  if (typeof error === "string") return { code: error };
  if (typeof error === "object") {
    const data: unknown = Reflect.get(error, "data");
    if (typeof data === "object" && data !== null) {
      const dataCode: unknown = Reflect.get(data, "code");
      const retryAfterMs: unknown = Reflect.get(data, "retryAfterMs");
      const scope: unknown = Reflect.get(data, "scope");
      const field: unknown = Reflect.get(data, "field");
      if (typeof dataCode === "string" && dataCode.trim()) {
        return {
          code: dataCode.trim(),
          ...(typeof retryAfterMs === "number" ? { retryAfterMs } : {}),
          ...(typeof scope === "string" ? { scope } : {}),
          ...(typeof field === "string" ? { field } : {}),
        };
      }
    }
    if (typeof data === "string" && data.trim()) {
      return { code: data.trim() };
    }
    const code: unknown = Reflect.get(error, "code");
    if (typeof code === "string" && code.trim()) return { code: code.trim() };
    const message: unknown = Reflect.get(error, "message");
    if (typeof message === "string" && message.trim()) return { code: message.trim() };
  }
  return { code: "" };
}

export type CommunityErrorContext = "default" | "comment" | "moderation" | "merge";

export function mapCommunityAuthError(
  codeOrMessage: string | null | undefined,
  retryAfterMs?: number,
  field?: string,
  context: CommunityErrorContext = "default",
): string {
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
    if (normalized === "unsubscribe_token_expired") {
      return t("community.notifications.error.unsubscribeExpired");
    }
    if (normalized === "bootstrap_token_expired") {
      return t("community.manage.error.bootstrapExpired");
    }
    return t("community.auth.error.expired");
  }
  if (normalized === "invalid_otp" || normalized.includes("invalid otp")) {
    return t("community.auth.error.invalidCode");
  }
  if (normalized === "too_many_attempts" || normalized.includes("too many attempts")) {
    return t("community.auth.error.tooManyAttempts");
  }
  if (normalized === "rate_limited" || normalized.includes("too many")) {
    if (typeof retryAfterMs === "number" && retryAfterMs > 0) {
      return t("community.manage.error.rateLimitedRetry", {
        seconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      });
    }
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
  if (normalized === "unauthenticated") {
    return t("community.manage.error.unauthenticated");
  }
  if (normalized === "account_suspended") {
    return t("community.manage.error.accountSuspended");
  }
  if (normalized === "forbidden") {
    return t("community.manage.error.forbidden");
  }
  if (normalized === "not_found") {
    return t("community.manage.error.notFound");
  }
  if (normalized === "unsupported_markup") {
    return t("community.submit.error.unsupportedMarkup");
  }
  if (normalized === "invalid_input") {
    if (field === "category") {
      return t("community.submit.error.invalidCategory");
    }
    if (field === "direction") {
      return t("community.feedback.voteDirectionDisallowed");
    }
    if (field === "reason") {
      return t("community.moderation.error.reasonInvalid");
    }
    return t("community.manage.error.invalidInput");
  }
  if (normalized === "file_too_large") {
    return t("community.attachments.error.tooLarge", {
      maxMb: Math.round(COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes / (1024 * 1024)),
    });
  }
  if (normalized === "unsupported_image_format") {
    return t("community.attachments.error.unsupportedFormat");
  }
  if (normalized === "invalid_image") {
    return t("community.attachments.error.invalidImage");
  }
  if (normalized === "active_content_rejected") {
    return t("community.attachments.error.activeContent");
  }
  if (normalized === "attachment_limit_reached") {
    return t("community.attachments.error.limitReached", {
      max: COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerSubmission,
    });
  }
  if (normalized === "attachment_quota_exceeded") {
    return t("community.attachments.error.quotaExceeded");
  }
  if (normalized === "conflict") {
    if (field === "attachments") {
      return t("community.attachments.error.expired");
    }
    if (field === "requestId") {
      return context === "comment"
        ? t("community.discussion.error.duplicateRequest")
        : t("community.submit.error.duplicateRequest");
    }
    if (context === "comment") {
      return t("community.discussion.error.withdrawn");
    }
    return t("community.manage.error.conflict");
  }
  if (normalized === "version_conflict") {
    if (context === "merge") {
      return t("community.merge.error.versionConflict");
    }
    if (context === "moderation") {
      return t("community.moderation.error.versionConflict");
    }
    return context === "comment"
      ? t("community.discussion.error.versionConflict")
      : t("community.manage.error.versionConflict");
  }
  if (normalized === "merge_self") {
    return t("community.merge.error.self");
  }
  if (normalized === "merge_cross_board") {
    return t("community.merge.error.crossBoard");
  }
  if (normalized === "merge_cycle") {
    return t("community.merge.error.cycle");
  }
  if (normalized === "merge_hidden") {
    return t("community.merge.error.hidden");
  }
  if (normalized === "merge_incompatible") {
    return t("community.merge.error.incompatible");
  }
  if (normalized === "merge_already_merged") {
    return t("community.merge.error.alreadyMerged");
  }
  if (normalized === "merge_in_progress") {
    return t("community.merge.error.inProgress");
  }
  if (normalized === "discussion_locked") {
    return t("community.moderation.error.discussionLocked");
  }
  if (normalized === "participation_disabled") {
    return t("community.manage.error.participationDisabled");
  }
  if (normalized === "board_capacity_reached") {
    return context === "comment"
      ? t("community.discussion.error.capacityReached")
      : t("community.manage.error.boardCapacityReached");
  }
  if (normalized === "unsubscribe_token_invalid") {
    return t("community.notifications.error.unsubscribeInvalid");
  }
  if (normalized === "delivery_not_retryable") {
    return t("community.notifications.error.deliveryNotRetryable");
  }
  if (normalized === "subscription_limit_reached") {
    return t("community.notifications.error.subscriptionLimitReached");
  }
  if (normalized === "bootstrap_already_completed") {
    return t("community.manage.error.bootstrapCompleted");
  }
  if (normalized === "bootstrap_not_configured") {
    return t("community.manage.error.bootstrapNotConfigured");
  }
  if (normalized === "invalid_bootstrap_token") {
    return t("community.manage.error.bootstrapInvalid");
  }
  if (normalized === "last_owner_required") {
    return t("community.manage.error.lastOwnerRequired");
  }
  return t("community.auth.error.providerFailed");
}

export function extractAuthErrorCode(error: unknown): string {
  return extractCommunityError(error).code;
}

export function extractOtpChallenge(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  const challenge: unknown = Reflect.get(data, "challenge");
  if (typeof challenge !== "string") return null;
  const trimmed = challenge.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function formatCommunityError(
  error: unknown,
  context: CommunityErrorContext = "default",
): string {
  const extracted = extractCommunityError(error);
  return mapCommunityAuthError(extracted.code, extracted.retryAfterMs, extracted.field, context);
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
  session?.removeItem(COMMUNITY_PENDING_SUBMIT_STORAGE_KEY);
}

export function savePendingSubmitBoard(boardSlug: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(COMMUNITY_PENDING_SUBMIT_STORAGE_KEY, boardSlug);
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

export function readPendingSubmitBoard(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(COMMUNITY_PENDING_SUBMIT_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearPendingSubmitBoard(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(COMMUNITY_PENDING_SUBMIT_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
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
