import { ConvexError, v } from "convex/values";
import type {
  AttachmentContentType,
  BoardVotingMode,
  FeedbackKind,
  FeedbackVisibility,
  ViewerVote,
  VoteDirection,
} from "./exampleContent";

export type CommunityErrorCode =
  | "unauthenticated"
  | "account_suspended"
  | "email_not_verified"
  | "email_links_unavailable"
  | "provider_not_configured"
  | "invalid_redirect"
  | "passkeys_unavailable"
  | "passkey_limit_reached"
  | "forbidden"
  | "not_found"
  | "invalid_input"
  | "unsupported_markup"
  | "invalid_display_name"
  | "conflict"
  | "version_conflict"
  | "participation_disabled"
  | "discussion_locked"
  | "board_capacity_reached"
  | "rate_limited"
  | "file_too_large"
  | "unsupported_image_format"
  | "invalid_image"
  | "active_content_rejected"
  | "attachment_limit_reached"
  | "attachment_quota_exceeded"
  | "bootstrap_already_completed"
  | "bootstrap_not_configured"
  | "bootstrap_token_expired"
  | "invalid_bootstrap_token"
  | "last_owner_required"
  | "unsubscribe_token_invalid"
  | "unsubscribe_token_expired"
  | "delivery_not_retryable"
  | "subscription_limit_reached"
  | "merge_self"
  | "merge_cross_board"
  | "merge_cycle"
  | "merge_hidden"
  | "merge_incompatible"
  | "merge_already_merged"
  | "merge_in_progress";

export type CommunityRateLimitScope = "account" | "board";

export interface CommunityErrorData {
  readonly code: CommunityErrorCode;
  readonly message: string;
  readonly retryAfterMs?: number;
  readonly scope?: CommunityRateLimitScope;
  readonly field?: string;
}

export function communityError(
  code: CommunityErrorCode,
  message: string,
  extra: Omit<CommunityErrorData, "code" | "message"> = {},
): ConvexError<{
  code: CommunityErrorCode;
  message: string;
  retryAfterMs?: number;
  scope?: CommunityRateLimitScope;
  field?: string;
}> {
  return new ConvexError({
    code,
    message,
    ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
    ...(extra.scope !== undefined ? { scope: extra.scope } : {}),
    ...(extra.field !== undefined ? { field: extra.field } : {}),
  });
}

export const COMMUNITY_INPUT_LIMITS = {
  displayNameMin: 1,
  displayNameMax: 60,
  boardSlugMin: 2,
  boardSlugMax: 48,
  boardNameMin: 1,
  boardNameMax: 80,
  boardSummaryMin: 1,
  boardSummaryMax: 280,
  boardLogoUrlMax: 1024,
  boardCategoriesMax: 20,
  reasonMax: 240,
  bootstrapTokenMin: 16,
  bootstrapTokenMax: 256,
  feedbackTitleMin: 3,
  feedbackTitleMax: 140,
  feedbackSummaryMin: 1,
  feedbackSummaryMax: 4000,
  feedbackCategoryMin: 1,
  feedbackCategoryMax: 40,
  searchQueryMax: 140,
  requestIdMin: 8,
  requestIdMax: 128,
  submissionReceiptTtlMs: 86_400_000,
  commentReceiptTtlMs: 86_400_000,
  commentBodyMin: 1,
  commentBodyMax: 2000,
  maxCommentsPerItem: 500,
  maxFeedbackItemsPerBoard: 500,
  maxFeedbackItemsPerAccountPerBoard: 50,
} as const;

export const DEFAULT_BOARD_CATEGORY = "General";

export const COMMUNITY_QUERY_LIMITS = {
  maxBoards: 100,
  maxPortalStatusItemsPerBoard: 50,
  maxPortalStatusItemsTotal: 200,
  defaultBoardItemsLimit: 25,
  maxBoardItemsLimit: 200,
  defaultCommentsLimit: 20,
  maxCommentsLimit: 100,
  maxCommentsScan: 600,
  defaultSimilarLimit: 5,
  maxSimilarLimit: 10,
  maxSimilarScan: 40,
  maxBoardScan: 600,
  defaultAuditLimit: 50,
  maxAuditLimit: 100,
  defaultParticipantsLimit: 50,
  maxParticipantsLimit: 100,
} as const;

export const COMMUNITY_RATE_LIMIT_DEFAULTS = {
  accountWriteLimitMax: 20,
  accountWriteLimitWindowMs: 60_000,
  boardWriteLimitMax: 100,
  boardWriteLimitWindowMs: 60_000,
} as const;

export const COMMUNITY_RATE_LIMIT_BOUNDS = {
  accountMaxMin: 1,
  accountMaxMax: 1000,
  boardMaxMin: 1,
  boardMaxMax: 5000,
  windowMsMin: 1_000,
  windowMsMax: 86_400_000,
} as const;

