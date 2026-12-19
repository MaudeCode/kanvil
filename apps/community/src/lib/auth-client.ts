import { t } from "@kanvil/contracts/i18n";
import {
  COMMUNITY_OAUTH_CODE_PARAM,
  COMMUNITY_OAUTH_ERROR_PARAM,
  type CommunitySocialProviderId,
} from "../../convex/authEnv.ts";
import { COMMUNITY_ATTACHMENT_LIMITS } from "../../convex/policy.ts";
import { clearPortalCache } from "./portal-cache.ts";

export const COMMUNITY_AUTH_STORAGE_PREFIX = "kanvil-community-auth";
export const COMMUNITY_AUTH_ERROR_STORAGE_KEY = `${COMMUNITY_AUTH_STORAGE_PREFIX}_error`;
export const COMMUNITY_PENDING_SUBMIT_STORAGE_KEY = `${COMMUNITY_AUTH_STORAGE_PREFIX}_pending_submit`;
export const COMMUNITY_PENDING_OAUTH_STORAGE_KEY = `${COMMUNITY_AUTH_STORAGE_PREFIX}_pending_oauth`;
export const COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY = `${COMMUNITY_AUTH_STORAGE_PREFIX}_pending_magic_link`;

const MAX_PENDING_MAGIC_LINK_BINDINGS = 3;
const PENDING_MAGIC_LINK_TTL_MS = 15 * 60_000;
const transientAuthParams = [
  COMMUNITY_OAUTH_CODE_PARAM,
  COMMUNITY_OAUTH_ERROR_PARAM,
  "error",
  "error_description",
] as const;

export interface PendingOAuthFlow {
  readonly provider: CommunitySocialProviderId;
  readonly mode: "sign-in" | "link";
  readonly state: string;
  readonly returnPath: string;
}

export interface PendingMagicLinkFlow {
  readonly browserBindings: readonly string[];
  readonly mode: "sign-in" | "link";
  readonly returnPath: string;
}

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
    const name: unknown = Reflect.get(error, "name");
    if (name === "NotAllowedError") return { code: "NotAllowedError" };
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
  if (
    normalized === "access_denied" ||
    normalized === "auth_cancelled" ||
    normalized === "registration_cancelled" ||
    normalized === "error_ceremony_aborted" ||
    normalized === "notallowederror" ||
    normalized.includes("cancel")
  ) {
    return t("community.auth.error.cancelled");
  }
  if (normalized === "passkey_not_found" || normalized === "unknown_credential") {
    return t("community.auth.error.passkeyNotFound");
  }
  if (
    normalized === "previously_registered" ||
    normalized === "error_authenticator_previously_registered"
  ) {
    return t("community.auth.error.passkeyAlreadyRegistered");
  }
  if (
    normalized === "failed_to_verify_registration" ||
    normalized === "authentication_failed" ||
    normalized === "challenge_not_found" ||
    normalized === "failed_to_update_passkey" ||
    normalized === "you_are_not_allowed_to_register_this_passkey" ||
    normalized === "passkeys_unavailable" ||
    normalized === "passkey_limit_reached" ||
    normalized === "protocol_error" ||
    normalized === "invalid_name"
  ) {
    return t("community.auth.error.passkeyFailed");
  }
  if (normalized === "invalid_email") {
    return t("community.auth.error.invalidEmail");
  }
  if (normalized === "missing_secret" || normalized === "wrong_user") {
    return t("community.auth.error.magicLinkWrongBrowser");
  }
  if (
    normalized === "invalid_challenge" ||
    normalized === "incorrect_code" ||
    normalized === "invalid_code"
  ) {
    return t("community.auth.error.magicLinkInvalid");
  }
  if (
    normalized === "state_mismatch" ||
    normalized === "invalid_state" ||
    normalized === "challenge_expired" ||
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
    normalized === "email_taken" ||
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
  if (normalized === "unauthenticated" || normalized === "unauthorized") {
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
      if (
        key &&
        (key.startsWith(COMMUNITY_AUTH_STORAGE_PREFIX) || key.startsWith("__convexAuth"))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      local.removeItem(key);
    }
  }
  session?.removeItem(COMMUNITY_AUTH_ERROR_STORAGE_KEY);
  session?.removeItem(COMMUNITY_PENDING_SUBMIT_STORAGE_KEY);
  session?.removeItem(COMMUNITY_PENDING_OAUTH_STORAGE_KEY);
  clearPortalCache();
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

export function savePendingOAuthFlow(flow: PendingOAuthFlow): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      COMMUNITY_PENDING_OAUTH_STORAGE_KEY,
      JSON.stringify({
        provider: flow.provider,
        mode: flow.mode,
        state: flow.state,
        returnPath: sanitizeReturnPath(flow.returnPath),
      }),
    );
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