export const COMMUNITY_BOOTSTRAP_TOKEN_TTL_BOUNDS = {
  defaultMinutes: 30,
  minMinutes: 5,
  maxMinutes: 1440,
} as const;

export const COMMUNITY_VOTING_LIMITS = {
  trendingWindowMs: 7 * 24 * 60 * 60 * 1000,
  trendingExpiryBatchSize: 64,
  voteCleanupBatchSize: 64,
} as const;

export const COMMUNITY_ATTACHMENTS_BASE_PATH = "/api/community-attachments";

export const COMMUNITY_ATTACHMENT_LIMITS = {
  allowedContentTypes: ["image/png", "image/jpeg", "image/webp"] as const,
  maxFileBytes: 5 * 1024 * 1024,
  minDimensionPx: 1,
  maxDimensionPx: 4096,
  maxPixels: 16_777_216,
  maxAttachmentsPerSubmission: 4,
  maxAttachmentsPerComment: 4,
  maxAltTextLength: 240,
  maxFilenameLength: 120,
  stagingTtlMs: 30 * 60 * 1000,
  maxPendingStagedPerAccount: 12,
  maxAttachmentsPerAccount: 100,
  maxAccountStorageBytes: 100 * 1024 * 1024,
  cleanupBatchSize: 64,
  cleanupCronIntervalMinutes: 15,
} as const;

export const COMMUNITY_MODERATION_LIMITS = {
  reportAccountMax: 5,
  reportAccountWindowMs: 10 * 60 * 1000,
  reportBoardMax: 30,
  reportBoardWindowMs: 10 * 60 * 1000,
  submissionBurstMax: 6,
  submissionBurstWindowMs: 5 * 60 * 1000,
  submissionSpamBurstThreshold: 4,
  submissionSpamBurstWindowMs: 2 * 60 * 1000,
  commentBurstMax: 10,
  commentBurstWindowMs: 5 * 60 * 1000,
  commentSpamBurstThreshold: 5,
  commentSpamBurstWindowMs: 60 * 1000,
  excessiveLinksThreshold: 4,
  reasonMin: 3,
  reasonMax: 240,
  defaultQueueLimit: 25,
  maxQueueLimit: 100,
  maxReportsPerQueueItemPreview: 10,
  maxBoardSuspensionsLimit: 100,
  cleanupBatchSize: 100,
} as const;

export const COMMUNITY_NOTIFICATIONS_BASE_PATH = "/api/community-notifications";

export const COMMUNITY_NOTIFICATION_LIMITS = {
  maxSubscriptionsPerAccount: 500,
  fanoutBatchSize: 50,
  deliveryBatchSize: 25,
  maxDeliveryAttempts: 5,
  retryBaseDelayMs: 60_000,
  retryMaxDelayMs: 30 * 60_000,
  sendingLeaseMs: 2 * 60_000,
  mailTimeoutMs: 15_000,
  unsubscribeTokenTtlMs: 30 * 24 * 60 * 60 * 1000,
  summaryExcerptMax: 280,
  defaultListLimit: 25,
  maxListLimit: 100,
  cleanupBatchSize: 64,
  cronSweepIntervalMinutes: 5,
  unsubscribeRateLimitMax: 20,
  unsubscribeRateLimitWindowMs: 10 * 60 * 1000,
} as const;

export const COMMUNITY_MERGE_LIMITS = {
  defaultBatchSize: 25,
  minBatchSize: 1,
  maxBatchSize: 50,
  maxPreviewScan: 1000,
  defaultCandidatesLimit: 10,
  maxCandidatesLimit: 20,
  maxCanonicalHops: 16,
  cronSweepIntervalMinutes: 5,
} as const;

export const RESERVED_BOARD_SLUGS: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "auth",
  "following",
  "manage",
  "settings",
  "system",
  "unconfigured",
  "unsubscribe",
]);

const boardSlugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const communityAuditActions = [
  "bootstrap_token.issue",
  "owner.bootstrap",
  "owner.grant",
  "owner.revoke",
  "board_grant.grant",
  "board_grant.revoke",
  "participant.suspend",
  "participant.unsuspend",
  "settings.update",
  "board.create",
  "board.update_policy",
  "feedback.delete",
  "feedback.merge",
  "moderation.report_dismiss",
  "moderation.content_hide",
  "moderation.content_restore",
  "moderation.discussion_lock",
  "moderation.discussion_unlock",
  "moderation.board_suspend",
  "moderation.board_reinstate",
  "notification.delivery_retry",
] as const;

export type CommunityAuditAction = (typeof communityAuditActions)[number];

export const communityAuditActionValidator = v.union(
  v.literal("bootstrap_token.issue"),
  v.literal("owner.bootstrap"),
  v.literal("owner.grant"),
  v.literal("owner.revoke"),
  v.literal("board_grant.grant"),
  v.literal("board_grant.revoke"),
  v.literal("participant.suspend"),
  v.literal("participant.unsuspend"),
  v.literal("settings.update"),
  v.literal("board.create"),
  v.literal("board.update_policy"),
  v.literal("feedback.delete"),
  v.literal("feedback.merge"),
  v.literal("moderation.report_dismiss"),
  v.literal("moderation.content_hide"),
  v.literal("moderation.content_restore"),
  v.literal("moderation.discussion_lock"),
  v.literal("moderation.discussion_unlock"),
  v.literal("moderation.board_suspend"),
  v.literal("moderation.board_reinstate"),
  v.literal("notification.delivery_retry"),
);

export type ParticipationKind = "submission" | "discussion" | "vote";

export interface VisibilityBoardLike {
  readonly _id?: string | undefined;
  readonly published?: boolean | undefined;
  readonly archived?: boolean | undefined;
  readonly submissionsEnabled?: boolean | undefined;
  readonly discussionsEnabled?: boolean | undefined;
  readonly votingEnabled?: boolean | undefined;
  readonly votingMode?: BoardVotingMode | undefined;
  readonly positivePolicyEpoch?: number | undefined;
  readonly downvotePolicyEpoch?: number | undefined;
}

export function getBoardVotingMode(board: VisibilityBoardLike): BoardVotingMode {
  if (board.votingMode !== undefined) return board.votingMode;
  return board.votingEnabled === false ? "disabled" : "positive";
}

export function resolveNextVotingPolicy(
  current: VisibilityBoardLike,
  input: {
    readonly votingMode?: BoardVotingMode | undefined;
    readonly votingEnabled?: boolean | undefined;
  },
): { readonly votingMode: BoardVotingMode; readonly votingEnabled: boolean } {
  if (input.votingMode !== undefined) {
    return {
      votingMode: input.votingMode,
      votingEnabled: input.votingMode !== "disabled",
    };
  }
  const currentMode = getBoardVotingMode(current);
  if (input.votingEnabled === false) {
    return { votingMode: "disabled", votingEnabled: false };
  }
  if (input.votingEnabled === true) {
    const nextMode = currentMode === "disabled" ? "positive" : currentMode;
    return { votingMode: nextMode, votingEnabled: true };
  }
  return { votingMode: currentMode, votingEnabled: currentMode !== "disabled" };
}

export function isBugAffectedMode(board: VisibilityBoardLike, kind: FeedbackKind): boolean {
  return kind === "bug" && getBoardVotingMode(board) !== "disabled";
}

export function getAllowedVoteDirections(
  board: VisibilityBoardLike,
  kind: FeedbackKind,
): readonly VoteDirection[] {
  const mode = getBoardVotingMode(board);
  if (mode === "disabled") return [];
  if (kind === "bug" || mode === "positive") return ["up"];
  return ["up", "down"];
}

export function computeNetScoreForPolicy(
  upvotes: number,
  downvotes: number,
  votingMode: BoardVotingMode,
  kind: FeedbackKind,
): number {
  if (votingMode === "disabled") return 0;
  if (kind === "bug" || votingMode === "positive") return upvotes;
  return upvotes - downvotes;
}

export interface VoteAggregateItemLike {
  readonly kind?: FeedbackKind | undefined;
  readonly votes: number;
  readonly upvotes?: number | undefined;
  readonly downvotes?: number | undefined;
  readonly trendingUpvotes?: number | undefined;
  readonly trendingDownvotes?: number | undefined;
}

export function getRawItemUpvotes(item: VoteAggregateItemLike): number {
  return Math.max(0, item.upvotes ?? Math.max(0, item.votes));
}

export function getRawItemDownvotes(item: VoteAggregateItemLike): number {
  return Math.max(0, item.downvotes ?? Math.max(0, -item.votes));
}

export function computeEffectiveVoteCounts(
  item: VoteAggregateItemLike,
  board: VisibilityBoardLike,
): {
  readonly upvotes: number;
  readonly downvotes: number;
  readonly affectedCount: number;
  readonly netScore: number;
  readonly trendingUpvotes: number;
  readonly trendingDownvotes: number;
  readonly trendingScore: number;
} {
  const votingMode = getBoardVotingMode(board);
  const kind: FeedbackKind = item.kind ?? "feature";
  if (votingMode === "disabled") {
    return {
      upvotes: 0,
      downvotes: 0,
      affectedCount: 0,
      netScore: 0,
      trendingUpvotes: 0,
      trendingDownvotes: 0,
      trendingScore: 0,
    };
  }
  const upvotes = getRawItemUpvotes(item);
  const allowDown = votingMode === "up_down" && kind !== "bug";
  const downvotes = allowDown ? getRawItemDownvotes(item) : 0;
  const trendingUpvotes = Math.max(0, item.trendingUpvotes ?? 0);
  const trendingDownvotes = allowDown ? Math.max(0, item.trendingDownvotes ?? 0) : 0;
  return {
    upvotes,
    downvotes,
    affectedCount: kind === "bug" ? upvotes : 0,
    netScore: upvotes - downvotes,
    trendingUpvotes,
    trendingDownvotes,
    trendingScore: trendingUpvotes - trendingDownvotes,
  };
}