export function readPendingOAuthFlow(): PendingOAuthFlow | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(COMMUNITY_PENDING_OAUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const provider: unknown = Reflect.get(parsed, "provider");
    const mode: unknown = Reflect.get(parsed, "mode");
    const state: unknown = Reflect.get(parsed, "state");
    const returnPath: unknown = Reflect.get(parsed, "returnPath");
    if (
      (provider !== "github" && provider !== "google") ||
      (mode !== "sign-in" && mode !== "link") ||
      typeof state !== "string" ||
      state.length === 0
    ) {
      return null;
    }
    return {
      provider,
      mode,
      state,
      returnPath: sanitizeReturnPath(typeof returnPath === "string" ? returnPath : "/"),
    };
  } catch {
    return null;
  }
}

export function clearPendingOAuthFlow(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(COMMUNITY_PENDING_OAUTH_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export function savePendingMagicLink(flow: {
  readonly browserBinding: string;
  readonly mode: "sign-in" | "link";
  readonly returnPath: string;
}): void {
  if (typeof window === "undefined") return;
  try {
    const existing = readPendingMagicLink();
    const priorBindings = existing && existing.mode === flow.mode ? existing.browserBindings : [];
    const mergedBindings = [
      flow.browserBinding,
      ...priorBindings.filter((candidate) => candidate !== flow.browserBinding),
    ].slice(0, MAX_PENDING_MAGIC_LINK_BINDINGS);
    // Ephemeral PKCE-style same-browser binding (useless without the single-use email link code).
    // Stored in localStorage so links opened in a new tab from a mail client can complete, and
    // auto-expired after 15 minutes (matching the 10-minute server challenge TTL).
    window.localStorage.setItem(
      COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY,
      JSON.stringify({
        browserBindings: mergedBindings,
        mode: flow.mode,
        returnPath: sanitizeReturnPath(flow.returnPath),
        expiresAt: Date.now() + PENDING_MAGIC_LINK_TTL_MS,
      }),
    );
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

export function readPendingMagicLink(): PendingMagicLinkFlow | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const expiresAt: unknown = Reflect.get(parsed, "expiresAt");
    if (typeof expiresAt === "number" && Date.now() > expiresAt) {
      window.localStorage.removeItem(COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY);
      return null;
    }
    const rawList: unknown = Reflect.get(parsed, "browserBindings");
    const mode: unknown = Reflect.get(parsed, "mode");
    const returnPath: unknown = Reflect.get(parsed, "returnPath");
    const bindings: string[] = [];
    if (Array.isArray(rawList)) {
      for (const entry of rawList) {
        if (typeof entry === "string" && entry.length > 0 && !bindings.includes(entry)) {
          bindings.push(entry);
        }
      }
    }
    if (bindings.length === 0 || (mode !== "sign-in" && mode !== "link")) {
      return null;
    }
    return {
      browserBindings: bindings.slice(0, MAX_PENDING_MAGIC_LINK_BINDINGS),
      mode,
      returnPath: sanitizeReturnPath(typeof returnPath === "string" ? returnPath : "/"),
    };
  } catch {
    return null;
  }
}

export function clearPendingMagicLink(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(COMMUNITY_PENDING_MAGIC_LINK_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export function readAndConsumeCallbackAuthError(): string | null {
  if (typeof window === "undefined") return null;
  const url = new URL(window.location.href);
  const urlError =
    url.searchParams.get(COMMUNITY_OAUTH_ERROR_PARAM) ?? url.searchParams.get("error");
  if (urlError) {
    url.searchParams.delete(COMMUNITY_OAUTH_ERROR_PARAM);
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

const ipLiteralHostPattern = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[.*\])$/;

export function isPasskeySupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined" &&
    window.isSecureContext &&
    !ipLiteralHostPattern.test(window.location.hostname)
  );
}