export function getEffectiveVoteDirection(
  vote:
    | {
        readonly direction: VoteDirection;
        readonly policyEpoch: number;
      }
    | null
    | undefined,
  board: VisibilityBoardLike,
  kind: FeedbackKind,
): ViewerVote {
  if (!vote) return null;
  const mode = getBoardVotingMode(board);
  if (mode === "disabled") return null;
  if (vote.direction === "up") {
    if (vote.policyEpoch < (board.positivePolicyEpoch ?? 0)) return null;
    return "up";
  }
  if (mode !== "up_down" || kind === "bug") return null;
  if (vote.policyEpoch < (board.downvotePolicyEpoch ?? 0)) return null;
  return "down";
}

export interface VisibilityItemLike {
  readonly published?: boolean | undefined;
  readonly visibility?: FeedbackVisibility | undefined;
  readonly discussionLocked?: boolean | undefined;
  readonly mergedIntoFeedbackItemId?: string | undefined;
}

export interface VisibilityCommentLike {
  readonly visibility?: FeedbackVisibility | undefined;
  readonly withdrawnAt?: number | undefined;
  readonly retainPlaceholder?: boolean | undefined;
}

export interface PolicyActorLike {
  readonly authenticated: boolean;
  readonly suspended: boolean;
  readonly isOwner: boolean;
  readonly maintainerBoardIds: ReadonlySet<string>;
  readonly suspendedBoardIds?: ReadonlySet<string> | undefined;
}

export function isActorSuspendedOnBoard(actor: PolicyActorLike, boardId: string): boolean {
  if (!actor.authenticated) return false;
  if (actor.suspended) return true;
  if (actor.isOwner) return false;
  return Boolean(actor.suspendedBoardIds?.has(boardId));
}

export function isDiscussionLocked(item: {
  readonly discussionLocked?: boolean | undefined;
}): boolean {
  return item.discussionLocked === true;
}

export function isBoardPublished(board: VisibilityBoardLike): boolean {
  return board.published !== false && board.archived !== true;
}

export function isBoardDiscoverable(board: VisibilityBoardLike): boolean {
  return isBoardPublished(board);
}

export function isFeedbackItemMerged(item: VisibilityItemLike): boolean {
  return item.mergedIntoFeedbackItemId !== undefined;
}

export function areFeedbackKindsMergeCompatible(
  sourceKind: FeedbackKind,
  destinationKind: FeedbackKind,
): boolean {
  return (sourceKind === "bug") === (destinationKind === "bug");
}

export function getFeedbackItemVisibility(item: VisibilityItemLike): FeedbackVisibility {
  if (item.visibility === "removed") return "removed";
  if (item.published === false || item.visibility === "hidden") return "hidden";
  return "public";
}

export function isFeedbackItemPublished(
  board: VisibilityBoardLike,
  item: VisibilityItemLike,
): boolean {
  return (
    isBoardPublished(board) &&
    getFeedbackItemVisibility(item) === "public" &&
    !isFeedbackItemMerged(item)
  );
}

export function canAdministerInstallation(actor: PolicyActorLike): boolean {
  return actor.authenticated && !actor.suspended && actor.isOwner;
}

export function canManageBoard(actor: PolicyActorLike, boardId: string): boolean {
  if (!actor.authenticated || actor.suspended) return false;
  if (actor.isOwner) return true;
  if (actor.suspendedBoardIds?.has(boardId)) return false;
  return actor.maintainerBoardIds.has(boardId);
}

export function canReadBoard(
  actor: PolicyActorLike,
  board: VisibilityBoardLike & { readonly _id?: string | undefined },
): boolean {
  if (isBoardPublished(board)) return true;
  const { _id: boardId } = board;
  if (!boardId) return false;
  return canManageBoard(actor, boardId);
}

export function canReadFeedbackItem(
  actor: PolicyActorLike,
  board: VisibilityBoardLike & { readonly _id?: string | undefined },
  item: VisibilityItemLike,
): boolean {
  if (getFeedbackItemVisibility(item) === "removed") return false;
  if (isFeedbackItemPublished(board, item)) return true;
  const { _id: boardId } = board;
  if (!boardId) return false;
  return canManageBoard(actor, boardId);
}

export function getCommentVisibility(comment: VisibilityCommentLike): FeedbackVisibility {
  if (comment.visibility === "removed") return "removed";
  if (comment.visibility === "hidden") return "hidden";
  return "public";
}

export function isCommentWithdrawn(comment: VisibilityCommentLike): boolean {
  return comment.withdrawnAt !== undefined;
}

export function isCommentPublished(
  board: VisibilityBoardLike,
  item: VisibilityItemLike,
  comment: VisibilityCommentLike,
): boolean {
  if (!isFeedbackItemPublished(board, item)) return false;
  if (getCommentVisibility(comment) !== "public") return false;
  if (isCommentWithdrawn(comment) && comment.retainPlaceholder !== true) return false;
  return true;
}

// Common comment visibility check shared across public discussion queries, moderation, attachments, and followers.
export function canReadComment(
  actor: PolicyActorLike,
  board: VisibilityBoardLike & { readonly _id?: string | undefined },
  item: VisibilityItemLike,
  comment: VisibilityCommentLike,
): boolean {
  if (!canReadFeedbackItem(actor, board, item)) return false;
  const visibility = getCommentVisibility(comment);
  if (visibility === "removed") return false;
  if (isCommentWithdrawn(comment) && comment.retainPlaceholder !== true) return false;
  if (visibility === "public") return true;
  const { _id: boardId } = board;
  if (!boardId) return false;
  return canManageBoard(actor, boardId);
}

export function isParticipationEnabled(
  board: VisibilityBoardLike,
  kind: ParticipationKind,
): boolean {
  if (!isBoardPublished(board)) return false;
  if (kind === "submission") return board.submissionsEnabled !== false;
  if (kind === "discussion") return board.discussionsEnabled !== false;
  return getBoardVotingMode(board) !== "disabled";
}

export function canParticipateOnBoard(
  actor: PolicyActorLike,
  board: VisibilityBoardLike & { readonly _id?: string | undefined },
  kind: ParticipationKind,
): boolean {
  if (!actor.authenticated || actor.suspended) return false;
  const { _id: boardId } = board;
  if (boardId && isActorSuspendedOnBoard(actor, boardId)) return false;
  return isParticipationEnabled(board, kind);
}

export function canDiscussOnFeedbackItem(
  actor: PolicyActorLike,
  board: VisibilityBoardLike & { readonly _id?: string | undefined },
  item: VisibilityItemLike,
): boolean {
  if (!isFeedbackItemPublished(board, item)) return false;
  if (isDiscussionLocked(item)) return false;
  return canParticipateOnBoard(actor, board, "discussion");
}

function hasControlChars(value: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x7f) return true;
    if (code < 0x20) {
      if (allowNewlines && (code === 0x0a || code === 0x0d || code === 0x09)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

export function validateBoundedText(
  raw: string,
  options: {
    field: string;
    min: number;
    max: number;
    allowNewlines?: boolean;
    collapseSpaces?: boolean;
  },
): string {
  const allowNewlines = options.allowNewlines ?? false;
  if (hasControlChars(raw, allowNewlines)) {
    throw communityError("invalid_input", `Invalid characters in ${options.field}`, {
      field: options.field,
    });
  }
  const normalized = options.collapseSpaces ? raw.trim().replace(/\s+/g, " ") : raw.trim();
  if (normalized.length < options.min || normalized.length > options.max) {
    throw communityError(
      "invalid_input",
      `${options.field} must be between ${options.min} and ${options.max} characters`,
      { field: options.field },
    );
  }
  return normalized;
}

export function validateBoardSlug(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length < COMMUNITY_INPUT_LIMITS.boardSlugMin ||
    normalized.length > COMMUNITY_INPUT_LIMITS.boardSlugMax ||
    !boardSlugPattern.test(normalized) ||
    RESERVED_BOARD_SLUGS.has(normalized)
  ) {
    throw communityError(
      "invalid_input",
      "Board slug must use lowercase letters, numbers, and single hyphens",
      { field: "slug" },
    );
  }
  return normalized;
}

export function validateRateLimitNumber(
  value: number,
  options: { field: string; min: number; max: number },
): number {
  if (!Number.isInteger(value) || value < options.min || value > options.max) {
    throw communityError(
      "invalid_input",
      `${options.field} must be an integer between ${options.min} and ${options.max}`,
      { field: options.field },
    );
  }
  return value;
}

const boardAccentPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function validateSafeBrandMarkUrl(raw: string): string {
  if (hasControlChars(raw, false)) {
    throw communityError("invalid_input", "Logo URL contains invalid characters.", {
      field: "brandMarkUrl",
    });
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > COMMUNITY_INPUT_LIMITS.boardLogoUrlMax ||
    trimmed.includes("\\")
  ) {
    throw communityError(
      "invalid_input",
      "Logo URL must be a safe HTTPS URL or root-relative path.",
      {
        field: "brandMarkUrl",
      },
    );
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || /\s/.test(trimmed)) {
      throw communityError(
        "invalid_input",
        "Logo URL must be a safe HTTPS URL or root-relative path.",
        {
          field: "brandMarkUrl",
        },
      );
    }
    const segments = trimmed.split("?")[0]?.split("#")[0]?.split("/") ?? [];
    if (segments.some((segment) => segment === "..")) {
      throw communityError("invalid_input", "Logo URL must not contain parent path traversal.", {
        field: "brandMarkUrl",
      });
    }
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw communityError(
      "invalid_input",
      "Logo URL must be a safe HTTPS URL or root-relative path.",
      {
        field: "brandMarkUrl",
      },
    );
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    throw communityError("invalid_input", "Logo URL must use HTTPS without embedded credentials.", {
      field: "brandMarkUrl",
    });
  }
  return parsed.href;
}

export function validateBoardAccentColor(raw: string): string {
  const trimmed = raw.trim();
  if (!boardAccentPattern.test(trimmed)) {
    throw communityError("invalid_input", "Theme accent must be a hex color such as #6366f1.", {
      field: "accentColor",
    });
  }
  const hex = trimmed.slice(1).toLowerCase();
  if (hex.length === 3) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return `#${hex}`;
}

export function validateBoardCategories(raw: readonly string[]): string[] {
  if (raw.length > COMMUNITY_INPUT_LIMITS.boardCategoriesMax) {
    throw communityError(
      "invalid_input",
      `Boards may define at most ${COMMUNITY_INPUT_LIMITS.boardCategoriesMax} categories.`,
      { field: "categories" },
    );
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const normalized = validateBoundedText(entry, {
      field: "categories",
      min: COMMUNITY_INPUT_LIMITS.feedbackCategoryMin,
      max: COMMUNITY_INPUT_LIMITS.feedbackCategoryMax,
      collapseSpaces: true,
    });
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

export function assertBoardVersion(
  board: { readonly version?: number | undefined },
  expectedVersion: number,
): number {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw communityError("invalid_input", "expectedVersion must be a positive integer.", {
      field: "expectedVersion",
    });
  }
  const currentVersion = board.version ?? 1;
  if (currentVersion !== expectedVersion) {
    throw communityError(
      "version_conflict",
      "This board was updated by someone else. Reload and try again.",
      { field: "expectedVersion" },
    );
  }
  return currentVersion;
}

export function assertFeedbackItemVersion(
  item: { readonly version?: number | undefined },
  expectedVersion: number,
): number {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw communityError("invalid_input", "expectedVersion must be a positive integer.", {
      field: "expectedVersion",
    });
  }
  const currentVersion = item.version ?? 1;
  if (currentVersion !== expectedVersion) {
    throw communityError(
      "version_conflict",
      "This request was updated by someone else. Reload and try again.",
      { field: "expectedVersion" },
    );
  }
  return currentVersion;
}

export function assertCommentVersion(
  comment: { readonly version?: number | undefined },
  expectedVersion: number,
): number {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw communityError("invalid_input", "expectedVersion must be a positive integer.", {
      field: "expectedVersion",
    });
  }
  const currentVersion = comment.version ?? 1;
  if (currentVersion !== expectedVersion) {
    throw communityError(
      "version_conflict",
      "This comment was updated elsewhere. Reload and try again.",
      { field: "expectedVersion" },
    );
  }
  return currentVersion;
}

export function assertModerationQueueVersion(
  queueItem: { readonly version?: number | undefined },
  expectedVersion: number,
): number {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw communityError("invalid_input", "expectedVersion must be a positive integer.", {
      field: "expectedVersion",
    });
  }
  const currentVersion = queueItem.version ?? 1;
  if (currentVersion !== expectedVersion) {
    throw communityError(
      "version_conflict",
      "This moderation item was updated by another moderator. Reload and try again.",
      { field: "expectedVersion" },
    );
  }
  return currentVersion;
}

export function validateModerationReason(raw: string | undefined, field = "reason"): string {
  if (typeof raw !== "string") {
    throw communityError(
      "invalid_input",
      `Reason must be between ${COMMUNITY_MODERATION_LIMITS.reasonMin} and ${COMMUNITY_MODERATION_LIMITS.reasonMax} characters.`,
      { field },
    );
  }
  const normalized = validateBoundedText(raw, {
    field,
    min: COMMUNITY_MODERATION_LIMITS.reasonMin,
    max: COMMUNITY_MODERATION_LIMITS.reasonMax,
    collapseSpaces: true,
  });
  assertNoUnsupportedMarkup(normalized, field);
  return normalized;
}

const externalUrlPattern = /https?:\/\/[^\s)]+/gi;

export function countExternalUrls(value: string): number {
  const matches = value.match(externalUrlPattern);
  return matches ? matches.length : 0;
}

export function normalizeSpamFingerprint(value: string): string {
  return tokenizeSearchText(value).join(" ").slice(0, 300);
}

const htmlTagPattern = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/;
const markdownImagePattern = /!\[[^\]]*\]\([^)]*\)/;
const markdownRefImagePattern = /!\[[^\]]*\]\s*\[[^\]]*\]/;
const unsafeUriSchemePattern = /(?:javascript|vbscript|data|file)\s*:/i;
const privateMentionLinkPattern = /\]\(\s*mention:|<mention:/i;

function hasHtmlComment(value: string): boolean {
  return value.includes("<!--") || value.includes("-->") || value.includes("--!>");
}

export function assertNoUnsupportedMarkup(value: string, field: string): void {
  if (
    hasHtmlComment(value) ||
    htmlTagPattern.test(value) ||
    markdownImagePattern.test(value) ||
    markdownRefImagePattern.test(value) ||
    unsafeUriSchemePattern.test(value) ||
    privateMentionLinkPattern.test(value)
  ) {
    throw communityError(
      "unsupported_markup",
      "HTML and unsupported markup are not allowed. Use plain text.",
      { field },
    );
  }
}

export function effectiveBoardCategories(
  categories: readonly string[] | undefined,
): readonly string[] {
  if (!categories || categories.length === 0) {
    return [DEFAULT_BOARD_CATEGORY];
  }
  return categories;
}

export function validateFeedbackCategoryForBoard(
  rawCategory: string,
  boardCategories: readonly string[] | undefined,
): string {
  const normalized = validateBoundedText(rawCategory, {
    field: "category",
    min: COMMUNITY_INPUT_LIMITS.feedbackCategoryMin,
    max: COMMUNITY_INPUT_LIMITS.feedbackCategoryMax,
    collapseSpaces: true,
  });
  assertNoUnsupportedMarkup(normalized, "category");
  const allowed = effectiveBoardCategories(boardCategories);
  const key = normalized.toLowerCase();
  const canonical = allowed.find((candidate) => candidate.trim().toLowerCase() === key);
  if (!canonical) {
    throw communityError("invalid_input", "Choose a valid category for this board.", {
      field: "category",
    });
  }
  return canonical;
}

const requestIdPattern = /^[A-Za-z0-9._:-]+$/;

export function validateRequestId(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length < COMMUNITY_INPUT_LIMITS.requestIdMin ||
    trimmed.length > COMMUNITY_INPUT_LIMITS.requestIdMax ||
    !requestIdPattern.test(trimmed)
  ) {
    throw communityError("invalid_input", "Request ID must be an 8-128 character identifier.", {
      field: "requestId",
    });
  }
  return trimmed;
}

const searchTokenPattern = /[\p{L}\p{N}]+/gu;

export function tokenizeSearchText(value: string): string[] {
  const matches = value.toLowerCase().match(searchTokenPattern);
  return matches ? [...matches] : [];
}

export function normalizeSearchQuery(raw: string): string {
  if (hasControlChars(raw, false)) {
    throw communityError("invalid_input", "Search query contains invalid characters.", {
      field: "q",
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length > COMMUNITY_INPUT_LIMITS.searchQueryMax) {
    throw communityError(
      "invalid_input",
      `Search query must be at most ${COMMUNITY_INPUT_LIMITS.searchQueryMax} characters.`,
      { field: "q" },
    );
  }
  return tokenizeSearchText(trimmed).join(" ");
}

export function buildFeedbackSearchText(title: string, summary: string, category: string): string {
  return tokenizeSearchText(`${title} ${summary} ${category}`).join(" ");
}

export function matchesSearchTokens(
  item: {
    readonly title: string;
    readonly summary: string;
    readonly category: string;
    readonly searchText?: string | undefined;
  },
  queryTokens: readonly string[],
): boolean {
  if (queryTokens.length === 0) return true;
  const normalized =
    item.searchText ?? buildFeedbackSearchText(item.title, item.summary, item.category);
  const words = normalized.split(" ").filter(Boolean);
  return queryTokens.every(
    (token) => words.some((word) => word.startsWith(token)) || normalized.includes(token),
  );
}

export function scoreSimilarFeedback(
  item: {
    readonly title: string;
    readonly summary: string;
    readonly category: string;
  },
  queryTokens: readonly string[],
): number {
  if (queryTokens.length === 0) return 0;
  const titleTokens = new Set(tokenizeSearchText(item.title));
  const titleText = [...titleTokens].join(" ");
  const bodyTokens = new Set(tokenizeSearchText(`${item.summary} ${item.category}`));
  let score = 0;
  for (const token of queryTokens) {
    if (titleTokens.has(token)) {
      score += 6;
    } else if ([...titleTokens].some((word) => word.startsWith(token))) {
      score += 4;
    } else if (titleText.includes(token)) {
      score += 2;
    } else if (bodyTokens.has(token) || [...bodyTokens].some((word) => word.startsWith(token))) {
      score += 1;
    }
  }
  return score;
}

export function slugifyFeedbackTitle(title: string, suffix: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `${base || "post"}-${suffix}`;
}

export function mergeDescendingByCreatedAt<
  T extends { readonly createdAt: number; readonly _id: string },
>(sortedLists: readonly (readonly T[])[], limit: number): T[] {
  const cursors = sortedLists.map(() => 0);
  const merged: T[] = [];
  while (merged.length < limit) {
    let bestList = -1;
    let bestItem: T | undefined;
    for (let i = 0; i < sortedLists.length; i += 1) {
      const list = sortedLists[i];
      const cursor = cursors[i] ?? 0;
      const candidate = list?.[cursor];
      if (!candidate) continue;
      const { _id: candidateId } = candidate;
      let bestId = "";
      if (bestItem) {
        const { _id: id } = bestItem;
        bestId = id;
      }
      if (
        !bestItem ||
        candidate.createdAt > bestItem.createdAt ||
        (candidate.createdAt === bestItem.createdAt && candidateId > bestId)
      ) {
        bestItem = candidate;
        bestList = i;
      }
    }
    if (bestList === -1 || !bestItem) break;
    merged.push(bestItem);
    cursors[bestList] = (cursors[bestList] ?? 0) + 1;
  }
  return merged;
}

export function isAllowedAttachmentContentType(value: string): value is AttachmentContentType {
  return value === "image/png" || value === "image/jpeg" || value === "image/webp";
}

export function validateAttachmentContentType(raw: string): AttachmentContentType {
  const normalized = raw.trim().toLowerCase();
  if (!isAllowedAttachmentContentType(normalized)) {
    throw communityError(
      "unsupported_image_format",
      "Only PNG, JPEG, and WebP screenshots are supported.",
      { field: "contentType" },
    );
  }
  return normalized;
}

export function validateAttachmentByteSize(sizeBytes: number): number {
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1) {
    throw communityError("invalid_image", "Screenshot file cannot be empty.", {
      field: "sizeBytes",
    });
  }
  if (sizeBytes > COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes) {
    throw communityError(
      "file_too_large",
      `Screenshots must be at most ${Math.round(COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes / (1024 * 1024))} MB.`,
      { field: "sizeBytes" },
    );
  }
  return sizeBytes;
}

export function sanitizeAttachmentFilename(
  raw: string | undefined,
  contentType: AttachmentContentType,
): string {
  const fallbackExt =
    contentType === "image/png" ? "png" : contentType === "image/jpeg" ? "jpg" : "webp";
  if (typeof raw !== "string") {
    return `screenshot.${fallbackExt}`;
  }
  const segments = raw.split(/[\\/]/);
  const baseSegment = segments[segments.length - 1] ?? "";
  let clean = "";
  for (let i = 0; i < baseSegment.length; i += 1) {
    const code = baseSegment.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      clean += baseSegment[i] ?? "";
    }
  }
  const normalized = clean
    .trim()
    .replace(/["'<>|:*?]+/g, "")
    .replace(/\s+/g, " ")
    .slice(0, COMMUNITY_ATTACHMENT_LIMITS.maxFilenameLength)
    .trim();
  if (!normalized || normalized === "." || normalized === "..") {
    return `screenshot.${fallbackExt}`;
  }
  return normalized;
}

export function validateAttachmentAltText(raw: string | undefined): string {
  if (raw === undefined) return "";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const normalized = validateBoundedText(trimmed, {
    field: "altText",
    min: 1,
    max: COMMUNITY_ATTACHMENT_LIMITS.maxAltTextLength,
    collapseSpaces: true,
  });
  assertNoUnsupportedMarkup(normalized, "altText");
  return normalized;
}

export function attachmentDeliveryPath(attachmentId: string): string {
  return `${COMMUNITY_ATTACHMENTS_BASE_PATH}/${encodeURIComponent(attachmentId)}`;
}

export function stagedAttachmentDeliveryPath(stagedUploadId: string): string {
  return `${COMMUNITY_ATTACHMENTS_BASE_PATH}/staged/${encodeURIComponent(stagedUploadId)}`;
}

export function isAttachmentParentReadable(
  actor: PolicyActorLike,
  board: VisibilityBoardLike & { readonly _id?: string | undefined },
  item: VisibilityItemLike,
  comment?: VisibilityCommentLike | null,
): boolean {
  if (comment !== undefined) {
    if (!comment) return false;
    if (isCommentWithdrawn(comment)) return false;
    return canReadComment(actor, board, item, comment);
  }
  return canReadFeedbackItem(actor, board, item);
}

export function buildSafeNotificationSummary(
  raw: string,
  maxLength: number = COMMUNITY_NOTIFICATION_LIMITS.summaryExcerptMax,
): string {
  const withoutLinks = raw.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  let clean = "";
  for (let i = 0; i < withoutLinks.length; i += 1) {
    const code = withoutLinks.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      clean += withoutLinks[i] ?? "";
    } else if (code === 0x0a || code === 0x0d || code === 0x09) {
      clean += " ";
    }
  }
  const collapsed = clean
    .replace(/[*_`~]+/g, "")
    .replace(/(?:^|\s)[>#]+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function computeNotificationRetryDelayMs(attemptCount: number): number {
  const safeAttempt = Math.max(1, attemptCount);
  const multiplier = 2 ** (safeAttempt - 1);
  return Math.min(
    COMMUNITY_NOTIFICATION_LIMITS.retryMaxDelayMs,
    COMMUNITY_NOTIFICATION_LIMITS.retryBaseDelayMs * multiplier,
  );
}
