import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  COMMUNITY_OAUTH_CODE_PARAM,
  COMMUNITY_OAUTH_ERROR_PARAM,
} from "../apps/community/convex/authEnv.ts";
import {
  exampleBoards,
  exampleFeedbackItems,
  type AttachmentContentType,
  type AttachmentParentKind,
  type BoardVotingMode,
  type FeedbackItem,
  type FeedbackKind,
  type FeedbackSort,
  type FeedbackStatus,
  type FeedbackVisibility,
  type ModerationDisposition,
  type ModerationOutcome,
  type ModerationQueueSource,
  type ModerationTargetKind,
  type NotificationDeliveryStatus,
  type NotificationEventKind,
  type NotificationSuppressionReason,
  type NotificationUnsubscribeScope,
  type PublicAttachment,
  type ReportReasonCategory,
  type ViewerVote,
  type VoteDirection,
} from "../apps/community/convex/exampleContent.ts";
import { sanitizeUploadedImageBytes } from "../apps/community/convex/imageSanitizer.ts";
import {
  areFeedbackKindsMergeCompatible,
  assertBoardVersion,
  assertCommentVersion,
  assertFeedbackItemVersion,
  assertModerationQueueVersion,
  assertNoUnsupportedMarkup,
  attachmentDeliveryPath,
  buildSafeNotificationSummary,
  canReadComment,
  COMMUNITY_ATTACHMENT_LIMITS,
  COMMUNITY_ATTACHMENTS_BASE_PATH,
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_MERGE_LIMITS,
  COMMUNITY_MODERATION_LIMITS,
  COMMUNITY_NOTIFICATION_LIMITS,
  COMMUNITY_QUERY_LIMITS,
  COMMUNITY_VOTING_LIMITS,
  computeEffectiveVoteCounts,
  computeNetScoreForPolicy,
  getBoardVotingMode,
  getCommentVisibility,
  getEffectiveVoteDirection,
  isAttachmentParentReadable,
  isCommentPublished,
  isCommentWithdrawn,
  isDiscussionLocked,
  isFeedbackItemPublished,
  matchesSearchTokens,
  normalizeSearchQuery,
  resolveNextVotingPolicy,
  sanitizeAttachmentFilename,
  scoreSimilarFeedback,
  slugifyFeedbackTitle,
  stagedAttachmentDeliveryPath,
  tokenizeSearchText,
  validateAttachmentAltText,
  validateAttachmentByteSize,
  validateAttachmentContentType,
  validateBoardAccentColor,
  validateBoardCategories,
  validateBoardSlug,
  validateBoundedText,
  validateFeedbackCategoryForBoard,
  validateModerationReason,
  validateRequestId,
  validateSafeBrandMarkUrl,
} from "../apps/community/convex/policy.ts";
import type { PublicComment } from "../apps/community/convex/comments.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const wsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

function u64Base64(value: number): string {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer.toString("base64");
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  if (length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, length]), payload]);
  }
  if (length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([header, payload]);
}

function sendWsText(socket: Duplex, message: unknown) {
  if (socket.destroyed) return;
  socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(message), "utf8")));
}

const fixtureErrorDataSchema = z.object({
  code: z.string(),
  message: z.string(),
  field: z.string().optional(),
});

function parseFixtureError(
  error: unknown,
  fallbackMessage: string,
): { code: string; message: string; field?: string } {
  if (error && typeof error === "object") {
    const raw: unknown = Reflect.get(error, "data");
    const parsed = fixtureErrorDataSchema.safeParse(raw);
    if (parsed.success) {
      return {
        code: parsed.data.code,
        message: parsed.data.message,
        ...(parsed.data.field !== undefined ? { field: parsed.data.field } : {}),
      };
    }
  }
  return { code: "invalid_input", message: fallbackMessage };
}

function mutationFailure(
  socket: Duplex,
  requestId: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  sendWsText(socket, {
    type: "MutationResponse",
    requestId,
    success: false,
    result: message,
    errorData: { code, message, ...extra },
    ts: null,
    logLines: [],
  });
}

function closeWs(socket: Duplex, code = 1011, reason = "InternalServerError: Controlled outage") {
  if (socket.destroyed) return;
  const reasonBytes = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  socket.write(encodeWsFrame(0x8, payload));
  socket.end();
}

function attachWsDecoder(socket: Duplex, onMessage: (text: string) => void, onClose: () => void) {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const first = buffer[0] ?? 0;
      const second = buffer[1] ?? 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const frameLength = offset + (masked ? 4 : 0) + length;
      if (buffer.length < frameLength) return;
      const payload = Buffer.alloc(length);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const data = buffer.subarray(offset + 4, frameLength);
        for (let i = 0; i < length; i++) {
          payload[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0);
        }
      } else {
        buffer.copy(payload, 0, offset, frameLength);
      }
      buffer = buffer.subarray(frameLength);
      if (opcode === 0x8) {
        socket.end();
        onClose();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0x1) {
        onMessage(payload.toString("utf8"));
      }
    }
  });
  socket.on("close", onClose);
  socket.on("error", onClose);
}

const queryModificationSchema = z.object({
  type: z.enum(["Add", "Remove"]),
  queryId: z.number(),
  udfPath: z.string().optional(),
  args: z.array(z.unknown()).optional(),
});

const clientMessageSchema = z.object({
  type: z.string(),
  baseVersion: z.number().optional(),
  newVersion: z.number().optional(),
  modifications: z.array(queryModificationSchema).optional(),
  tokenType: z.string().optional(),
  value: z.string().optional(),
  requestId: z.number().optional(),
  udfPath: z.string().optional(),
  args: z.array(z.unknown()).optional(),
});

interface SessionState {
  socket: Duplex;
  querySetVersion: number;
  ts: number;
  identity: number;
  sessionToken: string | null;
  queries: Map<number, { udfPath: string; args: unknown[] }>;
  pendingResponses: (() => void)[];
}

interface FixturePasskey {
  id: string;
  userId: string;
  credentialID: string;
  name?: string;
  createdAt: number;
}

interface FixtureUser {
  id: string;
  handle: string;
  email: string;
  displayName: string;
  emailLinkEnabled: boolean;
  suspended: boolean;
  suspendedReason?: string;
  linkedProviders: { providerId: "github" | "google"; accountId: string; linkedAt: number }[];
}

interface FixtureBoard {
  id: string;
  slug: string;
  name: string;
  summary: string;
  brandMarkUrl?: string;
  accentColor?: string;
  categories: string[];
  published: boolean;
  archived: boolean;
  submissionsEnabled: boolean;
  discussionsEnabled: boolean;
  votingEnabled: boolean;
  votingMode: BoardVotingMode;
  positivePolicyEpoch: number;
  downvotePolicyEpoch: number;
  version: number;
}

interface FixtureItem extends FeedbackItem {
  authorUserId?: string;
  trendingUpvotes: number;
  trendingDownvotes: number;
  mergedIntoFeedbackItemId?: string;
  mergedSourceCount?: number;
}

interface FixtureBoardSuspension {
  id: string;
  boardId: string;
  userId: string;
  reason: string;
  suspendedAt: number;
  suspendedByUserId: string;
}

interface FixtureModerationReport {
  id: string;
  queueItemId: string;
  boardId: string;
  targetKind: ModerationTargetKind;
  feedbackItemId: string;
  commentId?: string;
  reporterUserId: string;
  reporterHandle: string;
  reporterDisplayName: string;
  reasonCategory: ReportReasonCategory;
  reason: string;
  createdAt: number;
}

interface FixtureModerationQueueItem {
  id: string;
  boardId: string;
  targetKind: ModerationTargetKind;
  sourceKind: ModerationQueueSource;
  disposition: ModerationDisposition;
  outcome?: ModerationOutcome;
  feedbackItemId: string;
  commentId?: string;
  targetSlug: string;
  targetTitle: string;
  targetExcerpt: string;
  targetAuthorUserId?: string;
  targetAuthorHandle?: string;
  targetAuthorDisplayName: string;
  reportCount: number;
  spamSignals: string[];
  latestReasonCategory?: ReportReasonCategory;
  latestReason: string;
  resolutionReason?: string;
  resolvedByHandle?: string;
  resolvedByDisplayName?: string;
  resolvedAt?: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

interface FixtureVote {
  boardId: string;
  feedbackItemId: string;
  userId: string;
  direction: VoteDirection;
  policyEpoch: number;
  castAt: number;
  trendingExpiresAt?: number;
}

interface FixtureAuditLog {
  id: string;
  action: string;
  actorHandle?: string;
  actorDisplayName?: string;
  targetHandle?: string;
  targetDisplayName?: string;
  boardId?: string;
  boardSlug?: string;
  boardName?: string;
  summary: string;
  createdAt: number;
}

interface FixtureComment {
  id: string;
  boardId: string;
  feedbackItemId: string;
  authorUserId?: string;
  authorName: string;
  staticTeam?: boolean;
  body: string;
  visibility: FeedbackVisibility;
  withdrawnAt?: number;
  retainPlaceholder?: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  editedAt?: number;
  mergedFromFeedbackItemId?: string;
  mergedFromSlug?: string;
  mergedFromTitle?: string;
}

interface FixtureStagedUpload {
  id: string;
  boardId: string;
  ownerUserId: string;
  targetKind: AttachmentParentKind;
  status: "pending_upload" | "ready" | "consumed" | "discarded";
  rawStorageId?: string;
  sanitizedStorageId?: string;
  contentType?: AttachmentContentType;
  width?: number;
  height?: number;
  sizeBytes?: number;
  sha256?: string;
  filename: string;
  altText: string;
  createdAt: number;
  expiresAt: number;
}

interface FixtureAttachment {
  id: string;
  boardId: string;
  parentKind: AttachmentParentKind;
  feedbackItemId: string;
  commentId?: string;
  ownerUserId: string;
  stagedUploadId: string;
  storageId: string;
  contentType: AttachmentContentType;
  width: number;
  height: number;
  sizeBytes: number;
  sha256: string;
  filename: string;
  altText: string;
  position: number;
  createdAt: number;
}

function compareCommentsAsc(a: FixtureComment, b: FixtureComment): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function excerptFixtureText(value: string, maxLen = 180): string {
  const collapsed = value.trim().replace(/\s+/g, " ");
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

interface FixtureSession {
  id: string;
  token: string;
  userId: string;
  expiresAt: string;
}

interface PendingOAuthFlow {
  provider: "github" | "google";
  redirectTo: string;
  linkUserId?: string;
}

interface FixtureOAuthTicket {
  provider: "github" | "google";
  state: string;
  accountId: string;
  email: string;
  name: string;
  linkUserId?: string;
}

interface FixtureMagicLinkChallenge {
  code: string;
  email: string;
  purpose: "sign-in" | "link";
  userId?: string;
}

export interface ScriptedOAuthOutcome {
  error?: string;
  accountId?: string;
  email?: string;
  name?: string;
}

export interface CommunityBuildArtifact {
  distDir: string;
  cleanup: () => void;
}

// Builds the standalone static Community artifact with all private Kanvil, database, Vercel,
// and Convex credentials stripped from the environment unless explicitly supplied for isolation tests.
export function buildCommunityStatic(
  envOverrides: Record<string, string | undefined> = {},
): CommunityBuildArtifact {
  const distDir = mkdtempSync(join(tmpdir(), "kanvil-community-dist-"));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "DATABASE_URL",
    "TEST_DATABASE_URL",
    "KANVIL_URL",
    "KANVIL_API_URL",
    "BETTER_AUTH_SECRET",
    "CONVEX_DEPLOYMENT",
    "CONVEX_DEPLOY_KEY",
    "VITE_CONVEX_URL",
    "VITE_CONVEX_SITE_URL",
    "VITE_PORTAL_NAME",
    "VITE_PORTAL_BRAND_MARK_URL",
    "VERCEL",
    "VERCEL_URL",
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  execFileSync(
    "pnpm",
    ["--filter", "@kanvil/community", "exec", "vp", "build", "--outDir", distDir],
    { cwd: repoRoot, env, stdio: "pipe" },
  );
  return {
    distDir,
    cleanup: () => rmSync(distDir, { recursive: true, force: true }),
  };
}

export interface CommunityFixture {
  url: string;
  unconfiguredUrl: string;
  convexUrl: string;
  hold: () => void;
  release: () => void;
  setOutage: (down: boolean) => void;
  setBoardName: (slug: string, name: string) => void;
  setBoardSubmissionsEnabled: (slug: string, enabled: boolean) => void;
  setBoardVotingMode: (slug: string, mode: BoardVotingMode) => void;
  advanceClock: (ms: number) => void;
  setBoardDiscussionsEnabled: (slug: string, enabled: boolean) => void;
  setItemVisibility: (boardSlug: string, itemSlug: string, visibility: FeedbackVisibility) => void;
  failNextUploadOnce: () => void;
  getStorageBlobCount: () => number;
  seedFeedbackItem: (input: {
    boardSlug: string;
    slug?: string;
    title: string;
    summary: string;
    kind: FeedbackKind;
    status?: FeedbackStatus;
    category: string;
    visibility?: FeedbackVisibility;
    authorName?: string;
    createdAt?: number;
    upvotes?: number;
    downvotes?: number;
    trendingUpvotes?: number;
    trendingDownvotes?: number;
  }) => FeedbackItem;
  seedComment: (input: {
    boardSlug: string;
    itemSlug: string;
    id?: string;
    authorName: string;
    authorUserId?: string;
    staticTeam?: boolean;
    body: string;
    visibility?: FeedbackVisibility;
    createdAt?: number;
  }) => PublicComment;
  editCommentExternally: (commentId: string, body: string) => void;
  setNextCommentError: (error: { code: string; message: string } | null) => void;
  grantBoardMaintainerLive: (boardSlug: string, handle: string) => void;
  getBoardItems: (boardSlug: string) => readonly FeedbackItem[];
  setNextOAuthOutcome: (outcome: ScriptedOAuthOutcome) => void;
  getEmailLinks: () => readonly {
    email: string;
    purpose: "sign-in" | "link";
    code: string;
    url: string;
  }[];
  getNotificationEmails: () => readonly {
    to: string;
    subject: string;
    text: string;
    requestUnsubscribeToken: string;
    allUnsubscribeToken: string;
    idempotencyKey: string;
  }[];
  setFailNextNotificationMail: (fail: boolean) => void;
  seedExpiredUnsubscribeToken: (input: {
    email: string;
    scope: NotificationUnsubscribeScope;
    boardSlug?: string;
    itemSlug?: string;
  }) => string;
  issueBootstrapToken: () => string;
  seedParticipant: (input: { email: string; displayName: string }) => {
    id: string;
    handle: string;
  };
  revokeBoardMaintainerLive: (boardSlug: string, handle: string) => void;
  exportSnapshot: (outputPath: string) => void;
  importSnapshot: (inputPath: string) => void;
  close: () => Promise<void>;
}

function listenLoopback(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected an ephemeral TCP port"));
        return;
      }
      resolvePort(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.closeAllConnections();
    server.close(() => resolveClose());
  });
}

function makeFakeJwt(userId: string, sessionId: string, sessionToken: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: sessionId,
      userId,
      sessionId,
      sessionToken,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString("base64url");
  return `${header}.${payload}.fixture-sig`;
}

function parseFakeJwtSessionToken(token: string | undefined): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const parsed = z
      .object({ sessionToken: z.string() })
      .safeParse(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
    return parsed.success ? parsed.data.sessionToken : null;
  } catch {
    return null;
  }
}

function extractSessionTokenFromHeaders(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    const raw = auth.slice("Bearer ".length).trim();
    return parseFakeJwtSessionToken(raw) ?? raw;
  }
  return null;
}

export async function startCommunityFixture(
  distDir: string,
  options: {
    holdInitialQuery?: boolean;
    authMethods?: {
      providers: readonly ("github" | "google")[];
      emailLink: boolean;
      passkey?: boolean;
    };
    host?: "127.0.0.1" | "localhost";
    stateFile?: string;
  } = {},
): Promise<CommunityFixture> {
  let held = options.holdInitialQuery ?? false;
  let outage = false;
  let clockOffsetMs = 0;
  const fixtureNow = () => Date.now() + clockOffsetMs;
  let boards: FixtureBoard[] = exampleBoards.map((board) => ({
    ...board,
    id: `board_${board.slug}`,
    categories: board.categories ? [...board.categories] : [],
    published: true,
    archived: false,
    submissionsEnabled: true,
    discussionsEnabled: true,
    votingEnabled: true,
    votingMode: board.votingMode ?? "positive",
    positivePolicyEpoch: 0,
    downvotePolicyEpoch: 0,
    version: 1,
  }));
  const items: FixtureItem[] = exampleFeedbackItems.map((item) => ({
    ...item,
    boardId: `board_${item.projectSlug}`,
    trendingUpvotes: Math.max(0, item.trendingScore),
    trendingDownvotes: Math.max(0, -item.trendingScore),
    comments: item.comments.map((comment) => ({ ...comment })),
  }));
  const votesByKey = new Map<string, FixtureVote>();
  const fixtureComments: FixtureComment[] = [];
  for (const item of items) {
    for (const comment of item.comments) {
      fixtureComments.push({
        id: comment.id,
        boardId: item.boardId ?? `board_${item.projectSlug}`,
        feedbackItemId: item.id,
        authorName: comment.authorName,
        ...(comment.authorRole === "team" ? { staticTeam: true } : {}),
        body: comment.body,
        visibility: "public",
        version: 1,
        createdAt: comment.createdAt,
        updatedAt: comment.createdAt,
      });
    }
  }
  const submissionReceipts = new Map<string, { requestHash: string; itemId: string }>();
  const commentReceipts = new Map<string, { requestHash: string; commentId: string }>();
  let itemSeq = 0;
  let commentSeq = 0;
  let storageSeq = 0;
  let stagedSeq = 0;
  let attachmentSeq = 0;
  let failNextUpload = false;
  const storageBlobs = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const uploadTokens = new Map<string, string>();
  const stagedUploads = new Map<string, FixtureStagedUpload>();
  const fixtureAttachments = new Map<string, FixtureAttachment>();
  let nextCommentError: { code: string; message: string } | null = null;
  const ownerIds = new Set<string>();
  const ownerGrantedAt = new Map<string, number>();
  const boardGrants = new Map<string, Map<string, number>>();
  const boardSuspensions = new Map<string, Map<string, FixtureBoardSuspension>>();
  const moderationQueueItems: FixtureModerationQueueItem[] = [];
  const moderationReports: FixtureModerationReport[] = [];
  let boardSuspensionSeq = 0;
  let queueSeq = 0;
  let reportSeq = 0;
  const auditLogs: FixtureAuditLog[] = [];
  let auditSeq = 0;
  let bootstrapToken: string | null = null;
  let bootstrappedAt: number | undefined;
  let installationSettings = {
    accountWriteLimitMax: 20,
    accountWriteLimitWindowMs: 60_000,
    boardWriteLimitMax: 100,
    boardWriteLimitWindowMs: 60_000,
  };
  const rawAuthMethods = options.authMethods ?? {
    providers: ["github", "google"] as const,
    emailLink: true,
    passkey: true,
  };
  const authMethods = {
    providers: rawAuthMethods.providers,
    emailLink: rawAuthMethods.emailLink,
    passkey:
      rawAuthMethods.passkey ?? (rawAuthMethods.providers.length > 0 || rawAuthMethods.emailLink),
  };
  const sessions = new Set<SessionState>();
  const usersById = new Map<string, FixtureUser>();
  const passkeysById = new Map<string, FixturePasskey>();
  let passkeySeq = 0;
  const passkeyChallenges = new Map<
    string,
    { type: "registration" | "authentication"; userId?: string }
  >();
  const authSessionsByToken = new Map<string, FixtureSession>();
  const pendingOAuth = new Map<string, PendingOAuthFlow>();
  const oauthTickets = new Map<string, FixtureOAuthTicket>();
  const pendingMagicLinks = new Map<string, FixtureMagicLinkChallenge>();
  const emailLinks: { email: string; purpose: "sign-in" | "link"; code: string; url: string }[] =
    [];
  const fixtureSubscriptions: {
    id: string;
    boardId: string;
    feedbackItemId: string;
    userId: string;
    createdAt: number;
  }[] = [];
  const fixtureSubscriptionOptOuts = new Set<string>();
  const fixtureMergeOps = new Map<
    string,
    {
      operationId: string;
      boardId: string;
      boardSlug: string;
      sourceItemId: string;
      sourceSlug: string;
      sourceTitle: string;
      destinationItemId: string;
      destinationSlug: string;
      destinationTitle: string;
      requestId: string;
      requestHash: string;
      status: "completed";
      phase: "done";
      batchesProcessed: number;
      preservedSourceCommentId?: string;
      chainsCollapsed: number;
      commentsMoved: number;
      hiddenCommentsMoved: number;
      attachmentsMoved: number;
      votesMigrated: number;
      votesDeduplicated: number;
      votesConflicted: number;
      followersMigrated: number;
      followersDeduplicated: number;
      followersOptedOut: number;
      createdAt: number;
      updatedAt: number;
      completedAt: number;
    }
  >();
  let mergeOpSeq = 0;
  const fixturePreferences = new Map<
    string,
    {
      emailEnabled: boolean;
      newReplyEnabled: boolean;
      statusChangeEnabled: boolean;
      releasePublishedEnabled: boolean;
      updatedAt: number;
    }
  >();
  const fixtureDeliveries: {
    id: string;
    idempotencyKey: string;
    eventKind: NotificationEventKind;
    boardId: string;
    boardSlug: string;
    boardName: string;
    feedbackItemId: string;
    itemSlug: string;
    itemTitle: string;
    commentId?: string;
    recipientUserId: string;
    actorDisplayName: string;
    summaryExcerpt: string;
    status: NotificationDeliveryStatus;
    suppressionReason?: NotificationSuppressionReason;
    attemptCount: number;
    maxAttempts: number;
    retryable: boolean;
    lastAttemptAt?: number;
    sentAt?: number;
    lastError?: string;
    createdAt: number;
    updatedAt: number;
  }[] = [];
  const fixtureUnsubscribeTokens = new Map<
    string,
    {
      authUserId: string;
      scope: NotificationUnsubscribeScope;
      boardId?: string;
      feedbackItemId?: string;
      expiresAt: number;
      redeemedAt?: number;
    }
  >();
  const capturedNotificationEmails: {
    to: string;
    subject: string;
    text: string;
    requestUnsubscribeToken: string;
    allUnsubscribeToken: string;
    idempotencyKey: string;
  }[] = [];
  let failNextNotificationMail = false;
  let subscriptionSeq = 0;
  let deliverySeq = 0;

  function getEffectiveFixturePrefs(userId: string) {
    return (
      fixturePreferences.get(userId) ?? {
        emailEnabled: true,
        newReplyEnabled: true,
        statusChangeEnabled: true,
        releasePublishedEnabled: true,
        updatedAt: Date.now(),
      }
    );
  }

  function deliverFixtureNotificationRecord(
    delivery: (typeof fixtureDeliveries)[number],
    now: number,
  ) {
    const recipient = usersById.get(delivery.recipientUserId);
    const board = boards.find((b) => b.id === delivery.boardId);
    const item = items.find((i) => i.id === delivery.feedbackItemId);
    const comment = delivery.commentId
      ? fixtureComments.find((c) => c.id === delivery.commentId)
      : undefined;
    if (
      !board ||
      !item ||
      !isFeedbackItemPublished(board, item) ||
      (delivery.eventKind === "comment_created" &&
        (!comment || getCommentVisibility(comment) !== "public" || isCommentWithdrawn(comment)))
    ) {
      delivery.status = "suppressed";
      delivery.suppressionReason = "content_unavailable";
      delivery.retryable = false;
      delivery.updatedAt = now;
      return;
    }
    if (!recipient || recipient.suspended) {
      delivery.status = "suppressed";
      delivery.suppressionReason = "account_suspended";
      delivery.retryable = false;
      delivery.updatedAt = now;
      return;
    }
    if (!isUserOwner(recipient) && isUserSuspendedOnBoard(recipient, board.id)) {
      delivery.status = "suppressed";
      delivery.suppressionReason = "board_suspended";
      delivery.retryable = false;
      delivery.updatedAt = now;
      return;
    }
    const stillFollowing = fixtureSubscriptions.some(
      (s) => s.feedbackItemId === item.id && s.userId === recipient.id,
    );
    if (!stillFollowing) {
      delivery.status = "suppressed";
      delivery.suppressionReason = "unsubscribed";
      delivery.retryable = false;
      delivery.updatedAt = now;
      return;
    }
    const prefs = getEffectiveFixturePrefs(recipient.id);
    if (
      !prefs.emailEnabled ||
      (delivery.eventKind === "comment_created" && !prefs.newReplyEnabled)
    ) {
      delivery.status = "suppressed";
      delivery.suppressionReason = "preferences_disabled";
      delivery.retryable = false;
      delivery.updatedAt = now;
      return;
    }

    delivery.attemptCount += 1;
    delivery.lastAttemptAt = now;
    delivery.updatedAt = now;

    if (failNextNotificationMail) {
      failNextNotificationMail = false;
      delivery.status = "failed";
      delivery.retryable = true;
      delivery.lastError = "Email delivery provider timed out";
      return;
    }

    const requestUnsubscribeToken = randomBytes(24).toString("hex");
    const allUnsubscribeToken = randomBytes(24).toString("hex");
    const expiresAt = now + COMMUNITY_NOTIFICATION_LIMITS.unsubscribeTokenTtlMs;
    fixtureUnsubscribeTokens.set(requestUnsubscribeToken, {
      authUserId: recipient.id,
      scope: "request",
      boardId: board.id,
      feedbackItemId: item.id,
      expiresAt,
    });
    fixtureUnsubscribeTokens.set(allUnsubscribeToken, {
      authUserId: recipient.id,
      scope: "all_activity",
      expiresAt,
    });

    const permalink = `${staticOrigin}/${encodeURIComponent(board.slug)}/p/${encodeURIComponent(item.slug)}${delivery.commentId ? `#comment-${encodeURIComponent(delivery.commentId)}` : ""}`;
    const subject = `[${board.name}] New reply on "${item.title}"`;
    const text = [
      `${delivery.actorDisplayName} posted a reply on "${item.title}":`,
      "",
      delivery.summaryExcerpt,
      "",
      `View update: ${permalink}`,
      "",
      `Stop updates for this request: ${staticOrigin}/unsubscribe?token=${requestUnsubscribeToken}`,
      `Turn off all activity emails: ${staticOrigin}/unsubscribe?token=${allUnsubscribeToken}`,
    ].join("\n");

    capturedNotificationEmails.push({
      to: recipient.email,
      subject,
      text,
      requestUnsubscribeToken,
      allUnsubscribeToken,
      idempotencyKey: delivery.idempotencyKey,
    });
    delivery.status = "sent";
    delivery.sentAt = now;
    delivery.retryable = false;
    delete delivery.lastError;
  }

  function dispatchFixtureReplyNotifications(
    board: FixtureBoard,
    item: FixtureItem,
    comment: FixtureComment,
    author: FixtureUser,
    now: number,
  ) {
    const subs = fixtureSubscriptions.filter((s) => s.feedbackItemId === item.id);
    for (const sub of subs) {
      if (sub.userId === author.id) continue;
      deliverySeq += 1;
      const idempotencyKey = `kanvil-community-${createHash("sha256")
        .update(`comment_created:${comment.id}:${sub.userId}`)
        .digest("hex")
        .slice(0, 32)}`;
      const delivery: (typeof fixtureDeliveries)[number] = {
        id: `del_${deliverySeq}`,
        idempotencyKey,
        eventKind: "comment_created",
        boardId: board.id,
        boardSlug: board.slug,
        boardName: board.name,
        feedbackItemId: item.id,
        itemSlug: item.slug,
        itemTitle: item.title,
        commentId: comment.id,
        recipientUserId: sub.userId,
        actorDisplayName: author.displayName,
        summaryExcerpt: buildSafeNotificationSummary(comment.body),
        status: "queued",
        attemptCount: 0,
        maxAttempts: COMMUNITY_NOTIFICATION_LIMITS.maxDeliveryAttempts,
        retryable: true,
        createdAt: now,
        updatedAt: now,
      };
      fixtureDeliveries.push(delivery);
      deliverFixtureNotificationRecord(delivery, now);
    }
  }
  let nextOAuthOutcome: ScriptedOAuthOutcome = {
    accountId: "gh-default-1",
    email: "member@example.test",
    name: "Synthetic Member",
  };
  let userSeq = 0;

  const persistedStateSchema = z.object({
    boards: z.array(
      z.object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        summary: z.string(),
        brandMarkUrl: z.string().optional(),
        accentColor: z.string().optional(),
        categories: z.array(z.string()).optional(),
        published: z.boolean(),
        archived: z.boolean(),
        submissionsEnabled: z.boolean(),
        discussionsEnabled: z.boolean(),
        votingEnabled: z.boolean(),
        votingMode: z.enum(["up_down", "positive", "disabled"]).optional(),
        positivePolicyEpoch: z.number().optional(),
        downvotePolicyEpoch: z.number().optional(),
        version: z.number().optional(),
      }),
    ),
    ownerIds: z.array(z.string()),
    ownerGrantedAt: z.array(z.tuple([z.string(), z.number()])),
    boardGrants: z.array(z.tuple([z.string(), z.array(z.tuple([z.string(), z.number()]))])),
    auditLogs: z.array(
      z.object({
        id: z.string(),
        action: z.string(),
        actorHandle: z.string().optional(),
        actorDisplayName: z.string().optional(),
        targetHandle: z.string().optional(),
        targetDisplayName: z.string().optional(),
        boardId: z.string().optional(),
        boardSlug: z.string().optional(),
        boardName: z.string().optional(),
        summary: z.string(),
        createdAt: z.number(),
      }),
    ),
    auditSeq: z.number(),
    bootstrapToken: z.string().nullable(),
    bootstrappedAt: z.number().optional(),
    installationSettings: z.object({
      accountWriteLimitMax: z.number(),
      accountWriteLimitWindowMs: z.number(),
      boardWriteLimitMax: z.number(),
      boardWriteLimitWindowMs: z.number(),
    }),
    users: z.array(
      z.object({
        id: z.string(),
        handle: z.string(),
        email: z.string(),
        displayName: z.string(),
        emailLinkEnabled: z.boolean(),
        suspended: z.boolean(),
        suspendedReason: z.string().optional(),
        linkedProviders: z.array(
          z.object({
            providerId: z.enum(["github", "google"]),
            accountId: z.string(),
            linkedAt: z.number(),
          }),
        ),
      }),
    ),
    authSessions: z.array(
      z.object({
        id: z.string(),
        token: z.string(),
        userId: z.string(),
        expiresAt: z.string(),
      }),
    ),
    userSeq: z.number(),
  });

  function serializeState(): string {
    return JSON.stringify({
      boards,
      ownerIds: [...ownerIds],
      ownerGrantedAt: [...ownerGrantedAt.entries()],
      boardGrants: [...boardGrants.entries()].map(([boardId, grants]) => [
        boardId,
        [...grants.entries()],
      ]),
      auditLogs,
      auditSeq,
      bootstrapToken,
      ...(bootstrappedAt !== undefined ? { bootstrappedAt } : {}),
      installationSettings,
      users: [...usersById.values()],
      authSessions: [...authSessionsByToken.values()],
      userSeq,
    });
  }

  function applySerializedState(raw: string) {
    const parsed = persistedStateSchema.parse(JSON.parse(raw));
    boards = parsed.boards.map((board) => ({
      id: board.id,
      slug: board.slug,
      name: board.name,
      summary: board.summary,
      categories: board.categories ? [...board.categories] : [],
      published: board.published,
      archived: board.archived,
      submissionsEnabled: board.submissionsEnabled,
      discussionsEnabled: board.discussionsEnabled,
      votingEnabled: board.votingEnabled,
      votingMode: board.votingMode ?? (board.votingEnabled ? "positive" : "disabled"),
      positivePolicyEpoch: board.positivePolicyEpoch ?? 0,
      downvotePolicyEpoch: board.downvotePolicyEpoch ?? 0,
      version: board.version ?? 1,
      ...(board.brandMarkUrl !== undefined ? { brandMarkUrl: board.brandMarkUrl } : {}),
      ...(board.accentColor !== undefined ? { accentColor: board.accentColor } : {}),
    }));
    ownerIds.clear();
    for (const id of parsed.ownerIds) ownerIds.add(id);
    ownerGrantedAt.clear();
    for (const [id, ts] of parsed.ownerGrantedAt) ownerGrantedAt.set(id, ts);
    boardGrants.clear();
    for (const [boardId, grants] of parsed.boardGrants) {
      boardGrants.set(boardId, new Map(grants));
    }
    auditLogs.splice(
      0,
      auditLogs.length,
      ...parsed.auditLogs.map((entry) => ({
        id: entry.id,
        action: entry.action,
        summary: entry.summary,
        createdAt: entry.createdAt,
        ...(entry.actorHandle !== undefined ? { actorHandle: entry.actorHandle } : {}),
        ...(entry.actorDisplayName !== undefined
          ? { actorDisplayName: entry.actorDisplayName }
          : {}),
        ...(entry.targetHandle !== undefined ? { targetHandle: entry.targetHandle } : {}),
        ...(entry.targetDisplayName !== undefined
          ? { targetDisplayName: entry.targetDisplayName }
          : {}),
        ...(entry.boardId !== undefined ? { boardId: entry.boardId } : {}),
        ...(entry.boardSlug !== undefined ? { boardSlug: entry.boardSlug } : {}),
        ...(entry.boardName !== undefined ? { boardName: entry.boardName } : {}),
      })),
    );
    auditSeq = parsed.auditSeq;
    bootstrapToken = parsed.bootstrapToken;
    bootstrappedAt = parsed.bootstrappedAt;
    installationSettings = { ...parsed.installationSettings };
    usersById.clear();
    for (const user of parsed.users) {
      usersById.set(user.id, {
        id: user.id,
        handle: user.handle,
        email: user.email,
        displayName: user.displayName,
        emailLinkEnabled: user.emailLinkEnabled,
        suspended: user.suspended,
        linkedProviders: [...user.linkedProviders],
        ...(user.suspendedReason !== undefined ? { suspendedReason: user.suspendedReason } : {}),
      });
    }
    authSessionsByToken.clear();
    for (const authSession of parsed.authSessions) {
      authSessionsByToken.set(authSession.token, authSession);
    }
    userSeq = parsed.userSeq;
  }

  function persistState() {
    if (!options.stateFile) return;
    writeFileSync(options.stateFile, serializeState(), { mode: 0o600 });
  }

  if (options.stateFile && existsSync(options.stateFile)) {
    applySerializedState(readFileSync(options.stateFile, "utf8"));
  }

  function findUserByEmail(email: string): FixtureUser | undefined {
    const normalized = email.trim().toLowerCase();
    for (const user of usersById.values()) {
      if (user.email === normalized) return user;
    }
    return undefined;
  }

  function findUserByProvider(
    providerId: "github" | "google",
    accountId: string,
  ): FixtureUser | undefined {
    for (const user of usersById.values()) {
      if (
        user.linkedProviders.some(
          (entry) => entry.providerId === providerId && entry.accountId === accountId,
        )
      ) {
        return user;
      }
    }
    return undefined;
  }

  function createSessionFor(user: FixtureUser): FixtureSession {
    const token = `tok_${randomBytes(12).toString("hex")}`;
    const session: FixtureSession = {
      id: `sess_${randomBytes(6).toString("hex")}`,
      token,
      userId: user.id,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    authSessionsByToken.set(token, session);
    persistState();
    return session;
  }

  function resolveSessionByToken(token: string | null): {
    session: FixtureSession;
    user: FixtureUser;
  } | null {
    if (!token) return null;
    const session = authSessionsByToken.get(token);
    if (!session) return null;
    const user = usersById.get(session.userId);
    if (!user) return null;
    return { session, user };
  }

  function findUserByHandle(handle: string): FixtureUser | undefined {
    for (const user of usersById.values()) {
      if (user.handle === handle) return user;
    }
    return undefined;
  }

  function suspendedBoardIdsFor(user: FixtureUser): string[] {
    const result: string[] = [];
    for (const [boardId, entries] of boardSuspensions.entries()) {
      if (entries.has(user.id)) result.push(boardId);
    }
    return result;
  }

  function isUserSuspendedOnBoard(user: FixtureUser, boardId: string): boolean {
    return boardSuspensions.get(boardId)?.has(user.id) ?? false;
  }

  function maintainerBoardIdsFor(user: FixtureUser): string[] {
    if (user.suspended) return [];
    const result: string[] = [];
    for (const [boardId, grants] of boardGrants.entries()) {
      if (grants.has(user.id) && !isUserSuspendedOnBoard(user, boardId)) result.push(boardId);
    }
    return result;
  }

  function isUserOwner(user: FixtureUser): boolean {
    return !user.suspended && ownerIds.has(user.id);
  }

  function actorForUser(user: FixtureUser | null) {
    return {
      authenticated: user !== null,
      suspended: user?.suspended ?? false,
      isOwner: user ? isUserOwner(user) : false,
      maintainerBoardIds: new Set(user ? maintainerBoardIdsFor(user) : []),
      suspendedBoardIds: new Set(user ? suspendedBoardIdsFor(user) : []),
    };
  }

  function recordAudit(entry: Omit<FixtureAuditLog, "id" | "createdAt">) {
    auditSeq += 1;
    auditLogs.unshift({
      id: `audit_${auditSeq}`,
      ...entry,
      createdAt: Date.now(),
    });
  }

  function expireFixtureTrendingVotes(now: number) {
    for (const vote of votesByKey.values()) {
      if (vote.trendingExpiresAt === undefined || vote.trendingExpiresAt > now) continue;
      delete vote.trendingExpiresAt;
      const item = items.find((candidate) => candidate.id === vote.feedbackItemId);
      const board = boards.find((candidate) => candidate.id === vote.boardId);
      if (!item || !board) continue;
      const effective = getEffectiveVoteDirection(vote, board, item.kind);
      if (effective !== vote.direction) continue;
      if (vote.direction === "up") {
        item.trendingUpvotes = Math.max(0, item.trendingUpvotes - 1);
      } else {
        item.trendingDownvotes = Math.max(0, item.trendingDownvotes - 1);
      }
      item.trendingScore = computeNetScoreForPolicy(
        item.trendingUpvotes,
        item.trendingDownvotes,
        board.votingMode,
        item.kind,
      );
    }
  }

  function applyBoardVotingPolicyTransition(
    board: FixtureBoard,
    prevMode: BoardVotingMode,
    nextMode: BoardVotingMode,
  ) {
    if (nextMode === "disabled" && prevMode !== "disabled") {
      board.positivePolicyEpoch += 1;
      if (prevMode === "up_down") board.downvotePolicyEpoch += 1;
      for (const item of items) {
        if (item.projectSlug !== board.slug) continue;
        item.votes = 0;
        item.upvotes = 0;
        item.downvotes = 0;
        item.affectedCount = 0;
        item.netScore = 0;
        item.trendingUpvotes = 0;
        item.trendingDownvotes = 0;
        item.trendingScore = 0;
      }
    } else if (nextMode === "positive" && prevMode === "up_down") {
      board.downvotePolicyEpoch += 1;
      for (const item of items) {
        if (item.projectSlug !== board.slug) continue;
        item.downvotes = 0;
        item.trendingDownvotes = 0;
        item.netScore = item.upvotes;
        item.votes = item.upvotes;
        item.affectedCount = item.kind === "bug" ? item.upvotes : 0;
        item.trendingScore = item.trendingUpvotes;
      }
    }
  }

  function toPublicFixtureAttachment(att: FixtureAttachment): PublicAttachment {
    return {
      id: att.id,
      filename: att.filename,
      altText: att.altText,
      contentType: att.contentType,
      width: att.width,
      height: att.height,
      sizeBytes: att.sizeBytes,
      url: attachmentDeliveryPath(att.id),
      createdAt: att.createdAt,
    };
  }

  function reclaimFixtureStorageIfUnreferenced(storageId: string) {
    for (const att of fixtureAttachments.values()) {
      if (att.storageId === storageId) return;
    }
    for (const staged of stagedUploads.values()) {
      if (
        (staged.status === "ready" || staged.status === "pending_upload") &&
        (staged.sanitizedStorageId === storageId || staged.rawStorageId === storageId)
      ) {
        return;
      }
    }
    storageBlobs.delete(storageId);
  }

  function bindFixtureAttachments(input: {
    user: FixtureUser;
    board: FixtureBoard;
    parentKind: AttachmentParentKind;
    feedbackItemId: string;
    commentId?: string;
    rawAttachments: readonly { stagedUploadId: string; altText?: string | undefined }[] | undefined;
    now: number;
  }): PublicAttachment[] {
    const raw = input.rawAttachments ?? [];
    if (raw.length === 0) return [];
    const maxCount =
      input.parentKind === "submission"
        ? COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerSubmission
        : COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerComment;
    if (raw.length > maxCount) {
      throw {
        data: {
          code: "attachment_limit_reached",
          message: `You can attach at most ${maxCount} screenshots.`,
          field: "attachments",
        },
      };
    }
    const resolvedEntries: { staged: FixtureStagedUpload; altText: string }[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      const id = entry.stagedUploadId.trim();
      if (!id || seen.has(id)) {
        throw {
          data: {
            code: "invalid_input",
            message: "Each staged screenshot can only be attached once.",
            field: "attachments",
          },
        };
      }
      seen.add(id);
      const staged = stagedUploads.get(id);
      if (!staged) {
        throw {
          data: {
            code: "not_found",
            message: "Staged screenshot not found.",
            field: "attachments",
          },
        };
      }
      if (staged.ownerUserId !== input.user.id || staged.boardId !== input.board.id) {
        throw {
          data: {
            code: "forbidden",
            message: "You can only attach your own uploaded screenshots.",
            field: "attachments",
          },
        };
      }
      if (staged.targetKind !== input.parentKind) {
        throw {
          data: {
            code: "invalid_input",
            message: "This upload was prepared for a different composer.",
            field: "attachments",
          },
        };
      }
      if (
        staged.status !== "ready" ||
        staged.expiresAt <= input.now ||
        !staged.sanitizedStorageId ||
        !staged.contentType ||
        staged.width === undefined ||
        staged.height === undefined ||
        staged.sizeBytes === undefined ||
        !staged.sha256
      ) {
        throw {
          data: {
            code: "conflict",
            message: "This uploaded screenshot expired or has already been attached.",
            field: "attachments",
          },
        };
      }
      const altText =
        entry.altText !== undefined ? validateAttachmentAltText(entry.altText) : staged.altText;
      resolvedEntries.push({ staged, altText });
    }

    const created: PublicAttachment[] = [];
    for (let position = 0; position < resolvedEntries.length; position += 1) {
      const { staged, altText } = resolvedEntries[position]!;
      staged.status = "consumed";
      staged.altText = altText;
      attachmentSeq += 1;
      const att: FixtureAttachment = {
        id: `att_${attachmentSeq}`,
        boardId: input.board.id,
        parentKind: input.parentKind,
        feedbackItemId: input.feedbackItemId,
        ...(input.commentId !== undefined ? { commentId: input.commentId } : {}),
        ownerUserId: input.user.id,
        stagedUploadId: staged.id,
        storageId: staged.sanitizedStorageId!,
        contentType: staged.contentType!,
        width: staged.width!,
        height: staged.height!,
        sizeBytes: staged.sizeBytes!,
        sha256: staged.sha256!,
        filename: staged.filename,
        altText,
        position,
        createdAt: input.now,
      };
      fixtureAttachments.set(att.id, att);
      created.push(toPublicFixtureAttachment(att));
    }
    return created;
  }

  function listFixtureAttachmentsForItem(feedbackItemId: string): PublicAttachment[] {
    return [...fixtureAttachments.values()]
      .filter((att) => att.parentKind === "submission" && att.feedbackItemId === feedbackItemId)
      .toSorted((a, b) => a.position - b.position || a.createdAt - b.createdAt)
      .map(toPublicFixtureAttachment);
  }

  function listFixtureAttachmentsForComment(commentId: string): PublicAttachment[] {
    return [...fixtureAttachments.values()]
      .filter((att) => att.parentKind === "comment" && att.commentId === commentId)
      .toSorted((a, b) => a.position - b.position || a.createdAt - b.createdAt)
      .map(toPublicFixtureAttachment);
  }

  function resolveCanonicalFixtureItem(itemId: string): {
    requested: FixtureItem;
    canonical: FixtureItem;
    redirected: boolean;
  } | null {
    const requested = items.find((candidate) => candidate.id === itemId);
    if (!requested) return null;
    const visited = new Set<string>([requested.id]);
    let current = requested;
    let hops = 0;
    while (current.mergedIntoFeedbackItemId !== undefined) {
      if (hops >= COMMUNITY_MERGE_LIMITS.maxCanonicalHops) return null;
      const nextId = current.mergedIntoFeedbackItemId;
      if (visited.has(nextId)) return null;
      const next = items.find((candidate) => candidate.id === nextId);
      if (!next) return null;
      visited.add(nextId);
      current = next;
      hops += 1;
    }
    return {
      requested,
      canonical: current,
      redirected: current.id !== requested.id,
    };
  }

  function resolveCanonicalFixtureItemBySlug(boardSlug: string, itemSlug: string) {
    const requested = items.find(
      (candidate) => candidate.projectSlug === boardSlug && candidate.slug === itemSlug,
    );
    if (!requested) return null;
    return resolveCanonicalFixtureItem(requested.id);
  }

  function projectItemForViewer(
    item: FixtureItem,
    board: FixtureBoard,
    viewerUserId: string | null,
    redirectedFromSlug?: string,
  ): FeedbackItem {
    const counts = computeEffectiveVoteCounts(item, board);
    const vote = viewerUserId !== null ? votesByKey.get(`${item.id}:${viewerUserId}`) : undefined;
    const viewerVote = getEffectiveVoteDirection(vote, board, item.kind);
    const itemAttachments = listFixtureAttachmentsForItem(item.id);
    return {
      id: item.id,
      ...(item.boardId !== undefined ? { boardId: item.boardId } : {}),
      projectSlug: item.projectSlug,
      slug: item.slug,
      title: item.title,
      summary: item.summary,
      kind: item.kind,
      status: item.status,
      category: item.category,
      visibility: item.visibility,
      ...(item.discussionLocked ? { discussionLocked: true } : {}),
      version: item.version,
      votes: counts.netScore,
      upvotes: counts.upvotes,
      downvotes: counts.downvotes,
      affectedCount: counts.affectedCount,
      netScore: counts.netScore,
      trendingScore: counts.trendingScore,
      viewerVote,
      commentCount: item.commentCount,
      authorName: item.authorName,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      ...(item.releaseTag !== undefined ? { releaseTag: item.releaseTag } : {}),
      ...(redirectedFromSlug !== undefined ? { redirectedFromSlug } : {}),
      ...(item.mergedSourceCount !== undefined && item.mergedSourceCount > 0
        ? { mergedSourceCount: item.mergedSourceCount }
        : {}),
      ...(itemAttachments.length > 0 ? { attachments: itemAttachments } : {}),
      comments: item.comments.map((comment) => ({ ...comment })),
    };
  }

  function projectFixtureComment(
    comment: FixtureComment,
    board: FixtureBoard,
    viewer: FixtureUser | null,
    canAuthorMutate: boolean,
  ): PublicComment {
    const visibility = getCommentVisibility(comment);
    if (isCommentWithdrawn(comment)) {
      return {
        id: comment.id,
        boardId: comment.boardId,
        feedbackItemId: comment.feedbackItemId,
        visibility,
        withdrawn: true,
        ...(comment.withdrawnAt !== undefined ? { withdrawnAt: comment.withdrawnAt } : {}),
        version: comment.version,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
        canEdit: false,
        canWithdraw: false,
      };
    }
    const authorUser = comment.authorUserId ? usersById.get(comment.authorUserId) : undefined;
    const isTeam = authorUser
      ? !authorUser.suspended &&
        (isUserOwner(authorUser) || maintainerBoardIdsFor(authorUser).includes(board.id))
      : Boolean(comment.staticTeam);
    const isAuthor = Boolean(viewer && comment.authorUserId && viewer.id === comment.authorUserId);
    const canAct =
      comment.mergedFromFeedbackItemId === undefined &&
      isAuthor &&
      canAuthorMutate &&
      visibility === "public";
    const commentAttachments = listFixtureAttachmentsForComment(comment.id);
    return {
      id: comment.id,
      boardId: comment.boardId,
      feedbackItemId: comment.feedbackItemId,
      authorName: authorUser?.displayName ?? comment.authorName,
      ...(isTeam ? { authorRole: "team" as const } : {}),
      body: comment.body,
      visibility,
      withdrawn: false,
      version: comment.version,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      ...(comment.editedAt !== undefined ? { editedAt: comment.editedAt } : {}),
      ...(commentAttachments.length > 0 ? { attachments: commentAttachments } : {}),
      ...(comment.mergedFromSlug !== undefined ? { mergedFromSlug: comment.mergedFromSlug } : {}),
      ...(comment.mergedFromTitle !== undefined
        ? { mergedFromTitle: comment.mergedFromTitle }
        : {}),
      canEdit: canAct,
      canWithdraw: canAct,
    };
  }
  function evaluateQuery(udfPath: string, args: unknown[], wsSession: SessionState) {
    expireFixtureTrendingVotes(fixtureNow());
    if (udfPath === "portal:status") {
      const first = args[0];
      if (
        args.length !== 1 ||
        typeof first !== "object" ||
        first === null ||
        Array.isArray(first) ||
        Object.keys(first).length > 0
      ) {
        return {
          ok: false as const,
          errorMessage: "Arguments failed validation for portal:status",
        };
      }
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      const viewerId = resolved && !resolved.user.suspended ? resolved.user.id : null;
      const publishedBoardsRaw = boards.filter((board) => board.published && !board.archived);
      const boardBySlug = new Map(publishedBoardsRaw.map((board) => [board.slug, board]));
      const publishedBoards = publishedBoardsRaw.map(
        ({ slug, name, summary, brandMarkUrl, accentColor, categories, votingMode }) => ({
          slug,
          name,
          summary,
          ...(brandMarkUrl ? { brandMarkUrl } : {}),
          ...(accentColor ? { accentColor } : {}),
          ...(categories.length > 0 ? { categories: [...categories] } : {}),
          votingMode,
        }),
      );
      return {
        ok: true as const,
        value: {
          state: "ready",
          configured: true,
          boards: publishedBoards,
          items: items
            .filter(
              (item) =>
                boardBySlug.has(item.projectSlug) &&
                item.visibility === "public" &&
                item.mergedIntoFeedbackItemId === undefined,
            )
            .map((item) =>
              projectItemForViewer(item, boardBySlug.get(item.projectSlug)!, viewerId),
            ),
        },
      };
    }

    if (udfPath === "portal:getBoard") {
      const parsed = z
        .object({
          slug: z.string(),
          sort: z.enum(["recent", "top", "trending"]).optional(),
          q: z.string().optional(),
          status: z.enum(["under_review", "planned", "in_progress", "shipped"]).optional(),
          kind: z.enum(["bug", "feature", "suggestion"]).optional(),
          category: z.string().optional(),
          limit: z.number().optional(),
          beforeScore: z.number().optional(),
          beforeCreatedAt: z.number().optional(),
          beforeId: z.string().optional(),
        })
        .safeParse(args[0] ?? {});
      if (!parsed.success) {
        return {
          ok: false as const,
          errorMessage: "Arguments failed validation for portal:getBoard",
        };
      }
      const slug = parsed.data.slug.trim().toLowerCase();
      const target = boards.find((board) => board.slug === slug);
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      const viewerId = resolved && !resolved.user.suspended ? resolved.user.id : null;
      const isManager =
        resolved !== null &&
        (isUserOwner(resolved.user) ||
          (target !== undefined && maintainerBoardIdsFor(resolved.user).includes(target.id)));
      if (!target || (!isManager && (!target.published || target.archived))) {
        return { ok: true as const, value: null };
      }
      const sort: FeedbackSort = parsed.data.sort ?? "recent";
      const limit = parsed.data.limit ?? COMMUNITY_QUERY_LIMITS.defaultBoardItemsLimit;
      const beforeScore = parsed.data.beforeScore;
      const beforeCreatedAt = parsed.data.beforeCreatedAt;
      const beforeId = parsed.data.beforeId;
      const rawSearch = parsed.data.q?.trim() ?? "";
      const searchQuery = parsed.data.q !== undefined ? normalizeSearchQuery(parsed.data.q) : "";
      const queryTokens = tokenizeSearchText(searchQuery);
      const categoryKey = parsed.data.category?.trim().toLowerCase() ?? "";
      const rankScore = (item: FeedbackItem) =>
        sort === "top" ? item.netScore : sort === "trending" ? item.trendingScore : 0;
      const matched = items
        .filter((item) => {
          if (item.projectSlug !== target.slug) return false;
          if (item.visibility === "removed") return false;
          if (item.mergedIntoFeedbackItemId !== undefined) return false;
          if (rawSearch.length > 0) {
            if (!target.published || target.archived || item.visibility !== "public") return false;
            if (queryTokens.length === 0 || !matchesSearchTokens(item, queryTokens)) return false;
          } else if (!isManager && item.visibility !== "public") {
            return false;
          }
          if (parsed.data.status && item.status !== parsed.data.status) return false;
          if (parsed.data.kind && item.kind !== parsed.data.kind) return false;
          if (categoryKey && item.category.trim().toLowerCase() !== categoryKey) return false;
          return true;
        })
        .map((item) => projectItemForViewer(item, target, viewerId))
        .toSorted((a, b) => {
          if (sort !== "recent") {
            const diff = rankScore(b) - rankScore(a);
            if (diff !== 0) return diff;
          }
          if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
          if (a.id === b.id) return 0;
          return a.id > b.id ? -1 : 1;
        })
        .filter((item) => {
          if (sort === "recent") {
            if (beforeCreatedAt === undefined) return true;
            if (item.createdAt < beforeCreatedAt) return true;
            if (item.createdAt > beforeCreatedAt) return false;
            return beforeId !== undefined && item.id < beforeId;
          }
          if (beforeScore === undefined) return true;
          const score = rankScore(item);
          if (score < beforeScore) return true;
          if (score > beforeScore) return false;
          if (beforeCreatedAt === undefined) return false;
          if (item.createdAt < beforeCreatedAt) return true;
          if (item.createdAt > beforeCreatedAt) return false;
          return beforeId !== undefined && item.id < beforeId;
        });
      const page = matched.slice(0, limit);
      const hasMore = matched.length > limit;
      const last = page.at(-1);
      return {
        ok: true as const,
        value: {
          id: target.id,
          board: {
            slug: target.slug,
            name: target.name,
            summary: target.summary,
            ...(target.brandMarkUrl ? { brandMarkUrl: target.brandMarkUrl } : {}),
            ...(target.accentColor ? { accentColor: target.accentColor } : {}),
            ...(target.categories.length > 0 ? { categories: [...target.categories] } : {}),
            votingMode: target.votingMode,
          },
          published: target.published,
          archived: target.archived,
          submissionsEnabled: target.submissionsEnabled,
          discussionsEnabled: target.discussionsEnabled,
          votingEnabled: target.votingMode !== "disabled",
          votingMode: target.votingMode,
          version: target.version,
          items: page,
          hasMore,
          ...(hasMore && last
            ? {
                ...(sort !== "recent" ? { nextBeforeScore: rankScore(last) } : {}),
                nextBeforeCreatedAt: last.createdAt,
                nextBeforeId: last.id,
              }
            : {}),
        },
      };
    }

    if (udfPath === "portal:suggestSimilar") {
      const parsed = z
        .object({
          boardSlug: z.string(),
          query: z.string(),
          limit: z.number().optional(),
        })
        .safeParse(args[0] ?? {});
      if (!parsed.success) {
        return {
          ok: false as const,
          errorMessage: "Arguments failed validation for portal:suggestSimilar",
        };
      }
      const normalizedQuery = normalizeSearchQuery(parsed.data.query);
      const tokens = tokenizeSearchText(normalizedQuery).filter((token) => token.length >= 2);
      if (normalizedQuery.length < COMMUNITY_INPUT_LIMITS.feedbackTitleMin || tokens.length === 0) {
        return { ok: true as const, value: [] };
      }
      const slug = parsed.data.boardSlug.trim().toLowerCase();
      const target = boards.find((board) => board.slug === slug);
      if (!target || !target.published || target.archived) {
        return { ok: true as const, value: [] };
      }
      const limit = parsed.data.limit ?? COMMUNITY_QUERY_LIMITS.defaultSimilarLimit;
      const scored = items
        .filter(
          (item) =>
            item.projectSlug === target.slug &&
            item.visibility === "public" &&
            item.mergedIntoFeedbackItemId === undefined,
        )
        .map((item) => ({ item, score: scoreSimilarFeedback(item, tokens) }))
        .filter((entry) => entry.score > 0)
        .toSorted((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (b.item.createdAt !== a.item.createdAt) return b.item.createdAt - a.item.createdAt;
          return a.item.id > b.item.id ? -1 : a.item.id < b.item.id ? 1 : 0;
        })
        .slice(0, limit)
        .map(({ item }) => {
          const counts = computeEffectiveVoteCounts(item, target);
          return {
            id: item.id,
            projectSlug: item.projectSlug,
            slug: item.slug,
            title: item.title,
            kind: item.kind,
            status: item.status,
            category: item.category,
            votes: counts.netScore,
            affectedCount: counts.affectedCount,
            netScore: counts.netScore,
            trendingScore: counts.trendingScore,
            commentCount: item.commentCount,
            authorName: item.authorName,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          };
        });
      return { ok: true as const, value: scored };
    }

    if (udfPath === "portal:getItem") {
      const parsed = z
        .object({
          boardSlug: z.string(),
          itemSlug: z.string(),
        })
        .safeParse(args[0] ?? {});
      if (!parsed.success) {
        return {
          ok: false as const,
          errorMessage: "Arguments failed validation for portal:getItem",
        };
      }
      const boardSlug = parsed.data.boardSlug.trim().toLowerCase();
      const itemSlug = parsed.data.itemSlug.trim();
      const target = boards.find((board) => board.slug === boardSlug);
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      const isManager =
        resolved !== null &&
        (isUserOwner(resolved.user) ||
          (target !== undefined && maintainerBoardIdsFor(resolved.user).includes(target.id)));
      if (!target || (!isManager && (!target.published || target.archived))) {
        return { ok: true as const, value: null };
      }
      const canonicalLookup = resolveCanonicalFixtureItemBySlug(target.slug, itemSlug);
      const item = canonicalLookup?.canonical ?? null;
      if (!item || item.visibility === "removed" || (!isManager && item.visibility !== "public")) {
        return { ok: true as const, value: null };
      }
      const viewerId = resolved && !resolved.user.suspended ? resolved.user.id : null;
      return {
        ok: true as const,
        value: projectItemForViewer(
          item,
          target,
          viewerId,
          canonicalLookup?.redirected ? canonicalLookup.requested.slug : undefined,
        ),
      };
    }

    if (udfPath === "comments:list") {
      const parsed = z
        .object({
          boardSlug: z.string(),
          itemSlug: z.string(),
          limit: z.number().optional(),
          beforeCreatedAt: z.number().optional(),
          beforeId: z.string().optional(),
          afterCreatedAt: z.number().optional(),
          afterId: z.string().optional(),
          targetCommentId: z.string().optional(),
        })
        .safeParse(args[0] ?? {});
      if (!parsed.success) {
        return {
          ok: false as const,
          errorMessage: "Arguments failed validation for comments:list",
        };
      }
      const boardSlug = parsed.data.boardSlug.trim().toLowerCase();
      const itemSlug = parsed.data.itemSlug.trim();
      const target = boards.find((board) => board.slug === boardSlug);
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      const actor = actorForUser(resolved?.user ?? null);
      const isManager =
        actor.authenticated &&
        !actor.suspended &&
        (actor.isOwner || (target !== undefined && actor.maintainerBoardIds.has(target.id)));
      if (!target || (!isManager && (!target.published || target.archived))) {
        return { ok: true as const, value: null };
      }
      const canonicalLookup = resolveCanonicalFixtureItemBySlug(target.slug, itemSlug);
      const item = canonicalLookup?.canonical ?? null;
      if (!item || item.visibility === "removed" || (!isManager && item.visibility !== "public")) {
        return { ok: true as const, value: null };
      }
      const boardLike = { ...target, _id: target.id };
      const allVisible = fixtureComments
        .filter(
          (candidate) =>
            candidate.feedbackItemId === item.id &&
            canReadComment(actor, boardLike, item, candidate),
        )
        .toSorted(compareCommentsAsc);
      const limit = parsed.data.limit ?? COMMUNITY_QUERY_LIMITS.defaultCommentsLimit;
      const locked = isDiscussionLocked(item);
      const discussionsEnabled =
        target.published &&
        !target.archived &&
        target.discussionsEnabled &&
        item.visibility === "public" &&
        !locked;
      const canComment =
        actor.authenticated &&
        !actor.suspended &&
        !(resolved && isUserSuspendedOnBoard(resolved.user, target.id)) &&
        discussionsEnabled;

      let page: FixtureComment[] = [];
      let hasOlder = false;
      let hasNewer = false;
      let targetFound: boolean | undefined;

      if (parsed.data.afterCreatedAt !== undefined) {
        const afterTs = parsed.data.afterCreatedAt;
        const afterId = parsed.data.afterId;
        const filtered = allVisible.filter(
          (row) =>
            row.createdAt > afterTs ||
            (row.createdAt === afterTs && afterId !== undefined && row.id > afterId),
        );
        hasNewer = filtered.length > limit;
        page = filtered.slice(0, limit);
        hasOlder = true;
      } else if (parsed.data.beforeCreatedAt !== undefined) {
        const beforeTs = parsed.data.beforeCreatedAt;
        const beforeId = parsed.data.beforeId;
        const filtered = allVisible.filter(
          (row) =>
            row.createdAt < beforeTs ||
            (row.createdAt === beforeTs && beforeId !== undefined && row.id < beforeId),
        );
        hasOlder = filtered.length > limit;
        page = hasOlder ? filtered.slice(filtered.length - limit) : filtered;
        hasNewer = true;
      } else if (parsed.data.targetCommentId) {
        const targetIndex = allVisible.findIndex((row) => row.id === parsed.data.targetCommentId);
        const latestStart = Math.max(0, allVisible.length - limit);
        if (targetIndex === -1) {
          page = allVisible.slice(latestStart);
          hasOlder = latestStart > 0;
          hasNewer = false;
          targetFound = false;
        } else if (targetIndex >= latestStart) {
          page = allVisible.slice(latestStart);
          hasOlder = latestStart > 0;
          hasNewer = false;
          targetFound = true;
        } else {
          const beforeBudget = Math.floor((limit - 1) / 2);
          const start = Math.max(0, targetIndex - beforeBudget);
          const end = Math.min(allVisible.length, start + limit);
          page = allVisible.slice(start, end);
          hasOlder = start > 0;
          hasNewer = end < allVisible.length;
          targetFound = true;
        }
      } else {
        const start = Math.max(0, allVisible.length - limit);
        page = allVisible.slice(start);
        hasOlder = start > 0;
        hasNewer = false;
      }

      const first = page[0];
      const last = page[page.length - 1];
      return {
        ok: true as const,
        value: {
          boardId: target.id,
          feedbackItemId: item.id,
          discussionsEnabled,
          discussionLocked: locked,
          canComment,
          commentCount: item.commentCount,
          comments: page.map((comment) =>
            projectFixtureComment(comment, target, resolved?.user ?? null, canComment),
          ),
          hasOlder,
          ...(hasOlder && first
            ? { olderBeforeCreatedAt: first.createdAt, olderBeforeId: first.id }
            : {}),
          hasNewer,
          ...(hasNewer && last
            ? { newerAfterCreatedAt: last.createdAt, newerAfterId: last.id }
            : {}),
          ...(targetFound !== undefined ? { targetFound } : {}),
        },
      };
    }

    if (udfPath === "comments:get") {
      const parsed = z.object({ commentId: z.string() }).safeParse(args[0] ?? {});
      if (!parsed.success) {
        return { ok: false as const, errorMessage: "Invalid commentId" };
      }
      const comment = fixtureComments.find((c) => c.id === parsed.data.commentId);
      if (!comment) return { ok: true as const, value: null };
      const target = boards.find((b) => b.id === comment.boardId);
      const item = items.find((i) => i.id === comment.feedbackItemId);
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      const actor = actorForUser(resolved?.user ?? null);
      if (
        !target ||
        !item ||
        !canReadComment(actor, { ...target, _id: target.id }, item, comment)
      ) {
        return { ok: true as const, value: null };
      }
      const canComment =
        actor.authenticated &&
        !actor.suspended &&
        !(resolved && isUserSuspendedOnBoard(resolved.user, target.id)) &&
        target.published &&
        !target.archived &&
        target.discussionsEnabled &&
        item.visibility === "public" &&
        !isDiscussionLocked(item);
      return {
        ok: true as const,
        value: projectFixtureComment(comment, target, resolved?.user ?? null, canComment),
      };
    }

    if (udfPath === "auth:isAuthenticated") {
      return {
        ok: true as const,
        value: resolveSessionByToken(wsSession.sessionToken) !== null,
      };
    }

    if (udfPath === "auth:methods") {
      return {
        ok: true as const,
        value: {
          providers: authMethods.providers.map((id) => ({ id })),
          emailLink: authMethods.emailLink,
          passkey: authMethods.passkey,
        },
      };
    }

    if (udfPath === "auth:viewer") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: true as const,
          value: { authenticated: false, participant: null },
        };
      }
      const hasOwner = ownerIds.size > 0 || bootstrappedAt !== undefined;
      const viewerPasskeys = Array.from(passkeysById.values())
        .filter((entry) => entry.userId === resolved.user.id)
        .toSorted((a, b) => b.createdAt - a.createdAt)
        .map((entry) => ({
          id: entry.id,
          ...(entry.name ? { name: entry.name } : {}),
          createdAt: entry.createdAt,
        }));
      return {
        ok: true as const,
        value: {
          authenticated: true,
          participant: {
            handle: resolved.user.handle,
            displayName: resolved.user.displayName,
          },
          email: resolved.user.email,
          emailLinkEnabled: resolved.user.emailLinkEnabled,
          linkedProviders: resolved.user.linkedProviders.map(({ providerId, linkedAt }) => ({
            providerId,
            linkedAt,
          })),
          passkeys: viewerPasskeys,
          access: {
            suspended: resolved.user.suspended,
            isOwner: isUserOwner(resolved.user),
            maintainerBoardIds: maintainerBoardIdsFor(resolved.user),
            suspendedBoardIds: suspendedBoardIdsFor(resolved.user),
            hasOwner,
            canClaimBootstrap: !resolved.user.suspended && !hasOwner && bootstrapToken !== null,
          },
        },
      };
    }

    if (udfPath === "access:managementOverview") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Sign in to manage boards and access.",
          errorData: { code: "unauthenticated", message: "Sign in to manage boards and access." },
        };
      }
      if (resolved.user.suspended) {
        return {
          ok: false as const,
          errorMessage: "This account is suspended.",
          errorData: { code: "account_suspended", message: "This account is suspended." },
        };
      }
      const isOwner = isUserOwner(resolved.user);
      const maintainerIds = new Set(maintainerBoardIdsFor(resolved.user));
      if (!isOwner && maintainerIds.size === 0) {
        return {
          ok: false as const,
          errorMessage: "Management access is required.",
          errorData: { code: "forbidden", message: "Management access is required." },
        };
      }
      const arg = z
        .object({
          boardSlug: z.string().optional(),
          auditAction: z.string().optional(),
        })
        .safeParse(args[0] ?? {});
      const boardSlug = arg.success ? arg.data.boardSlug : undefined;
      const auditAction = arg.success ? arg.data.auditAction : undefined;
      if (boardSlug) {
        const target = boards.find((board) => board.slug === boardSlug);
        if (!target) {
          return {
            ok: false as const,
            errorMessage: "Board not found.",
            errorData: { code: "not_found", message: "Board not found." },
          };
        }
        if (!isOwner && !maintainerIds.has(target.id)) {
          return {
            ok: false as const,
            errorMessage: "Forbidden",
            errorData: { code: "forbidden", message: "Forbidden" },
          };
        }
      }
      const visibleBoards = boards
        .filter(
          (board) =>
            (isOwner || maintainerIds.has(board.id)) && (!boardSlug || board.slug === boardSlug),
        )
        .map((board) => {
          const grants = boardGrants.get(board.id) ?? new Map<string, number>();
          const maintainers = [...grants.entries()].map(([userId, grantedAt]) => {
            const member = usersById.get(userId);
            return {
              handle: member?.handle ?? "unknown",
              displayName: member?.displayName ?? "Community member",
              suspended: member?.suspended ?? false,
              grantedAt,
            };
          });
          return {
            id: board.id,
            slug: board.slug,
            name: board.name,
            summary: board.summary,
            ...(board.brandMarkUrl ? { brandMarkUrl: board.brandMarkUrl } : {}),
            ...(board.accentColor ? { accentColor: board.accentColor } : {}),
            categories: [...board.categories],
            published: board.published,
            archived: board.archived,
            submissionsEnabled: board.submissionsEnabled,
            discussionsEnabled: board.discussionsEnabled,
            votingEnabled: board.votingMode !== "disabled",
            votingMode: board.votingMode,
            version: board.version,
            maintainers,
          };
        });
      const owners = isOwner
        ? [...ownerIds].map((userId) => {
            const member = usersById.get(userId);
            return {
              handle: member?.handle ?? "unknown",
              displayName: member?.displayName ?? "Community member",
              suspended: member?.suspended ?? false,
              grantedAt: ownerGrantedAt.get(userId) ?? Date.now(),
            };
          })
        : [];
      const participants = isOwner
        ? [...usersById.values()].map((member) => ({
            handle: member.handle,
            displayName: member.displayName,
            suspended: member.suspended,
            ...(member.suspendedReason ? { suspendedReason: member.suspendedReason } : {}),
            isOwner: ownerIds.has(member.id),
            maintainerBoardIds: maintainerBoardIdsFor(member),
          }))
        : [];
      const filteredAudit = auditLogs.filter((entry) => {
        if (!isOwner && (!entry.boardId || !maintainerIds.has(entry.boardId))) return false;
        if (boardSlug && entry.boardSlug !== boardSlug) return false;
        if (auditAction && entry.action !== auditAction) return false;
        return true;
      });
      return {
        ok: true as const,
        value: {
          viewerRole: isOwner ? "owner" : "maintainer",
          boards: visibleBoards,
          owners,
          participants,
          hasMoreParticipants: false,
          installationSettings: isOwner
            ? {
                ...installationSettings,
                ...(bootstrappedAt !== undefined ? { bootstrappedAt } : {}),
              }
            : null,
          auditLogs: filteredAudit.slice(0, 50),
          hasMoreAuditLogs: filteredAudit.length > 50,
          ...(filteredAudit.length > 50 && filteredAudit[49]
            ? { nextAuditBeforeCreatedAt: filteredAudit[49].createdAt }
            : {}),
        },
      };
    }

    if (udfPath === "access:listParticipants") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Sign in to manage boards and access.",
          errorData: { code: "unauthenticated", message: "Sign in to manage boards and access." },
        };
      }
      if (resolved.user.suspended) {
        return {
          ok: false as const,
          errorMessage: "This account is suspended.",
          errorData: { code: "account_suspended", message: "This account is suspended." },
        };
      }
      if (!isUserOwner(resolved.user)) {
        return {
          ok: false as const,
          errorMessage: "Forbidden",
          errorData: { code: "forbidden", message: "Forbidden" },
        };
      }
      return {
        ok: true as const,
        value: {
          participants: [...usersById.values()].map((member) => ({
            handle: member.handle,
            displayName: member.displayName,
            suspended: member.suspended,
            ...(member.suspendedReason ? { suspendedReason: member.suspendedReason } : {}),
            isOwner: ownerIds.has(member.id),
            maintainerBoardIds: maintainerBoardIdsFor(member),
          })),
          hasMore: false,
        },
      };
    }

    if (udfPath === "access:listAuditLogs") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Sign in to manage boards and access.",
          errorData: { code: "unauthenticated", message: "Sign in to manage boards and access." },
        };
      }
      if (resolved.user.suspended) {
        return {
          ok: false as const,
          errorMessage: "This account is suspended.",
          errorData: { code: "account_suspended", message: "This account is suspended." },
        };
      }
      const isOwner = isUserOwner(resolved.user);
      const maintainerIds = new Set(maintainerBoardIdsFor(resolved.user));
      if (!isOwner && maintainerIds.size === 0) {
        return {
          ok: false as const,
          errorMessage: "Management access is required.",
          errorData: { code: "forbidden", message: "Management access is required." },
        };
      }
      const arg = z
        .object({
          boardId: z.string().optional(),
          action: z.string().optional(),
          limit: z.number().optional(),
          beforeCreatedAt: z.number().optional(),
          beforeId: z.string().optional(),
        })
        .safeParse(args[0] ?? {});
      const boardId = arg.success ? arg.data.boardId : undefined;
      const action = arg.success ? arg.data.action : undefined;
      const limit = arg.success && arg.data.limit ? arg.data.limit : 50;
      const beforeCreatedAt = arg.success ? arg.data.beforeCreatedAt : undefined;
      const beforeId = arg.success ? arg.data.beforeId : undefined;
      if (boardId && !isOwner && !maintainerIds.has(boardId)) {
        return {
          ok: false as const,
          errorMessage: "Forbidden",
          errorData: { code: "forbidden", message: "Forbidden" },
        };
      }
      const matched = auditLogs.filter((entry) => {
        if (!isOwner && (!entry.boardId || !maintainerIds.has(entry.boardId))) return false;
        if (boardId && entry.boardId !== boardId) return false;
        if (action && entry.action !== action) return false;
        if (beforeCreatedAt !== undefined) {
          if (entry.createdAt > beforeCreatedAt) return false;
          if (entry.createdAt === beforeCreatedAt && (!beforeId || entry.id >= beforeId)) {
            return false;
          }
        }
        return true;
      });
      const page = matched.slice(0, limit);
      const hasMore = matched.length > limit;
      const last = page.at(-1);
      return {
        ok: true as const,
        value: {
          entries: page,
          hasMore,
          ...(hasMore && last
            ? { nextBeforeCreatedAt: last.createdAt, nextBeforeId: last.id }
            : {}),
        },
      };
    }

    if (udfPath === "moderation:listQueue") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Sign in to manage boards and access.",
          errorData: { code: "unauthenticated", message: "Sign in to manage boards and access." },
        };
      }
      if (resolved.user.suspended) {
        return {
          ok: false as const,
          errorMessage: "This account is suspended.",
          errorData: { code: "account_suspended", message: "This account is suspended." },
        };
      }
      const isOwner = isUserOwner(resolved.user);
      const maintainerIds = new Set(maintainerBoardIdsFor(resolved.user));
      if (!isOwner && maintainerIds.size === 0) {
        return {
          ok: false as const,
          errorMessage: "Management access is required.",
          errorData: { code: "forbidden", message: "Management access is required." },
        };
      }
      const arg = z
        .object({
          boardId: z.string().optional(),
          boardSlug: z.string().optional(),
          type: z.enum(["submission", "comment", "report", "suspected_spam"]).optional(),
          disposition: z.enum(["open", "dismissed", "actioned"]).optional(),
          limit: z.number().optional(),
          beforeCreatedAt: z.number().optional(),
          beforeId: z.string().optional(),
        })
        .safeParse(args[0] ?? {});
      const boardId = arg.success ? arg.data.boardId : undefined;
      const boardSlug = arg.success ? arg.data.boardSlug?.trim().toLowerCase() : undefined;
      const typeFilter = arg.success ? arg.data.type : undefined;
      const dispositionFilter = arg.success ? arg.data.disposition : undefined;
      const limit =
        arg.success && arg.data.limit
          ? arg.data.limit
          : COMMUNITY_MODERATION_LIMITS.defaultQueueLimit;
      const beforeCreatedAt = arg.success ? arg.data.beforeCreatedAt : undefined;
      const beforeId = arg.success ? arg.data.beforeId : undefined;

      let targetBoardId = boardId;
      if (!targetBoardId && boardSlug) {
        const board = boards.find((b) => b.slug === boardSlug);
        if (!board) {
          return {
            ok: false as const,
            errorMessage: isOwner ? "Board not found." : "Forbidden",
            errorData: {
              code: isOwner ? "not_found" : "forbidden",
              message: isOwner ? "Board not found." : "Forbidden",
            },
          };
        }
        targetBoardId = board.id;
      }
      if (targetBoardId && !isOwner && !maintainerIds.has(targetBoardId)) {
        return {
          ok: false as const,
          errorMessage: "Forbidden",
          errorData: { code: "forbidden", message: "Forbidden" },
        };
      }

      const matched = moderationQueueItems
        .filter((entry) => {
          if (!isOwner && !maintainerIds.has(entry.boardId)) return false;
          if (targetBoardId && entry.boardId !== targetBoardId) return false;
          if (typeFilter === "suspected_spam" && entry.sourceKind !== "suspected_spam")
            return false;
          if (typeFilter === "report" && entry.sourceKind !== "report") return false;
          if (
            (typeFilter === "submission" || typeFilter === "comment") &&
            entry.targetKind !== typeFilter
          ) {
            return false;
          }
          if (dispositionFilter && entry.disposition !== dispositionFilter) return false;
          if (beforeCreatedAt !== undefined) {
            if (entry.createdAt > beforeCreatedAt) return false;
            if (entry.createdAt === beforeCreatedAt && (!beforeId || entry.id >= beforeId)) {
              return false;
            }
          }
          return true;
        })
        .toSorted((a, b) =>
          b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.id.localeCompare(a.id),
        );

      const page = matched.slice(0, limit);
      const hasMore = matched.length > limit;
      const last = page.at(-1);
      const entries = page.map((entry) => {
        const board = boards.find((b) => b.id === entry.boardId);
        const item = items.find((i) => i.id === entry.feedbackItemId);
        const comment = entry.commentId
          ? fixtureComments.find((c) => c.id === entry.commentId)
          : undefined;
        const targetAuthor = entry.targetAuthorUserId
          ? usersById.get(entry.targetAuthorUserId)
          : undefined;
        const reports = moderationReports
          .filter((r) => r.queueItemId === entry.id)
          .toSorted((a, b) => b.createdAt - a.createdAt)
          .slice(0, 10)
          .map((r) => ({
            id: r.id,
            reporterHandle: r.reporterHandle,
            reporterDisplayName: r.reporterDisplayName,
            reasonCategory: r.reasonCategory,
            reason: r.reason,
            createdAt: r.createdAt,
          }));
        const parentVisibility: FeedbackVisibility = item?.visibility ?? "removed";
        const targetVisibility: FeedbackVisibility =
          entry.targetKind === "comment" ? (comment?.visibility ?? "removed") : parentVisibility;
        return {
          id: entry.id,
          boardId: entry.boardId,
          boardSlug: board?.slug ?? "",
          boardName: board?.name ?? "",
          boardArchived: board?.archived ?? false,
          targetKind: entry.targetKind,
          sourceKind: entry.sourceKind,
          disposition: entry.disposition,
          ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
          feedbackItemId: entry.feedbackItemId,
          ...(entry.commentId !== undefined ? { commentId: entry.commentId } : {}),
          targetSlug: entry.targetSlug,
          targetTitle: entry.targetTitle,
          targetExcerpt: entry.targetExcerpt,
          targetVisibility,
          targetWithdrawn:
            entry.targetKind === "comment" && comment ? isCommentWithdrawn(comment) : false,
          parentVisibility,
          discussionLocked: item ? isDiscussionLocked(item) : false,
          ...(entry.targetAuthorHandle !== undefined
            ? { targetAuthorHandle: entry.targetAuthorHandle }
            : {}),
          targetAuthorDisplayName: entry.targetAuthorDisplayName,
          authorSuspendedOnBoard: targetAuthor
            ? isUserSuspendedOnBoard(targetAuthor, entry.boardId)
            : false,
          authorSuspendedInstallation: targetAuthor?.suspended ?? false,
          authorIsOwner: targetAuthor ? ownerIds.has(targetAuthor.id) : false,
          reportCount: entry.reportCount,
          spamSignals: [...entry.spamSignals],
          ...(entry.latestReasonCategory !== undefined
            ? { latestReasonCategory: entry.latestReasonCategory }
            : {}),
          latestReason: entry.latestReason,
          reports,
          ...(entry.resolutionReason !== undefined
            ? { resolutionReason: entry.resolutionReason }
            : {}),
          ...(entry.resolvedByHandle !== undefined
            ? { resolvedByHandle: entry.resolvedByHandle }
            : {}),
          ...(entry.resolvedByDisplayName !== undefined
            ? { resolvedByDisplayName: entry.resolvedByDisplayName }
            : {}),
          ...(entry.resolvedAt !== undefined ? { resolvedAt: entry.resolvedAt } : {}),
          version: entry.version,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        };
      });
      return {
        ok: true as const,
        value: {
          entries,
          hasMore,
          ...(hasMore && last
            ? { nextBeforeCreatedAt: last.createdAt, nextBeforeId: last.id }
            : {}),
        },
      };
    }

    if (udfPath === "moderation:listBoardSuspensions") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Sign in to manage boards and access.",
          errorData: { code: "unauthenticated", message: "Sign in to manage boards and access." },
        };
      }
      if (resolved.user.suspended) {
        return {
          ok: false as const,
          errorMessage: "This account is suspended.",
          errorData: { code: "account_suspended", message: "This account is suspended." },
        };
      }
      const isOwner = isUserOwner(resolved.user);
      const maintainerIds = new Set(maintainerBoardIdsFor(resolved.user));
      if (!isOwner && maintainerIds.size === 0) {
        return {
          ok: false as const,
          errorMessage: "Management access is required.",
          errorData: { code: "forbidden", message: "Management access is required." },
        };
      }
      const arg = z
        .object({
          boardId: z.string().optional(),
          boardSlug: z.string().optional(),
          limit: z.number().optional(),
        })
        .safeParse(args[0] ?? {});
      const boardId = arg.success ? arg.data.boardId : undefined;
      const boardSlug = arg.success ? arg.data.boardSlug?.trim().toLowerCase() : undefined;
      const limit =
        arg.success && arg.data.limit
          ? arg.data.limit
          : COMMUNITY_MODERATION_LIMITS.maxBoardSuspensionsLimit;

      let targetBoardId = boardId;
      if (!targetBoardId && boardSlug) {
        const board = boards.find((b) => b.slug === boardSlug);
        if (!board) {
          return {
            ok: false as const,
            errorMessage: isOwner ? "Board not found." : "Forbidden",
            errorData: {
              code: isOwner ? "not_found" : "forbidden",
              message: isOwner ? "Board not found." : "Forbidden",
            },
          };
        }
        targetBoardId = board.id;
      }
      if (targetBoardId && !isOwner && !maintainerIds.has(targetBoardId)) {
        return {
          ok: false as const,
          errorMessage: "Forbidden",
          errorData: { code: "forbidden", message: "Forbidden" },
        };
      }

      const list: FixtureBoardSuspension[] = [];
      for (const [bId, map] of boardSuspensions.entries()) {
        if (!isOwner && !maintainerIds.has(bId)) continue;
        if (targetBoardId && bId !== targetBoardId) continue;
        for (const entry of map.values()) list.push(entry);
      }
      list.sort((a, b) => b.suspendedAt - a.suspendedAt);
      return {
        ok: true as const,
        value: list.slice(0, limit).map((entry) => {
          const board = boards.find((b) => b.id === entry.boardId);
          const targetUser = usersById.get(entry.userId);
          const moderator = usersById.get(entry.suspendedByUserId);
          return {
            id: entry.id,
            boardId: entry.boardId,
            boardSlug: board?.slug ?? "",
            boardName: board?.name ?? "",
            participantHandle: targetUser?.handle ?? "unknown",
            participantDisplayName: targetUser?.displayName ?? "Community member",
            reason: entry.reason,
            suspendedAt: entry.suspendedAt,
            ...(moderator?.displayName ? { suspendedByDisplayName: moderator.displayName } : {}),
          };
        }),
      };
    }

    if (udfPath === "notifications:getItemSubscription") {
      const arg = z
        .object({ boardSlug: z.string(), itemSlug: z.string() })
        .safeParse(args[0] ?? {});
      if (!arg.success) return { ok: true as const, value: { following: false, canFollow: false } };
      const board = boards.find((b) => b.slug === arg.data.boardSlug.trim().toLowerCase());
      const canonicalLookup = board
        ? resolveCanonicalFixtureItemBySlug(board.slug, arg.data.itemSlug.trim())
        : null;
      const item = canonicalLookup?.canonical;
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!board || !item || !resolved) {
        return { ok: true as const, value: { following: false, canFollow: false } };
      }
      const following =
        !fixtureSubscriptionOptOuts.has(`${item.id}:${resolved.user.id}`) &&
        fixtureSubscriptions.some(
          (s) => s.feedbackItemId === item.id && s.userId === resolved.user.id,
        );
      const canFollow =
        !resolved.user.suspended &&
        !isUserSuspendedOnBoard(resolved.user, board.id) &&
        isFeedbackItemPublished(board, item);
      return { ok: true as const, value: { following, canFollow } };
    }

    if (udfPath === "notifications:getPreferences") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Unauthenticated",
          errorData: { code: "unauthenticated", message: "Sign in to perform this action." },
        };
      }
      if (resolved.user.suspended) {
        return {
          ok: false as const,
          errorMessage: "Account suspended",
          errorData: { code: "account_suspended", message: "This account is suspended." },
        };
      }
      const prefs = getEffectiveFixturePrefs(resolved.user.id);
      return {
        ok: true as const,
        value: {
          ...prefs,
          mailConfigured: authMethods.emailLink,
        },
      };
    }

    if (udfPath === "notifications:listMySubscriptions") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Unauthenticated",
          errorData: { code: "unauthenticated", message: "Sign in to perform this action." },
        };
      }
      if (resolved.user.suspended) {
        return {
          ok: false as const,
          errorMessage: "Account suspended",
          errorData: { code: "account_suspended", message: "This account is suspended." },
        };
      }
      const arg = z
        .object({
          boardSlug: z.string().optional(),
          q: z.string().optional(),
          limit: z.number().optional(),
        })
        .safeParse(args[0] ?? {});
      const filterBoardSlug = arg.success ? arg.data.boardSlug?.trim().toLowerCase() : undefined;
      const needle = arg.success ? (arg.data.q?.trim().toLowerCase() ?? "") : "";
      const limit = arg.success ? (arg.data.limit ?? 25) : 25;

      const userSubs = fixtureSubscriptions
        .filter((s) => s.userId === resolved.user.id)
        .toSorted((a, b) => b.createdAt - a.createdAt);
      const boardMap = new Map<string, { id: string; slug: string; name: string }>();
      const matched: {
        id: string;
        boardId: string;
        boardSlug: string;
        boardName: string;
        boardBrandMarkUrl?: string;
        boardAccentColor?: string;
        feedbackItemId: string;
        itemSlug: string;
        itemTitle: string;
        itemKind: FeedbackKind;
        itemStatus: FeedbackStatus;
        itemCategory: string;
        commentCount: number;
        followedAt: number;
      }[] = [];

      const seenCanonicalSubItems = new Set<string>();
      for (const sub of userSubs) {
        const board = boards.find((b) => b.id === sub.boardId);
        const resolvedSubItem = resolveCanonicalFixtureItem(sub.feedbackItemId);
        const item = resolvedSubItem?.canonical;
        if (!board || !item || !isFeedbackItemPublished(board, item)) continue;
        if (seenCanonicalSubItems.has(item.id)) continue;
        if (fixtureSubscriptionOptOuts.has(`${item.id}:${resolved.user.id}`)) continue;
        seenCanonicalSubItems.add(item.id);
        if (!boardMap.has(board.id)) {
          boardMap.set(board.id, { id: board.id, slug: board.slug, name: board.name });
        }
        if (filterBoardSlug && board.slug !== filterBoardSlug) continue;
        if (
          needle &&
          !`${item.title} ${item.category} ${board.name} ${board.slug}`
            .toLowerCase()
            .includes(needle)
        ) {
          continue;
        }
        matched.push({
          id: sub.id,
          boardId: board.id,
          boardSlug: board.slug,
          boardName: board.name,
          ...(board.brandMarkUrl ? { boardBrandMarkUrl: board.brandMarkUrl } : {}),
          ...(board.accentColor ? { boardAccentColor: board.accentColor } : {}),
          feedbackItemId: item.id,
          itemSlug: item.slug,
          itemTitle: item.title,
          itemKind: item.kind,
          itemStatus: item.status,
          itemCategory: item.category,
          commentCount: item.commentCount,
          followedAt: sub.createdAt,
        });
      }

      return {
        ok: true as const,
        value: {
          subscriptions: matched.slice(0, limit),
          boards: [...boardMap.values()].toSorted((a, b) => a.name.localeCompare(b.name)),
          hasMore: matched.length > limit,
        },
      };
    }

    if (udfPath === "notifications:inspectUnsubscribeToken") {
      const arg = z.object({ token: z.string() }).safeParse(args[0] ?? {});
      const rawToken = arg.success ? arg.data.token.trim() : "";
      const record = fixtureUnsubscribeTokens.get(rawToken);
      if (!record) {
        return { ok: true as const, value: { status: "invalid" as const } };
      }
      if (record.expiresAt <= Date.now()) {
        return { ok: true as const, value: { status: "expired" as const } };
      }
      let boardSlug: string | undefined;
      let boardName: string | undefined;
      let itemSlug: string | undefined;
      let itemTitle: string | undefined;
      if (record.scope === "request" && record.boardId && record.feedbackItemId) {
        const board = boards.find((b) => b.id === record.boardId);
        const item = items.find((i) => i.id === record.feedbackItemId);
        if (board && item && isFeedbackItemPublished(board, item)) {
          boardSlug = board.slug;
          boardName = board.name;
          itemSlug = item.slug;
          itemTitle = item.title;
        }
      }
      let stillActiveConsent = false;
      if (record.scope === "request" && record.feedbackItemId) {
        stillActiveConsent = fixtureSubscriptions.some(
          (sub) => sub.feedbackItemId === record.feedbackItemId && sub.userId === record.authUserId,
        );
      } else if (record.scope === "all_activity") {
        stillActiveConsent = getEffectiveFixturePrefs(record.authUserId).emailEnabled;
      }
      return {
        ok: true as const,
        value: {
          status:
            record.redeemedAt !== undefined && !stillActiveConsent
              ? ("already_used" as const)
              : ("valid" as const),
          scope: record.scope,
          ...(boardSlug ? { boardSlug } : {}),
          ...(boardName ? { boardName } : {}),
          ...(itemSlug ? { itemSlug } : {}),
          ...(itemTitle ? { itemTitle } : {}),
        },
      };
    }

    if (udfPath === "notifications:listOperatorDeliveries") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Unauthenticated",
          errorData: { code: "unauthenticated", message: "Sign in to manage boards." },
        };
      }
      const isOwner = isUserOwner(resolved.user);
      const maintainerIds = new Set(maintainerBoardIdsFor(resolved.user));
      if (!isOwner && maintainerIds.size === 0) {
        return {
          ok: false as const,
          errorMessage: "Forbidden",
          errorData: { code: "forbidden", message: "Management access is required." },
        };
      }
      const arg = z
        .object({
          boardSlug: z.string().optional(),
          status: z.string().optional(),
          limit: z.number().optional(),
        })
        .safeParse(args[0] ?? {});
      const boardSlug = arg.success ? arg.data.boardSlug?.trim().toLowerCase() : undefined;
      const statusFilter = arg.success ? arg.data.status : undefined;
      const limit = arg.success ? (arg.data.limit ?? 25) : 25;

      const scoped = fixtureDeliveries.filter((entry) => {
        if (!isOwner && !maintainerIds.has(entry.boardId)) return false;
        if (boardSlug && entry.boardSlug !== boardSlug) return false;
        return true;
      });
      const counts: Record<NotificationDeliveryStatus, number> = {
        queued: 0,
        sending: 0,
        sent: 0,
        retry_scheduled: 0,
        failed: 0,
        suppressed: 0,
      };
      for (const entry of scoped) counts[entry.status] += 1;

      const filtered = scoped
        .filter((entry) => !statusFilter || entry.status === statusFilter)
        .toSorted((a, b) => b.createdAt - a.createdAt);

      return {
        ok: true as const,
        value: {
          mailConfigured: authMethods.emailLink,
          counts,
          entries: filtered.slice(0, limit).map((entry) => ({
            id: entry.id,
            eventKind: entry.eventKind,
            boardId: entry.boardId,
            boardSlug: entry.boardSlug,
            boardName: entry.boardName,
            feedbackItemId: entry.feedbackItemId,
            itemSlug: entry.itemSlug,
            itemTitle: entry.itemTitle,
            ...(entry.commentId ? { commentId: entry.commentId } : {}),
            status: entry.status,
            ...(entry.suppressionReason ? { suppressionReason: entry.suppressionReason } : {}),
            attemptCount: entry.attemptCount,
            maxAttempts: entry.maxAttempts,
            retryable: entry.retryable,
            ...(entry.lastAttemptAt !== undefined ? { lastAttemptAt: entry.lastAttemptAt } : {}),
            ...(entry.sentAt !== undefined ? { sentAt: entry.sentAt } : {}),
            ...(entry.lastError ? { lastError: entry.lastError } : {}),
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
          })),
          hasMore: filtered.length > limit,
        },
      };
    }

    if (udfPath === "merges:searchDestinations") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      const arg = z
        .object({
          boardId: z.string(),
          sourceItemId: z.string(),
          q: z.string().optional(),
          limit: z.number().optional(),
        })
        .safeParse(args[0] ?? {});
      if (!resolved || !arg.success) {
        return { ok: true as const, value: [] };
      }
      const board = boards.find((b) => b.id === arg.data.boardId);
      const isManager =
        board !== undefined &&
        !resolved.user.suspended &&
        (isUserOwner(resolved.user) || maintainerBoardIdsFor(resolved.user).includes(board.id));
      if (!board || !isManager || board.archived) {
        return { ok: true as const, value: [] };
      }
      const source = items.find((i) => i.id === arg.data.sourceItemId);
      if (!source || source.projectSlug !== board.slug) return { ok: true as const, value: [] };
      const queryTokens = arg.data.q ? tokenizeSearchText(normalizeSearchQuery(arg.data.q)) : [];
      const limit = arg.data.limit ?? COMMUNITY_MERGE_LIMITS.defaultCandidatesLimit;
      const matched = items
        .filter((candidate) => {
          if (candidate.id === source.id) return false;
          if (candidate.projectSlug !== board.slug) return false;
          if (candidate.visibility !== "public") return false;
          if (candidate.mergedIntoFeedbackItemId !== undefined) return false;
          if (!areFeedbackKindsMergeCompatible(source.kind, candidate.kind)) return false;
          if (queryTokens.length > 0 && !matchesSearchTokens(candidate, queryTokens)) return false;
          return true;
        })
        .toSorted((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
        .map((candidate) => {
          const counts = computeEffectiveVoteCounts(candidate, board);
          return {
            id: candidate.id,
            slug: candidate.slug,
            title: candidate.title,
            kind: candidate.kind,
            status: candidate.status,
            category: candidate.category,
            netScore: counts.netScore,
            affectedCount: counts.affectedCount,
            commentCount: candidate.commentCount,
            version: candidate.version,
            authorName: candidate.authorName,
            createdAt: candidate.createdAt,
          };
        });
      return { ok: true as const, value: matched };
    }

    if (udfPath === "merges:preview") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      const arg = z
        .object({
          boardId: z.string(),
          sourceItemId: z.string(),
          destinationItemId: z.string(),
        })
        .safeParse(args[0] ?? {});
      if (!resolved) {
        return {
          ok: false as const,
          errorMessage: "Unauthenticated",
          errorData: { code: "unauthenticated", message: "Sign in to perform this action." },
        };
      }
      if (!arg.success) {
        return {
          ok: true as const,
          value: { eligible: false, code: "invalid_input", message: "Invalid merge preview." },
        };
      }
      const board = boards.find((b) => b.id === arg.data.boardId);
      const isManager =
        board !== undefined &&
        !resolved.user.suspended &&
        (isUserOwner(resolved.user) || maintainerBoardIdsFor(resolved.user).includes(board.id));
      if (!board || !isManager) {
        return {
          ok: false as const,
          errorMessage: "Forbidden",
          errorData: { code: "forbidden", message: "Board manager access required." },
        };
      }
      if (board.archived) {
        return {
          ok: true as const,
          value: {
            eligible: false,
            code: "participation_disabled",
            message: "Archived boards cannot merge duplicates.",
          },
        };
      }
      if (arg.data.sourceItemId === arg.data.destinationItemId) {
        return {
          ok: true as const,
          value: {
            eligible: false,
            code: "merge_self",
            message: "A request cannot be merged into itself.",
          },
        };
      }
      const source = items.find((i) => i.id === arg.data.sourceItemId);
      const destination = items.find((i) => i.id === arg.data.destinationItemId);
      if (!source || !destination) {
        return {
          ok: true as const,
          value: { eligible: false, code: "not_found", message: "Request not found." },
        };
      }
      if (source.projectSlug !== board.slug || destination.projectSlug !== board.slug) {
        return {
          ok: true as const,
          value: {
            eligible: false,
            code: "merge_cross_board",
            message: "Requests can only be merged within the same board.",
          },
        };
      }
      if (source.visibility !== "public" || destination.visibility !== "public") {
        return {
          ok: true as const,
          value: {
            eligible: false,
            code: "merge_hidden",
            message: "Hidden or removed requests cannot be merged.",
          },
        };
      }
      if (
        source.mergedIntoFeedbackItemId !== undefined ||
        destination.mergedIntoFeedbackItemId !== undefined
      ) {
        return {
          ok: true as const,
          value: {
            eligible: false,
            code: "merge_already_merged",
            message: "One of these requests has already been merged.",
          },
        };
      }
      if (!areFeedbackKindsMergeCompatible(source.kind, destination.kind)) {
        return {
          ok: true as const,
          value: {
            eligible: false,
            code: "merge_incompatible",
            message: "Bug reports can only be merged with other bug reports.",
          },
        };
      }

      const srcComments = fixtureComments.filter((c) => c.feedbackItemId === source.id);
      const sourceComments = srcComments.filter(
        (c) => getCommentVisibility(c) === "public" && !isCommentWithdrawn(c),
      ).length;
      const sourceHiddenComments = srcComments.filter(
        (c) => getCommentVisibility(c) === "hidden",
      ).length;
      const sourceAttachments = [...fixtureAttachments.values()].filter(
        (a) => a.feedbackItemId === source.id,
      ).length;

      const destVoteCounts = computeEffectiveVoteCounts(destination, board);
      let resultingUpvotes = destVoteCounts.upvotes;
      let resultingDownvotes = destVoteCounts.downvotes;
      let sourceVotes = 0;
      let overlappingVotes = 0;
      let conflictingVotes = 0;

      for (const [key, vote] of votesByKey.entries()) {
        if (!key.startsWith(`${source.id}:`)) continue;
        const userId = key.slice(source.id.length + 1);
        const srcEff = getEffectiveVoteDirection(vote, board, destination.kind);
        if (srcEff === null) continue;
        sourceVotes += 1;
        const destVote = votesByKey.get(`${destination.id}:${userId}`);
        const destEff = getEffectiveVoteDirection(destVote, board, destination.kind);
        if (destEff !== null) {
          overlappingVotes += 1;
          if (destEff !== srcEff) conflictingVotes += 1;
        } else if (srcEff === "up") {
          resultingUpvotes += 1;
        } else {
          resultingDownvotes += 1;
        }
      }

      const resultingNetScore = computeNetScoreForPolicy(
        resultingUpvotes,
        resultingDownvotes,
        board.votingMode,
        destination.kind,
      );
      const destFollowers = new Set(
        fixtureSubscriptions
          .filter((s) => s.feedbackItemId === destination.id)
          .map((s) => s.userId),
      );
      const srcFollowers = fixtureSubscriptions.filter((s) => s.feedbackItemId === source.id);
      let sharedFollowers = 0;
      let optedOutFollowers = 0;
      let newFollowers = 0;
      for (const sub of srcFollowers) {
        if (fixtureSubscriptionOptOuts.has(`${destination.id}:${sub.userId}`)) {
          optedOutFollowers += 1;
        } else if (destFollowers.has(sub.userId)) {
          sharedFollowers += 1;
        } else {
          newFollowers += 1;
        }
      }
      const chainedDuplicates = items.filter(
        (candidate) => candidate.mergedIntoFeedbackItemId === source.id,
      ).length;

      return {
        ok: true as const,
        value: {
          eligible: true,
          boardId: board.id,
          boardSlug: board.slug,
          boardVersion: board.version,
          source: {
            id: source.id,
            slug: source.slug,
            title: source.title,
            kind: source.kind,
            status: source.status,
            category: source.category,
            version: source.version,
            authorName: source.authorName,
            createdAt: source.createdAt,
          },
          destination: {
            id: destination.id,
            slug: destination.slug,
            title: destination.title,
            kind: destination.kind,
            status: destination.status,
            category: destination.category,
            version: destination.version,
            authorName: destination.authorName,
            createdAt: destination.createdAt,
          },
          counts: {
            sourceComments,
            sourceHiddenComments,
            sourceAttachments,
            sourceVotes,
            overlappingVotes,
            conflictingVotes,
            resultingUpvotes,
            resultingDownvotes,
            resultingNetScore,
            resultingAffectedCount: destination.kind === "bug" ? resultingUpvotes : 0,
            sourceFollowers: srcFollowers.length,
            sharedFollowers,
            optedOutFollowers,
            resultingFollowers: destFollowers.size + newFollowers,
            chainedDuplicates,
            resultingComments: destination.commentCount + sourceComments + 1,
          },
        },
      };
    }

    return { ok: false as const, errorMessage: `Unknown query ${udfPath}` };
  }

  function pushSession(session: SessionState, startIdentity = session.identity) {
    if (session.queries.size === 0 && startIdentity === session.identity) return;
    const startTs = session.ts;
    session.ts += 1;
    const modifications = [...session.queries.entries()].map(([queryId, query]) => {
      const result = evaluateQuery(query.udfPath, query.args, session);
      return result.ok
        ? { type: "QueryUpdated", queryId, value: result.value, logLines: [] }
        : {
            type: "QueryFailed",
            queryId,
            errorMessage: result.errorMessage,
            ...("errorData" in result && result.errorData ? { errorData: result.errorData } : {}),
            logLines: [],
          };
    });
    sendWsText(session.socket, {
      type: "Transition",
      startVersion: {
        querySet: session.querySetVersion,
        ts: u64Base64(startTs),
        identity: startIdentity,
      },
      endVersion: {
        querySet: session.querySetVersion,
        ts: u64Base64(session.ts),
        identity: session.identity,
      },
      modifications,
    });
  }

  function pushAllSessions() {
    for (const session of sessions) {
      pushSession(session);
    }
  }

  let staticOrigin = "";

  function corsHeaders(req: IncomingMessage, includeMethods = false): Record<string, string> {
    if (!staticOrigin) return {};
    const requestOrigin = req.headers.origin;
    if (requestOrigin && requestOrigin !== staticOrigin) return {};
    return {
      "Access-Control-Allow-Origin": staticOrigin,
      "Access-Control-Allow-Credentials": "true",
      ...(includeMethods ? { "Access-Control-Allow-Methods": "GET, POST, OPTIONS" } : {}),
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };
  }

  function sendJson(
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      ...corsHeaders(req),
      ...extraHeaders,
    });
    res.end(JSON.stringify(body));
  }

  const convexServer = createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req, true));
      res.end();
      return;
    }

    if (outage) {
      sendJson(req, res, 503, { status: "unavailable" });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/api/community-storage/upload" && req.method === "POST") {
      const token = url.searchParams.get("token") ?? "";
      if (!token || !uploadTokens.has(token)) {
        sendJson(req, res, 404, { error: "Unknown upload URL" });
        return;
      }
      if (failNextUpload) {
        failNextUpload = false;
        sendJson(req, res, 503, { error: "Transient storage upload failure" });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBytes = new Uint8Array(Buffer.concat(chunks));
      storageSeq += 1;
      const storageId = `storage_${storageSeq}`;
      const contentType =
        typeof req.headers["content-type"] === "string"
          ? req.headers["content-type"]
          : "application/octet-stream";
      storageBlobs.set(storageId, { bytes: rawBytes, contentType });
      sendJson(req, res, 200, { storageId });
      return;
    }

    if (pathname.startsWith(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/`) && req.method === "GET") {
      const securityHeaders: Record<string, string> = {
        ...corsHeaders(req, true),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cross-Origin-Resource-Policy": "cross-origin",
      };
      const rest = pathname.slice(`${COMMUNITY_ATTACHMENTS_BASE_PATH}/`.length);
      const resolvedAuth = resolveSessionByToken(extractSessionTokenFromHeaders(req));
      if (rest.startsWith("staged/")) {
        const stagedId = decodeURIComponent(rest.slice("staged/".length));
        if (!resolvedAuth) {
          res.writeHead(401, securityHeaders);
          res.end("Unauthorized");
          return;
        }
        const staged = stagedUploads.get(stagedId);
        const blob =
          staged &&
          !resolvedAuth.user.suspended &&
          !isUserSuspendedOnBoard(resolvedAuth.user, staged.boardId) &&
          staged.ownerUserId === resolvedAuth.user.id &&
          staged.status === "ready" &&
          staged.expiresAt > fixtureNow() &&
          staged.sanitizedStorageId
            ? storageBlobs.get(staged.sanitizedStorageId)
            : undefined;
        if (!staged || !blob || !staged.contentType) {
          res.writeHead(404, securityHeaders);
          res.end("Not found");
          return;
        }
        res.writeHead(200, {
          ...securityHeaders,
          "Content-Type": staged.contentType,
          "Content-Length": String(blob.bytes.byteLength),
        });
        res.end(Buffer.from(blob.bytes));
        return;
      }

      const attachmentId = decodeURIComponent(rest);
      const att = fixtureAttachments.get(attachmentId);
      const board = att ? boards.find((b) => b.id === att.boardId) : undefined;
      const item = att ? items.find((i) => i.id === att.feedbackItemId) : undefined;
      const comment =
        att && att.parentKind === "comment"
          ? (fixtureComments.find((c) => c.id === att.commentId) ?? null)
          : undefined;
      const actor = actorForUser(resolvedAuth?.user ?? null);
      const blob =
        att &&
        board &&
        item &&
        isAttachmentParentReadable(actor, { ...board, _id: board.id }, item, comment)
          ? storageBlobs.get(att.storageId)
          : undefined;
      if (!att || !blob) {
        res.writeHead(404, securityHeaders);
        res.end("Not found");
        return;
      }
      res.writeHead(200, {
        ...securityHeaders,
        "Content-Type": att.contentType,
        "Content-Length": String(blob.bytes.byteLength),
      });
      res.end(Buffer.from(blob.bytes));
      return;
    }

    if (pathname.startsWith("/fake-oauth/")) {
      const state = url.searchParams.get("state") ?? "";
      const flow = pendingOAuth.get(state);
      pendingOAuth.delete(state);
      if (!flow) {
        res.writeHead(302, {
          Location: `${staticOrigin}/?${COMMUNITY_OAUTH_ERROR_PARAM}=state_mismatch`,
        });
        res.end();
        return;
      }
      const outcome = nextOAuthOutcome;
      if (outcome.error) {
        const errUrl = new URL(flow.redirectTo);
        errUrl.searchParams.set(COMMUNITY_OAUTH_ERROR_PARAM, outcome.error);
        res.writeHead(302, { Location: errUrl.toString() });
        res.end();
        return;
      }
      const ticketCode = `oauth_${randomBytes(16).toString("hex")}`;
      oauthTickets.set(ticketCode, {
        provider: flow.provider,
        state,
        accountId: outcome.accountId ?? `${flow.provider}-1`,
        email: (outcome.email ?? "member@example.test").trim().toLowerCase(),
        name: outcome.name ?? "Synthetic Member",
        ...(flow.linkUserId ? { linkUserId: flow.linkUserId } : {}),
      });
      const redirectUrl = new URL(flow.redirectTo);
      redirectUrl.searchParams.set(COMMUNITY_OAUTH_CODE_PARAM, ticketCode);
      res.writeHead(302, { Location: redirectUrl.toString() });
      res.end();
      return;
    }

    sendJson(req, res, 200, { status: "ok" });
  });

  convexServer.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    if (outage || !req.url?.includes("/sync")) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(key + wsGuid)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    const session: SessionState = {
      socket,
      querySetVersion: 0,
      ts: 0,
      identity: 0,
      sessionToken: null,
      queries: new Map(),
      pendingResponses: [],
    };
    sessions.add(session);

    attachWsDecoder(
      socket,
      (raw) => {
        if (outage) return;
        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          return;
        }
        const parsed = clientMessageSchema.safeParse(json);
        if (!parsed.success) return;
        const message = parsed.data;

        if (message.type === "Authenticate") {
          const startIdentity = session.identity;
          session.identity = (message.baseVersion ?? session.identity) + 1;
          session.sessionToken =
            message.tokenType === "User" ? parseFakeJwtSessionToken(message.value) : null;
          pushSession(session, startIdentity);
          return;
        }

        if (message.type === "Mutation" && message.requestId !== undefined) {
          if (message.udfPath === "participants:updateDisplayName") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z.object({ displayName: z.string() }).safeParse(message.args?.[0]);
            const trimmed = arg.success ? arg.data.displayName.trim().replace(/\s+/g, " ") : "";
            if (!resolved) {
              sendWsText(socket, {
                type: "MutationResponse",
                requestId: message.requestId,
                success: false,
                result: "unauthenticated",
                errorData: "unauthenticated",
                ts: null,
                logLines: [],
              });
              return;
            }
            if (!trimmed || trimmed.length > 60 || /\S+@\S+\.\S+/.test(trimmed)) {
              sendWsText(socket, {
                type: "MutationResponse",
                requestId: message.requestId,
                success: false,
                result: "invalid_display_name",
                errorData: "invalid_display_name",
                ts: null,
                logLines: [],
              });
              return;
            }
            resolved.user.displayName = trimmed;
            persistState();
            const mutationTs = session.ts + 1;
            sendWsText(socket, {
              type: "MutationResponse",
              requestId: message.requestId,
              success: true,
              result: { handle: resolved.user.handle, displayName: resolved.user.displayName },
              ts: u64Base64(mutationTs),
              logLines: [],
            });
            pushAllSessions();
            return;
          }

          const finishMutation = (result: unknown) => {
            persistState();
            const mutationTs = session.ts + 1;
            sendWsText(socket, {
              type: "MutationResponse",
              requestId: message.requestId,
              success: true,
              result,
              ts: u64Base64(mutationTs),
              logLines: [],
            });
            pushAllSessions();
          };

          const makeTokenBundle = (authSession: FixtureSession, user: FixtureUser) => ({
            accessToken: makeFakeJwt(user.id, authSession.id, authSession.token),
            refreshToken: authSession.token,
            refreshTokenExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
            userId: user.id,
          });

          if (message.udfPath === "auth:refreshSession") {
            const arg = z.object({ refreshToken: z.string() }).safeParse(message.args?.[0]);
            const resolved = arg.success ? resolveSessionByToken(arg.data.refreshToken) : null;
            if (!resolved) {
              finishMutation({ kind: "noSession" });
              return;
            }
            finishMutation({
              kind: "rotated",
              tokens: makeTokenBundle(resolved.session, resolved.user),
            });
            return;
          }

          if (message.udfPath === "auth:signOut") {
            const arg = z
              .object({ refreshToken: z.string().optional() })
              .safeParse(message.args?.[0]);
            const tokenToRevoke =
              (arg.success ? arg.data.refreshToken : undefined) ?? session.sessionToken;
            if (tokenToRevoke) {
              authSessionsByToken.delete(tokenToRevoke);
              for (const ws of sessions) {
                if (ws.sessionToken === tokenToRevoke) ws.sessionToken = null;
              }
            }
            finishMutation(null);
            return;
          }

          if (message.udfPath === "auth:ensureParticipant") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              finishMutation(null);
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            finishMutation({
              handle: resolved.user.handle,
              displayName: resolved.user.displayName,
            });
            return;
          }

          if (
            message.udfPath === "auth:startSignInWithGithub" ||
            message.udfPath === "auth:startSignInWithGoogle" ||
            message.udfPath === "auth:startLinkWithGithub" ||
            message.udfPath === "auth:startLinkWithGoogle"
          ) {
            const provider: "github" | "google" = message.udfPath.endsWith("Github")
              ? "github"
              : "google";
            const isLink = message.udfPath.includes("Link");
            if (!authMethods.providers.includes(provider)) {
              mutationFailure(
                socket,
                message.requestId,
                "provider_not_configured",
                "This sign-in method is not enabled.",
              );
              return;
            }
            let linkUserId: string | undefined;
            if (isLink) {
              const resolved = resolveSessionByToken(session.sessionToken);
              if (!resolved) {
                mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
                return;
              }
              if (resolved.user.suspended) {
                mutationFailure(
                  socket,
                  message.requestId,
                  "account_suspended",
                  "This account is suspended.",
                );
                return;
              }
              linkUserId = resolved.user.id;
            }
            const arg = z.object({ redirectTo: z.string() }).safeParse(message.args?.[0]);
            const redirectTo = arg.success ? arg.data.redirectTo : staticOrigin;
            const state = randomBytes(12).toString("hex");
            pendingOAuth.set(state, {
              provider,
              redirectTo: new URL(redirectTo, staticOrigin).toString(),
              ...(linkUserId ? { linkUserId } : {}),
            });
            finishMutation({
              redirect: `${convexUrl}/fake-oauth/${provider}?state=${state}`,
              state,
            });
            return;
          }

          if (
            message.udfPath === "auth:completeSignInWithGithub" ||
            message.udfPath === "auth:completeSignInWithGoogle"
          ) {
            const provider: "github" | "google" = message.udfPath.endsWith("Github")
              ? "github"
              : "google";
            const arg = z
              .object({ code: z.string(), state: z.string() })
              .safeParse(message.args?.[0]);
            const ticket = arg.success ? oauthTickets.get(arg.data.code) : undefined;
            if (
              !arg.success ||
              !ticket ||
              ticket.provider !== provider ||
              ticket.state !== arg.data.state
            ) {
              finishMutation({ status: "error", userError: { error: "INVALID_CODE" } });
              return;
            }
            oauthTickets.delete(arg.data.code);
            let user = findUserByProvider(provider, ticket.accountId);
            if (!user) {
              const existingByEmail = findUserByEmail(ticket.email);
              if (existingByEmail) {
                finishMutation({ status: "error", userError: { error: "ACCOUNT_NOT_LINKED" } });
                return;
              }
              userSeq += 1;
              user = {
                id: `user_${userSeq}`,
                handle: `p_${userSeq.toString(16).padStart(8, "0")}`,
                email: ticket.email,
                displayName: ticket.name,
                emailLinkEnabled: false,
                suspended: false,
                linkedProviders: [
                  { providerId: provider, accountId: ticket.accountId, linkedAt: Date.now() },
                ],
              };
              usersById.set(user.id, user);
            }
            const authSession = createSessionFor(user);
            finishMutation({
              status: "complete",
              tokens: makeTokenBundle(authSession, user),
            });
            return;
          }

          if (
            message.udfPath === "auth:completeLinkWithGithub" ||
            message.udfPath === "auth:completeLinkWithGoogle"
          ) {
            const provider: "github" | "google" = message.udfPath.endsWith("Github")
              ? "github"
              : "google";
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              finishMutation({ status: "error", userError: { error: "UNAUTHORIZED" } });
              return;
            }
            if (resolved.user.suspended) {
              finishMutation({ status: "error", userError: { error: "ACCOUNT_SUSPENDED" } });
              return;
            }
            const arg = z
              .object({ code: z.string(), state: z.string() })
              .safeParse(message.args?.[0]);
            const ticket = arg.success ? oauthTickets.get(arg.data.code) : undefined;
            if (
              !arg.success ||
              !ticket ||
              ticket.provider !== provider ||
              ticket.state !== arg.data.state ||
              !ticket.linkUserId
            ) {
              finishMutation({ status: "error", userError: { error: "INVALID_CODE" } });
              return;
            }
            if (ticket.linkUserId !== resolved.user.id) {
              finishMutation({ status: "error", userError: { error: "UNAUTHORIZED" } });
              return;
            }
            oauthTickets.delete(arg.data.code);
            const existingOwner = findUserByProvider(provider, ticket.accountId);
            if (existingOwner && existingOwner.id !== resolved.user.id) {
              finishMutation({
                status: "error",
                userError: { error: "ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER" },
              });
              return;
            }
            if (!resolved.user.linkedProviders.some((entry) => entry.providerId === provider)) {
              resolved.user.linkedProviders.push({
                providerId: provider,
                accountId: ticket.accountId,
                linkedAt: Date.now(),
              });
            }
            finishMutation({ status: "complete" });
            return;
          }

          if (message.udfPath === "auth:sendEmailMagicLink") {
            if (!authMethods.emailLink) {
              mutationFailure(
                socket,
                message.requestId,
                "email_links_unavailable",
                "Email sign-in links are not enabled.",
              );
              return;
            }
            const arg = z.object({ email: z.string() }).safeParse(message.args?.[0]);
            const normalized = arg.success ? arg.data.email.trim().toLowerCase() : "";
            if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
              finishMutation({ success: false, userError: { error: "INVALID_EMAIL" } });
              return;
            }
            const browserBinding = randomBytes(24).toString("base64url");
            const existing = findUserByEmail(normalized);
            if (existing && !existing.emailLinkEnabled) {
              finishMutation({ success: true, browserBinding });
              return;
            }
            const code = randomBytes(24).toString("base64url");
            pendingMagicLinks.set(browserBinding, {
              code,
              email: normalized,
              purpose: "sign-in",
            });
            emailLinks.push({
              email: normalized,
              purpose: "sign-in",
              code,
              url: `${staticOrigin}/sign-in-with-link?code=${encodeURIComponent(code)}`,
            });
            finishMutation({ success: true, browserBinding });
            return;
          }

          if (message.udfPath === "auth:signInWithEmailMagicLink") {
            const arg = z
              .object({ emailCode: z.string(), browserBinding: z.string() })
              .safeParse(message.args?.[0]);
            const pending = arg.success
              ? pendingMagicLinks.get(arg.data.browserBinding)
              : undefined;
            if (!arg.success || !pending || pending.purpose !== "sign-in") {
              finishMutation({ status: "error", userError: { error: "INVALID_CHALLENGE" } });
              return;
            }
            if (pending.code !== arg.data.emailCode) {
              finishMutation({ status: "error", userError: { error: "INCORRECT_CODE" } });
              return;
            }
            pendingMagicLinks.delete(arg.data.browserBinding);
            let user = findUserByEmail(pending.email);
            if (!user) {
              userSeq += 1;
              user = {
                id: `user_${userSeq}`,
                handle: `p_${userSeq.toString(16).padStart(8, "0")}`,
                email: pending.email,
                displayName: "Community member",
                emailLinkEnabled: true,
                suspended: false,
                linkedProviders: [],
              };
              usersById.set(user.id, user);
            } else if (!user.emailLinkEnabled) {
              finishMutation({ status: "error", userError: { error: "INVALID_CHALLENGE" } });
              return;
            }
            const authSession = createSessionFor(user);
            finishMutation({
              status: "complete",
              tokens: makeTokenBundle(authSession, user),
            });
            return;
          }

          if (message.udfPath === "auth:startLinkEmail") {
            if (!authMethods.emailLink) {
              mutationFailure(
                socket,
                message.requestId,
                "email_links_unavailable",
                "Email sign-in links are not enabled.",
              );
              return;
            }
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const browserBinding = randomBytes(24).toString("base64url");
            const code = randomBytes(24).toString("base64url");
            pendingMagicLinks.set(browserBinding, {
              code,
              email: resolved.user.email,
              purpose: "link",
              userId: resolved.user.id,
            });
            emailLinks.push({
              email: resolved.user.email,
              purpose: "link",
              code,
              url: `${staticOrigin}/sign-in-with-link?mode=link&code=${encodeURIComponent(code)}`,
            });
            finishMutation({ success: true, browserBinding });
            return;
          }

          if (message.udfPath === "auth:completeLinkEmail") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({ emailCode: z.string(), browserBinding: z.string() })
              .safeParse(message.args?.[0]);
            const pending = arg.success
              ? pendingMagicLinks.get(arg.data.browserBinding)
              : undefined;
            if (!arg.success || !pending || pending.purpose !== "link") {
              finishMutation({ status: "error", userError: { error: "INVALID_CHALLENGE" } });
              return;
            }
            if (pending.userId !== resolved.user.id) {
              finishMutation({ status: "error", userError: { error: "WRONG_USER" } });
              return;
            }
            if (pending.code !== arg.data.emailCode) {
              finishMutation({ status: "error", userError: { error: "INCORRECT_CODE" } });
              return;
            }
            pendingMagicLinks.delete(arg.data.browserBinding);
            resolved.user.emailLinkEnabled = true;
            finishMutation({ status: "complete" });
            return;
          }

          if (message.udfPath === "auth:startPasskeySignIn") {
            if (!authMethods.passkey) {
              mutationFailure(
                socket,
                message.requestId,
                "passkeys_unavailable",
                "Passkey sign-in is not enabled.",
              );
              return;
            }
            const rpId = new URL(staticOrigin).hostname;
            const challenge = randomBytes(32).toString("base64url");
            passkeyChallenges.set(challenge, { type: "authentication" });
            finishMutation({
              options: {
                challenge,
                timeout: 540_000,
                rpId,
                allowCredentials: [],
                userVerification: "required",
              },
            });
            return;
          }

          if (message.udfPath === "auth:finishPasskeySignIn") {
            if (!authMethods.passkey) {
              mutationFailure(
                socket,
                message.requestId,
                "passkeys_unavailable",
                "Passkey sign-in is not enabled.",
              );
              return;
            }
            const arg = z
              .object({
                response: z.object({
                  id: z.string().min(1),
                  response: z.object({ clientDataJSON: z.string().min(1) }),
                }),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              finishMutation({ status: "error", userError: { error: "PROTOCOL_ERROR" } });
              return;
            }
            let clientData: {
              type?: string | undefined;
              challenge?: string | undefined;
              origin?: string | undefined;
            };
            try {
              clientData = z
                .object({
                  type: z.string().optional(),
                  challenge: z.string().optional(),
                  origin: z.string().optional(),
                })
                .parse(
                  JSON.parse(
                    Buffer.from(arg.data.response.response.clientDataJSON, "base64url").toString(
                      "utf8",
                    ),
                  ),
                );
            } catch {
              finishMutation({ status: "error", userError: { error: "PROTOCOL_ERROR" } });
              return;
            }
            const pending = clientData.challenge
              ? passkeyChallenges.get(clientData.challenge)
              : undefined;
            if (clientData.challenge) passkeyChallenges.delete(clientData.challenge);
            if (!pending || pending.type !== "authentication") {
              finishMutation({ status: "error", userError: { error: "CHALLENGE_EXPIRED" } });
              return;
            }
            if (clientData.type !== "webauthn.get" || clientData.origin !== staticOrigin) {
              finishMutation({ status: "error", userError: { error: "PROTOCOL_ERROR" } });
              return;
            }
            const match = Array.from(passkeysById.values()).find(
              (entry) => entry.credentialID === arg.data.response.id,
            );
            const user = match ? usersById.get(match.userId) : undefined;
            if (!match || !user) {
              finishMutation({ status: "error", userError: { error: "UNKNOWN_CREDENTIAL" } });
              return;
            }
            const authSession = createSessionFor(user);
            finishMutation({
              status: "complete",
              tokens: makeTokenBundle(authSession, user),
            });
            return;
          }

          if (message.udfPath === "auth:startAddPasskey") {
            if (!authMethods.passkey) {
              mutationFailure(
                socket,
                message.requestId,
                "passkeys_unavailable",
                "Passkey sign-in is not enabled.",
              );
              return;
            }
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const rpId = new URL(staticOrigin).hostname;
            const challenge = randomBytes(32).toString("base64url");
            passkeyChallenges.set(challenge, {
              type: "registration",
              userId: resolved.user.id,
            });
            const excludeCredentials = Array.from(passkeysById.values())
              .filter((entry) => entry.userId === resolved.user.id)
              .map((entry) => ({
                id: entry.credentialID,
                type: "public-key" as const,
              }));
            finishMutation({
              options: {
                rp: { id: rpId, name: "Kanvil Community" },
                user: {
                  id: Buffer.from(resolved.user.id, "utf8").toString("base64url"),
                  name: resolved.user.email,
                  displayName: resolved.user.displayName,
                },
                challenge,
                pubKeyCredParams: [
                  { type: "public-key", alg: -7 },
                  { type: "public-key", alg: -257 },
                ],
                timeout: 540_000,
                excludeCredentials,
                authenticatorSelection: {
                  residentKey: "required",
                  requireResidentKey: true,
                  userVerification: "required",
                },
                attestation: "none",
                extensions: {},
              },
            });
            return;
          }

          if (message.udfPath === "auth:finishAddPasskey") {
            if (!authMethods.passkey) {
              mutationFailure(
                socket,
                message.requestId,
                "passkeys_unavailable",
                "Passkey sign-in is not enabled.",
              );
              return;
            }
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({
                name: z.string().optional(),
                response: z.object({
                  id: z.string().min(1),
                  response: z.object({ clientDataJSON: z.string().min(1) }),
                }),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              finishMutation({ success: false, userError: { error: "PROTOCOL_ERROR" } });
              return;
            }
            const trimmedName = arg.data.name?.trim();
            if (trimmedName !== undefined && trimmedName.length > 80) {
              finishMutation({ success: false, userError: { error: "INVALID_NAME" } });
              return;
            }
            let clientData: {
              type?: string | undefined;
              challenge?: string | undefined;
              origin?: string | undefined;
            };
            try {
              clientData = z
                .object({
                  type: z.string().optional(),
                  challenge: z.string().optional(),
                  origin: z.string().optional(),
                })
                .parse(
                  JSON.parse(
                    Buffer.from(arg.data.response.response.clientDataJSON, "base64url").toString(
                      "utf8",
                    ),
                  ),
                );
            } catch {
              finishMutation({ success: false, userError: { error: "PROTOCOL_ERROR" } });
              return;
            }
            const pending = clientData.challenge
              ? passkeyChallenges.get(clientData.challenge)
              : undefined;
            if (clientData.challenge) passkeyChallenges.delete(clientData.challenge);
            if (
              !pending ||
              pending.type !== "registration" ||
              pending.userId !== resolved.user.id
            ) {
              finishMutation({ success: false, userError: { error: "CHALLENGE_EXPIRED" } });
              return;
            }
            if (clientData.type !== "webauthn.create" || clientData.origin !== staticOrigin) {
              finishMutation({ success: false, userError: { error: "PROTOCOL_ERROR" } });
              return;
            }
            passkeySeq += 1;
            const created: FixturePasskey = {
              id: `pk_${passkeySeq}`,
              userId: resolved.user.id,
              credentialID: arg.data.response.id,
              ...(trimmedName ? { name: trimmedName } : {}),
              createdAt: fixtureNow(),
            };
            passkeysById.set(created.id, created);
            finishMutation({ success: true, passkeyId: created.id });
            return;
          }

          if (message.udfPath === "auth:renamePasskey") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({ passkeyId: z.string(), name: z.string() })
              .safeParse(message.args?.[0]);
            const trimmed = arg.success ? arg.data.name.trim() : "";
            if (!arg.success || !trimmed || trimmed.length > 80) {
              finishMutation({ success: false, userError: { error: "INVALID_NAME" } });
              return;
            }
            const existing = passkeysById.get(arg.data.passkeyId);
            if (!existing || existing.userId !== resolved.user.id) {
              finishMutation({ success: false, userError: { error: "PASSKEY_NOT_FOUND" } });
              return;
            }
            existing.name = trimmed;
            finishMutation({ success: true });
            return;
          }

          if (message.udfPath === "auth:deletePasskey") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z.object({ passkeyId: z.string() }).safeParse(message.args?.[0]);
            const existing = arg.success ? passkeysById.get(arg.data.passkeyId) : undefined;
            if (!arg.success || !existing || existing.userId !== resolved.user.id) {
              finishMutation({ success: false, userError: { error: "PASSKEY_NOT_FOUND" } });
              return;
            }
            passkeysById.delete(existing.id);
            finishMutation({ success: true });
            return;
          }

          if (message.udfPath === "portal:submitFeedback") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(
                socket,
                message.requestId,
                "unauthenticated",
                "Sign in to perform this action.",
              );
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                title: z.string(),
                summary: z.string(),
                kind: z.enum(["bug", "feature", "suggestion"]),
                category: z.string(),
                requestId: z.string().optional(),
                attachments: z
                  .array(
                    z.object({
                      stagedUploadId: z.string(),
                      altText: z.string().optional(),
                    }),
                  )
                  .optional(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid request input.");
              return;
            }
            const targetBoard = boards.find((candidate) => candidate.id === arg.data.boardId);
            const isManager =
              targetBoard !== undefined &&
              (isUserOwner(resolved.user) ||
                maintainerBoardIdsFor(resolved.user).includes(targetBoard.id));
            if (!targetBoard || !targetBoard.published || targetBoard.archived) {
              if (!targetBoard || !isManager) {
                mutationFailure(socket, message.requestId, "not_found", "Board not found.");
              } else {
                mutationFailure(
                  socket,
                  message.requestId,
                  "participation_disabled",
                  "Participation is closed on this board.",
                );
              }
              return;
            }
            if (!targetBoard.submissionsEnabled) {
              mutationFailure(
                socket,
                message.requestId,
                "participation_disabled",
                "Participation is disabled on this board.",
              );
              return;
            }
            if (isUserSuspendedOnBoard(resolved.user, targetBoard.id)) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended on this board.",
              );
              return;
            }
            try {
              const title = validateBoundedText(arg.data.title, {
                field: "title",
                min: COMMUNITY_INPUT_LIMITS.feedbackTitleMin,
                max: COMMUNITY_INPUT_LIMITS.feedbackTitleMax,
                collapseSpaces: true,
              });
              assertNoUnsupportedMarkup(title, "title");
              const summary = validateBoundedText(arg.data.summary, {
                field: "summary",
                min: COMMUNITY_INPUT_LIMITS.feedbackSummaryMin,
                max: COMMUNITY_INPUT_LIMITS.feedbackSummaryMax,
                allowNewlines: true,
              });
              assertNoUnsupportedMarkup(summary, "summary");
              const category = validateFeedbackCategoryForBoard(
                arg.data.category,
                targetBoard.categories,
              );
              const normalizedRequestId =
                arg.data.requestId !== undefined
                  ? validateRequestId(arg.data.requestId)
                  : undefined;
              const requestHash =
                normalizedRequestId !== undefined
                  ? createHash("sha256")
                      .update(
                        JSON.stringify({
                          boardId: targetBoard.id,
                          title,
                          summary,
                          kind: arg.data.kind,
                          category,
                        }),
                      )
                      .digest("hex")
                  : undefined;
              if (normalizedRequestId !== undefined && requestHash !== undefined) {
                const receiptKey = `${targetBoard.id}:${resolved.user.id}:${normalizedRequestId}`;
                const existingReceipt = submissionReceipts.get(receiptKey);
                if (existingReceipt) {
                  if (existingReceipt.requestHash !== requestHash) {
                    mutationFailure(
                      socket,
                      message.requestId,
                      "conflict",
                      "This request ID was already used for a different submission.",
                      { field: "requestId" },
                    );
                    return;
                  }
                  const existingItem = items.find((item) => item.id === existingReceipt.itemId);
                  if (existingItem) {
                    finishMutation(existingItem);
                    return;
                  }
                }
              }

              itemSeq += 1;
              const now = fixtureNow();
              const slug = slugifyFeedbackTitle(title, randomBytes(6).toString("hex"));
              const initialVote = targetBoard.votingMode !== "disabled";
              const created: FixtureItem = {
                id: `item_${itemSeq}`,
                boardId: targetBoard.id,
                projectSlug: targetBoard.slug,
                slug,
                title,
                summary,
                kind: arg.data.kind,
                status: "under_review",
                category,
                visibility: "public",
                version: 1,
                votes: initialVote ? 1 : 0,
                upvotes: initialVote ? 1 : 0,
                downvotes: 0,
                affectedCount: initialVote && arg.data.kind === "bug" ? 1 : 0,
                netScore: initialVote ? 1 : 0,
                trendingUpvotes: initialVote ? 1 : 0,
                trendingDownvotes: 0,
                trendingScore: initialVote ? 1 : 0,
                viewerVote: initialVote ? "up" : null,
                commentCount: 0,
                authorUserId: resolved.user.id,
                authorName: resolved.user.displayName,
                createdAt: now,
                updatedAt: now,
                comments: [],
              };
              items.unshift(created);
              bindFixtureAttachments({
                user: resolved.user,
                board: targetBoard,
                parentKind: "submission",
                feedbackItemId: created.id,
                rawAttachments: arg.data.attachments,
                now,
              });
              if (initialVote) {
                votesByKey.set(`${created.id}:${resolved.user.id}`, {
                  boardId: targetBoard.id,
                  feedbackItemId: created.id,
                  userId: resolved.user.id,
                  direction: "up",
                  policyEpoch: targetBoard.positivePolicyEpoch,
                  castAt: now,
                  trendingExpiresAt: now + COMMUNITY_VOTING_LIMITS.trendingWindowMs,
                });
              }
              if (normalizedRequestId !== undefined && requestHash !== undefined) {
                const receiptKey = `${targetBoard.id}:${resolved.user.id}:${normalizedRequestId}`;
                submissionReceipts.set(receiptKey, { requestHash, itemId: created.id });
              }
              finishMutation(projectItemForViewer(created, targetBoard, resolved.user.id));
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Invalid request input.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field !== undefined ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "portal:setVote") {
            const now = fixtureNow();
            expireFixtureTrendingVotes(now);
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(
                socket,
                message.requestId,
                "unauthenticated",
                "Sign in to perform this action.",
              );
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                itemId: z.string(),
                direction: z.union([z.literal("up"), z.literal("down"), z.null()]),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid vote input.");
              return;
            }
            const targetBoard = boards.find((candidate) => candidate.id === arg.data.boardId);
            const isManager =
              targetBoard !== undefined &&
              (isUserOwner(resolved.user) ||
                maintainerBoardIdsFor(resolved.user).includes(targetBoard.id));
            if (!targetBoard || !targetBoard.published || targetBoard.archived) {
              mutationFailure(
                socket,
                message.requestId,
                !targetBoard || !isManager ? "not_found" : "participation_disabled",
                !targetBoard || !isManager
                  ? "Board not found."
                  : "Participation is closed on this board.",
              );
              return;
            }
            if (targetBoard.votingMode === "disabled") {
              mutationFailure(
                socket,
                message.requestId,
                "participation_disabled",
                "Voting is disabled on this board.",
              );
              return;
            }
            if (isUserSuspendedOnBoard(resolved.user, targetBoard.id)) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended on this board.",
              );
              return;
            }
            const resolvedVoteTarget = resolveCanonicalFixtureItem(arg.data.itemId);
            const targetItem =
              resolvedVoteTarget &&
              resolvedVoteTarget.canonical.projectSlug === targetBoard.slug &&
              resolvedVoteTarget.canonical.visibility === "public"
                ? resolvedVoteTarget.canonical
                : undefined;
            if (!targetItem) {
              mutationFailure(
                socket,
                message.requestId,
                "not_found",
                "Feedback item not found on this board.",
              );
              return;
            }
            if (
              arg.data.direction === "down" &&
              (targetItem.kind === "bug" || targetBoard.votingMode !== "up_down")
            ) {
              mutationFailure(
                socket,
                message.requestId,
                "invalid_input",
                "Downvoting is not allowed here.",
                { field: "direction" },
              );
              return;
            }
            const voteKey = `${targetItem.id}:${resolved.user.id}`;
            const existingVote = votesByKey.get(voteKey);
            const prevDir: ViewerVote = getEffectiveVoteDirection(
              existingVote,
              targetBoard,
              targetItem.kind,
            );
            if (prevDir === arg.data.direction) {
              const counts = computeEffectiveVoteCounts(targetItem, targetBoard);
              finishMutation({
                boardId: targetBoard.id,
                itemId: targetItem.id,
                changed: false,
                viewerVote: prevDir,
                upvotes: counts.upvotes,
                downvotes: counts.downvotes,
                affectedCount: counts.affectedCount,
                netScore: counts.netScore,
                trendingScore: counts.trendingScore,
              });
              return;
            }
            const wasTrending = prevDir !== null && existingVote?.trendingExpiresAt !== undefined;
            if (prevDir === "up") {
              targetItem.upvotes = Math.max(0, targetItem.upvotes - 1);
              if (wasTrending) {
                targetItem.trendingUpvotes = Math.max(0, targetItem.trendingUpvotes - 1);
              }
            } else if (prevDir === "down") {
              targetItem.downvotes = Math.max(0, targetItem.downvotes - 1);
              if (wasTrending) {
                targetItem.trendingDownvotes = Math.max(0, targetItem.trendingDownvotes - 1);
              }
            }
            if (arg.data.direction !== null) {
              if (arg.data.direction === "up") {
                targetItem.upvotes += 1;
                targetItem.trendingUpvotes += 1;
              } else {
                targetItem.downvotes += 1;
                targetItem.trendingDownvotes += 1;
              }
              votesByKey.set(voteKey, {
                boardId: targetBoard.id,
                feedbackItemId: targetItem.id,
                userId: resolved.user.id,
                direction: arg.data.direction,
                policyEpoch:
                  arg.data.direction === "down"
                    ? targetBoard.downvotePolicyEpoch
                    : targetBoard.positivePolicyEpoch,
                castAt: now,
                trendingExpiresAt: now + COMMUNITY_VOTING_LIMITS.trendingWindowMs,
              });
            } else {
              votesByKey.delete(voteKey);
            }
            targetItem.netScore = computeNetScoreForPolicy(
              targetItem.upvotes,
              targetItem.downvotes,
              targetBoard.votingMode,
              targetItem.kind,
            );
            targetItem.votes = targetItem.netScore;
            targetItem.affectedCount = targetItem.kind === "bug" ? targetItem.upvotes : 0;
            targetItem.trendingScore = computeNetScoreForPolicy(
              targetItem.trendingUpvotes,
              targetItem.trendingDownvotes,
              targetBoard.votingMode,
              targetItem.kind,
            );
            finishMutation({
              boardId: targetBoard.id,
              itemId: targetItem.id,
              changed: true,
              viewerVote: arg.data.direction,
              upvotes: targetItem.upvotes,
              downvotes: targetItem.downvotes,
              affectedCount: targetItem.affectedCount,
              netScore: targetItem.netScore,
              trendingScore: targetItem.trendingScore,
            });
            return;
          }

          if (message.udfPath === "access:createBoard") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z
              .object({
                slug: z.string(),
                name: z.string(),
                summary: z.string(),
                brandMarkUrl: z.string().optional(),
                accentColor: z.string().optional(),
                categories: z.array(z.string()).optional(),
                published: z.boolean().optional(),
                submissionsEnabled: z.boolean().optional(),
                discussionsEnabled: z.boolean().optional(),
                votingEnabled: z.boolean().optional(),
                votingMode: z.enum(["up_down", "positive", "disabled"]).optional(),
              })
              .safeParse(message.args?.[0]);
            if (!resolved || !isUserOwner(resolved.user)) {
              mutationFailure(socket, message.requestId, "forbidden", "Owner access required.");
              return;
            }
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid board input.");
              return;
            }
            try {
              const slug = validateBoardSlug(arg.data.slug);
              const name = validateBoundedText(arg.data.name, {
                field: "name",
                min: COMMUNITY_INPUT_LIMITS.boardNameMin,
                max: COMMUNITY_INPUT_LIMITS.boardNameMax,
                collapseSpaces: true,
              });
              const summary = validateBoundedText(arg.data.summary, {
                field: "summary",
                min: COMMUNITY_INPUT_LIMITS.boardSummaryMin,
                max: COMMUNITY_INPUT_LIMITS.boardSummaryMax,
                collapseSpaces: true,
              });
              const brandMarkUrl =
                arg.data.brandMarkUrl && arg.data.brandMarkUrl.trim().length > 0
                  ? validateSafeBrandMarkUrl(arg.data.brandMarkUrl)
                  : undefined;
              const accentColor =
                arg.data.accentColor && arg.data.accentColor.trim().length > 0
                  ? validateBoardAccentColor(arg.data.accentColor)
                  : undefined;
              const categories =
                arg.data.categories !== undefined
                  ? validateBoardCategories(arg.data.categories)
                  : [];
              if (boards.some((candidate) => candidate.slug === slug)) {
                mutationFailure(socket, message.requestId, "conflict", "Board already exists.", {
                  field: "slug",
                });
                return;
              }
              const votingPolicy = resolveNextVotingPolicy(
                {},
                { votingMode: arg.data.votingMode, votingEnabled: arg.data.votingEnabled },
              );
              const created: FixtureBoard = {
                id: `board_${slug}`,
                slug,
                name,
                summary,
                ...(brandMarkUrl ? { brandMarkUrl } : {}),
                ...(accentColor ? { accentColor } : {}),
                categories,
                published: arg.data.published ?? true,
                archived: false,
                submissionsEnabled: arg.data.submissionsEnabled ?? true,
                discussionsEnabled: arg.data.discussionsEnabled ?? true,
                votingEnabled: votingPolicy.votingEnabled,
                votingMode: votingPolicy.votingMode,
                positivePolicyEpoch: 0,
                downvotePolicyEpoch: 0,
                version: 1,
              };
              boards = [...boards, created];
              recordAudit({
                action: "board.create",
                actorHandle: resolved.user.handle,
                actorDisplayName: resolved.user.displayName,
                boardId: created.id,
                boardSlug: created.slug,
                boardName: created.name,
                summary: `Created board ${created.name}`,
              });
              finishMutation({
                boardId: created.id,
                slug: created.slug,
                name: created.name,
                summary: created.summary,
                ...(created.brandMarkUrl ? { brandMarkUrl: created.brandMarkUrl } : {}),
                ...(created.accentColor ? { accentColor: created.accentColor } : {}),
                categories: created.categories,
                published: created.published,
                votingMode: created.votingMode,
                version: created.version,
              });
            } catch (error) {
              const failure = parseFixtureError(error, "Invalid board input.");
              mutationFailure(socket, message.requestId, failure.code, failure.message);
            }
            return;
          }

          if (message.udfPath === "access:claimOwnerBootstrap") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z.object({ token: z.string() }).safeParse(message.args?.[0]);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in first.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(socket, message.requestId, "account_suspended", "Suspended.");
              return;
            }
            if (ownerIds.size > 0 || bootstrappedAt !== undefined) {
              mutationFailure(socket, message.requestId, "bootstrap_already_completed", "Done.");
              return;
            }
            if (!bootstrapToken) {
              mutationFailure(socket, message.requestId, "bootstrap_not_configured", "Not armed.");
              return;
            }
            if (!arg.success || arg.data.token.trim() !== bootstrapToken) {
              mutationFailure(socket, message.requestId, "invalid_bootstrap_token", "Invalid.");
              return;
            }
            const now = Date.now();
            ownerIds.add(resolved.user.id);
            ownerGrantedAt.set(resolved.user.id, now);
            bootstrappedAt = now;
            bootstrapToken = null;
            recordAudit({
              action: "owner.bootstrap",
              actorHandle: resolved.user.handle,
              actorDisplayName: resolved.user.displayName,
              targetHandle: resolved.user.handle,
              targetDisplayName: resolved.user.displayName,
              summary: `Bootstrapped installation owner ${resolved.user.displayName}`,
            });
            finishMutation({ role: "owner", bootstrappedAt: now });
            return;
          }

          if (message.udfPath === "access:grantBoardMaintainer") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z
              .object({ boardId: z.string(), participantHandle: z.string() })
              .safeParse(message.args?.[0]);
            if (!resolved || !isUserOwner(resolved.user)) {
              mutationFailure(socket, message.requestId, "forbidden", "Owner access required.");
              return;
            }
            const board = arg.success ? boards.find((b) => b.id === arg.data.boardId) : undefined;
            const target = arg.success ? findUserByHandle(arg.data.participantHandle) : undefined;
            if (!board || !target) {
              mutationFailure(socket, message.requestId, "not_found", "Not found.");
              return;
            }
            const grants = boardGrants.get(board.id) ?? new Map<string, number>();
            const now = Date.now();
            grants.set(target.id, now);
            boardGrants.set(board.id, grants);
            recordAudit({
              action: "board_grant.grant",
              actorHandle: resolved.user.handle,
              actorDisplayName: resolved.user.displayName,
              targetHandle: target.handle,
              targetDisplayName: target.displayName,
              boardId: board.id,
              boardSlug: board.slug,
              boardName: board.name,
              summary: `Granted maintainer access on ${board.name} to ${target.displayName}`,
            });
            finishMutation({
              boardId: board.id,
              participantHandle: target.handle,
              role: "maintainer",
              grantedAt: now,
            });
            return;
          }

          if (message.udfPath === "access:revokeBoardMaintainer") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z
              .object({ boardId: z.string(), participantHandle: z.string() })
              .safeParse(message.args?.[0]);
            if (!resolved || !isUserOwner(resolved.user)) {
              mutationFailure(socket, message.requestId, "forbidden", "Owner access required.");
              return;
            }
            const board = arg.success ? boards.find((b) => b.id === arg.data.boardId) : undefined;
            const target = arg.success ? findUserByHandle(arg.data.participantHandle) : undefined;
            if (!board || !target) {
              mutationFailure(socket, message.requestId, "not_found", "Not found.");
              return;
            }
            boardGrants.get(board.id)?.delete(target.id);
            recordAudit({
              action: "board_grant.revoke",
              actorHandle: resolved.user.handle,
              actorDisplayName: resolved.user.displayName,
              targetHandle: target.handle,
              targetDisplayName: target.displayName,
              boardId: board.id,
              boardSlug: board.slug,
              boardName: board.name,
              summary: `Revoked maintainer access on ${board.name} from ${target.displayName}`,
            });
            finishMutation({ boardId: board.id, participantHandle: target.handle, revoked: true });
            return;
          }

          if (message.udfPath === "access:updateBoardPolicy") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z
              .object({
                boardId: z.string(),
                expectedVersion: z.number(),
                name: z.string().optional(),
                summary: z.string().optional(),
                brandMarkUrl: z.union([z.null(), z.string()]).optional(),
                accentColor: z.union([z.null(), z.string()]).optional(),
                categories: z.array(z.string()).optional(),
                published: z.boolean().optional(),
                archived: z.boolean().optional(),
                submissionsEnabled: z.boolean().optional(),
                discussionsEnabled: z.boolean().optional(),
                votingEnabled: z.boolean().optional(),
                votingMode: z.enum(["up_down", "positive", "disabled"]).optional(),
              })
              .safeParse(message.args?.[0]);
            if (!resolved || resolved.user.suspended) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid input.");
              return;
            }
            const board = boards.find((b) => b.id === arg.data.boardId);
            if (!board) {
              mutationFailure(socket, message.requestId, "not_found", "Not found.");
              return;
            }
            const canManage =
              isUserOwner(resolved.user) || maintainerBoardIdsFor(resolved.user).includes(board.id);
            if (!canManage || (arg.data.archived !== undefined && !isUserOwner(resolved.user))) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            try {
              const currentVersion = assertBoardVersion(board, arg.data.expectedVersion);
              const nextName =
                arg.data.name !== undefined
                  ? validateBoundedText(arg.data.name, {
                      field: "name",
                      min: COMMUNITY_INPUT_LIMITS.boardNameMin,
                      max: COMMUNITY_INPUT_LIMITS.boardNameMax,
                      collapseSpaces: true,
                    })
                  : board.name;
              const nextSummary =
                arg.data.summary !== undefined
                  ? validateBoundedText(arg.data.summary, {
                      field: "summary",
                      min: COMMUNITY_INPUT_LIMITS.boardSummaryMin,
                      max: COMMUNITY_INPUT_LIMITS.boardSummaryMax,
                      collapseSpaces: true,
                    })
                  : board.summary;
              let nextBrandMarkUrl = board.brandMarkUrl;
              if (arg.data.brandMarkUrl === null) {
                nextBrandMarkUrl = undefined;
              } else if (arg.data.brandMarkUrl !== undefined) {
                nextBrandMarkUrl =
                  arg.data.brandMarkUrl.trim().length > 0
                    ? validateSafeBrandMarkUrl(arg.data.brandMarkUrl)
                    : undefined;
              }
              let nextAccentColor = board.accentColor;
              if (arg.data.accentColor === null) {
                nextAccentColor = undefined;
              } else if (arg.data.accentColor !== undefined) {
                nextAccentColor =
                  arg.data.accentColor.trim().length > 0
                    ? validateBoardAccentColor(arg.data.accentColor)
                    : undefined;
              }
              const nextCategories =
                arg.data.categories !== undefined
                  ? validateBoardCategories(arg.data.categories)
                  : board.categories;

              board.name = nextName;
              board.summary = nextSummary;
              if (nextBrandMarkUrl !== undefined) board.brandMarkUrl = nextBrandMarkUrl;
              else delete board.brandMarkUrl;
              if (nextAccentColor !== undefined) board.accentColor = nextAccentColor;
              else delete board.accentColor;
              board.categories = nextCategories;
              if (arg.data.published !== undefined) board.published = arg.data.published;
              if (arg.data.archived !== undefined) board.archived = arg.data.archived;
              if (arg.data.submissionsEnabled !== undefined) {
                board.submissionsEnabled = arg.data.submissionsEnabled;
              }
              if (arg.data.discussionsEnabled !== undefined) {
                board.discussionsEnabled = arg.data.discussionsEnabled;
              }
              const prevVotingMode = getBoardVotingMode(board);
              const nextVotingPolicy = resolveNextVotingPolicy(board, {
                votingMode: arg.data.votingMode,
                votingEnabled: arg.data.votingEnabled,
              });
              board.votingMode = nextVotingPolicy.votingMode;
              board.votingEnabled = nextVotingPolicy.votingEnabled;
              applyBoardVotingPolicyTransition(board, prevVotingMode, nextVotingPolicy.votingMode);
              board.version = currentVersion + 1;
              recordAudit({
                action: "board.update_policy",
                actorHandle: resolved.user.handle,
                actorDisplayName: resolved.user.displayName,
                boardId: board.id,
                boardSlug: board.slug,
                boardName: board.name,
                summary: `Updated policy for board ${board.name}`,
              });
              finishMutation({
                boardId: board.id,
                slug: board.slug,
                name: board.name,
                summary: board.summary,
                ...(board.brandMarkUrl ? { brandMarkUrl: board.brandMarkUrl } : {}),
                ...(board.accentColor ? { accentColor: board.accentColor } : {}),
                categories: [...board.categories],
                published: board.published,
                archived: board.archived,
                submissionsEnabled: board.submissionsEnabled,
                discussionsEnabled: board.discussionsEnabled,
                votingEnabled: board.votingEnabled,
                votingMode: board.votingMode,
                version: board.version,
              });
            } catch (error) {
              const failure = parseFixtureError(error, "Invalid input.");
              mutationFailure(socket, message.requestId, failure.code, failure.message);
            }
            return;
          }

          if (message.udfPath === "access:revokeOwner") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z.object({ participantHandle: z.string() }).safeParse(message.args?.[0]);
            if (!resolved || !isUserOwner(resolved.user)) {
              mutationFailure(socket, message.requestId, "forbidden", "Owner access required.");
              return;
            }
            const target = arg.success ? findUserByHandle(arg.data.participantHandle) : undefined;
            if (!target || !ownerIds.has(target.id)) {
              mutationFailure(socket, message.requestId, "not_found", "Not found.");
              return;
            }
            const remainingActive = [...ownerIds].filter((id) => {
              if (id === target.id) return false;
              const u = usersById.get(id);
              return Boolean(u && !u.suspended);
            }).length;
            if (remainingActive < 1) {
              mutationFailure(
                socket,
                message.requestId,
                "last_owner_required",
                "At least one active owner must remain.",
              );
              return;
            }
            ownerIds.delete(target.id);
            recordAudit({
              action: "owner.revoke",
              actorHandle: resolved.user.handle,
              actorDisplayName: resolved.user.displayName,
              targetHandle: target.handle,
              targetDisplayName: target.displayName,
              summary: `Revoked installation owner role from ${target.displayName}`,
            });
            finishMutation({ participantHandle: target.handle, revoked: true });
            return;
          }

          if (message.udfPath === "access:updateInstallationSettings") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z
              .object({
                accountWriteLimitMax: z.number(),
                accountWriteLimitWindowMs: z.number(),
                boardWriteLimitMax: z.number(),
                boardWriteLimitWindowMs: z.number(),
              })
              .safeParse(message.args?.[0]);
            if (!resolved || !isUserOwner(resolved.user)) {
              mutationFailure(socket, message.requestId, "forbidden", "Owner access required.");
              return;
            }
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid settings.");
              return;
            }
            installationSettings = { ...arg.data };
            recordAudit({
              action: "settings.update",
              actorHandle: resolved.user.handle,
              actorDisplayName: resolved.user.displayName,
              summary: "Updated installation write rate limits",
            });
            finishMutation(installationSettings);
            return;
          }

          if (message.udfPath === "comments:create") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(
                socket,
                message.requestId,
                "unauthenticated",
                "Sign in to perform this action.",
              );
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            if (nextCommentError) {
              const scripted = nextCommentError;
              nextCommentError = null;
              mutationFailure(socket, message.requestId, scripted.code, scripted.message);
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                feedbackItemId: z.string(),
                body: z.string(),
                requestId: z.string().optional(),
                attachments: z
                  .array(
                    z.object({
                      stagedUploadId: z.string(),
                      altText: z.string().optional(),
                    }),
                  )
                  .optional(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid comment.");
              return;
            }
            const targetBoard = boards.find((b) => b.id === arg.data.boardId);
            const resolvedCommentTarget = resolveCanonicalFixtureItem(arg.data.feedbackItemId);
            const targetItem = resolvedCommentTarget?.canonical;
            if (
              !targetBoard ||
              !targetItem ||
              targetItem.projectSlug !== targetBoard.slug ||
              targetItem.visibility !== "public"
            ) {
              mutationFailure(socket, message.requestId, "not_found", "Request not found.");
              return;
            }
            if (!targetBoard.published || targetBoard.archived || !targetBoard.discussionsEnabled) {
              mutationFailure(
                socket,
                message.requestId,
                "participation_disabled",
                "Participation is disabled on this board.",
              );
              return;
            }
            if (isUserSuspendedOnBoard(resolved.user, targetBoard.id)) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended on this board.",
              );
              return;
            }
            if (isDiscussionLocked(targetItem)) {
              mutationFailure(
                socket,
                message.requestId,
                "discussion_locked",
                "This discussion is locked.",
              );
              return;
            }
            try {
              const body = validateBoundedText(arg.data.body, {
                field: "body",
                min: COMMUNITY_INPUT_LIMITS.commentBodyMin,
                max: COMMUNITY_INPUT_LIMITS.commentBodyMax,
                allowNewlines: true,
              });
              assertNoUnsupportedMarkup(body, "body");
              const normalizedReqId =
                arg.data.requestId !== undefined
                  ? validateRequestId(arg.data.requestId)
                  : undefined;
              const requestHash =
                normalizedReqId !== undefined
                  ? createHash("sha256")
                      .update(
                        JSON.stringify({
                          boardId: targetBoard.id,
                          feedbackItemId: targetItem.id,
                          body,
                        }),
                      )
                      .digest("hex")
                  : undefined;
              if (normalizedReqId !== undefined && requestHash !== undefined) {
                const commentReceiptKey = `${targetItem.id}:${resolved.user.id}:${normalizedReqId}`;
                const existingReceipt = commentReceipts.get(commentReceiptKey);
                if (existingReceipt) {
                  if (existingReceipt.requestHash !== requestHash) {
                    mutationFailure(
                      socket,
                      message.requestId,
                      "conflict",
                      "This request ID was already used for a different comment.",
                      { field: "requestId" },
                    );
                    return;
                  }
                  const existingComment = fixtureComments.find(
                    (c) => c.id === existingReceipt.commentId,
                  );
                  if (existingComment) {
                    const isTeam =
                      !resolved.user.suspended &&
                      (isUserOwner(resolved.user) ||
                        maintainerBoardIdsFor(resolved.user).includes(targetBoard.id));
                    finishMutation({
                      id: existingComment.id,
                      boardId: existingComment.boardId,
                      feedbackItemId: existingComment.feedbackItemId,
                      authorName: resolved.user.displayName,
                      ...(isTeam ? { authorRole: "team" as const } : {}),
                      body: existingComment.body,
                      visibility: existingComment.visibility,
                      withdrawn: false,
                      version: existingComment.version,
                      createdAt: existingComment.createdAt,
                      updatedAt: existingComment.updatedAt,
                      canEdit: true,
                      canWithdraw: true,
                    });
                    return;
                  }
                }
              }

              commentSeq += 1;
              const now = Date.now();
              const created: FixtureComment = {
                id: `cmt_${commentSeq}`,
                boardId: targetBoard.id,
                feedbackItemId: targetItem.id,
                authorUserId: resolved.user.id,
                authorName: resolved.user.displayName,
                body,
                visibility: "public",
                version: 1,
                createdAt: now,
                updatedAt: now,
              };
              fixtureComments.push(created);
              const boundCommentAttachments = bindFixtureAttachments({
                user: resolved.user,
                board: targetBoard,
                parentKind: "comment",
                feedbackItemId: targetItem.id,
                commentId: created.id,
                rawAttachments: arg.data.attachments,
                now,
              });
              targetItem.commentCount += 1;
              targetItem.updatedAt = now;
              dispatchFixtureReplyNotifications(
                targetBoard,
                targetItem,
                created,
                resolved.user,
                now,
              );
              if (normalizedReqId !== undefined && requestHash !== undefined) {
                commentReceipts.set(`${targetItem.id}:${resolved.user.id}:${normalizedReqId}`, {
                  requestHash,
                  commentId: created.id,
                });
              }
              const isTeam =
                !resolved.user.suspended &&
                (isUserOwner(resolved.user) ||
                  maintainerBoardIdsFor(resolved.user).includes(targetBoard.id));
              finishMutation({
                id: created.id,
                boardId: created.boardId,
                feedbackItemId: created.feedbackItemId,
                authorName: resolved.user.displayName,
                ...(isTeam ? { authorRole: "team" as const } : {}),
                body: created.body,
                visibility: "public",
                withdrawn: false,
                version: 1,
                createdAt: now,
                updatedAt: now,
                ...(boundCommentAttachments.length > 0
                  ? { attachments: boundCommentAttachments }
                  : {}),
                canEdit: true,
                canWithdraw: true,
              });
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Invalid comment.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "comments:edit") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({
                commentId: z.string(),
                body: z.string(),
                expectedVersion: z.number(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid comment edit.");
              return;
            }
            const target = fixtureComments.find((c) => c.id === arg.data.commentId);
            const board = target ? boards.find((b) => b.id === target.boardId) : undefined;
            const item = target ? items.find((i) => i.id === target.feedbackItemId) : undefined;
            if (!target || !board || !item || item.visibility !== "public") {
              mutationFailure(socket, message.requestId, "not_found", "Comment not found.");
              return;
            }
            if (!board.published || board.archived || !board.discussionsEnabled) {
              mutationFailure(
                socket,
                message.requestId,
                "participation_disabled",
                "Discussions are disabled.",
              );
              return;
            }
            if (isUserSuspendedOnBoard(resolved.user, board.id)) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended on this board.",
              );
              return;
            }
            if (isDiscussionLocked(item)) {
              mutationFailure(
                socket,
                message.requestId,
                "discussion_locked",
                "This discussion is locked.",
              );
              return;
            }
            if (target.authorUserId !== resolved.user.id) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            if (isCommentWithdrawn(target)) {
              mutationFailure(socket, message.requestId, "conflict", "Already withdrawn.");
              return;
            }
            try {
              const currentVersion = assertCommentVersion(target, arg.data.expectedVersion);
              const body = validateBoundedText(arg.data.body, {
                field: "body",
                min: COMMUNITY_INPUT_LIMITS.commentBodyMin,
                max: COMMUNITY_INPUT_LIMITS.commentBodyMax,
                allowNewlines: true,
              });
              assertNoUnsupportedMarkup(body, "body");
              const now = Date.now();
              target.body = body;
              target.version = currentVersion + 1;
              target.updatedAt = now;
              target.editedAt = now;
              const isTeam =
                !resolved.user.suspended &&
                (isUserOwner(resolved.user) ||
                  maintainerBoardIdsFor(resolved.user).includes(board.id));
              finishMutation({
                id: target.id,
                boardId: target.boardId,
                feedbackItemId: target.feedbackItemId,
                authorName: resolved.user.displayName,
                ...(isTeam ? { authorRole: "team" as const } : {}),
                body: target.body,
                visibility: target.visibility,
                withdrawn: false,
                version: target.version,
                createdAt: target.createdAt,
                updatedAt: target.updatedAt,
                editedAt: target.editedAt,
                canEdit: true,
                canWithdraw: true,
              });
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Could not edit comment.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "comments:withdraw") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({
                commentId: z.string(),
                expectedVersion: z.number(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid request.");
              return;
            }
            const target = fixtureComments.find((c) => c.id === arg.data.commentId);
            const board = target ? boards.find((b) => b.id === target.boardId) : undefined;
            const item = target ? items.find((i) => i.id === target.feedbackItemId) : undefined;
            if (!target || !board || !item || item.visibility !== "public") {
              mutationFailure(socket, message.requestId, "not_found", "Comment not found.");
              return;
            }
            if (!board.published || board.archived || !board.discussionsEnabled) {
              mutationFailure(
                socket,
                message.requestId,
                "participation_disabled",
                "Discussions are disabled.",
              );
              return;
            }
            if (isUserSuspendedOnBoard(resolved.user, board.id)) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended on this board.",
              );
              return;
            }
            if (isDiscussionLocked(item)) {
              mutationFailure(
                socket,
                message.requestId,
                "discussion_locked",
                "This discussion is locked.",
              );
              return;
            }
            if (target.authorUserId !== resolved.user.id) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            if (isCommentWithdrawn(target)) {
              mutationFailure(socket, message.requestId, "conflict", "Already withdrawn.");
              return;
            }
            try {
              const currentVersion = assertCommentVersion(target, arg.data.expectedVersion);
              const now = Date.now();
              const hasLaterVisible = fixtureComments.some(
                (candidate) =>
                  candidate.feedbackItemId === target.feedbackItemId &&
                  candidate.id !== target.id &&
                  (candidate.createdAt > target.createdAt ||
                    (candidate.createdAt === target.createdAt && candidate.id > target.id)) &&
                  getCommentVisibility(candidate) === "public" &&
                  (!isCommentWithdrawn(candidate) || candidate.retainPlaceholder === true),
              );
              target.body = "";
              target.withdrawnAt = now;
              target.retainPlaceholder = hasLaterVisible;
              target.visibility = hasLaterVisible ? "public" : "removed";
              target.version = currentVersion + 1;
              target.updatedAt = now;
              for (const [attId, att] of fixtureAttachments.entries()) {
                if (att.commentId === target.id) {
                  fixtureAttachments.delete(attId);
                  reclaimFixtureStorageIfUnreferenced(att.storageId);
                }
              }
              item.commentCount = Math.max(0, item.commentCount - 1);
              item.updatedAt = now;
              finishMutation({
                id: target.id,
                withdrawn: true,
                retainPlaceholder: hasLaterVisible,
                version: target.version,
                withdrawnAt: now,
              });
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Could not withdraw comment.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "attachments:beginUpload") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(
                socket,
                message.requestId,
                "unauthenticated",
                "Sign in to perform this action.",
              );
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                targetKind: z.enum(["submission", "comment"]),
                filename: z.string(),
                contentType: z.string(),
                sizeBytes: z.number(),
                altText: z.string().optional(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid upload input.");
              return;
            }
            const board = boards.find((b) => b.id === arg.data.boardId);
            const enabled =
              board &&
              board.published &&
              !board.archived &&
              (arg.data.targetKind === "submission"
                ? board.submissionsEnabled
                : board.discussionsEnabled);
            if (!board || !enabled) {
              mutationFailure(
                socket,
                message.requestId,
                "participation_disabled",
                "Participation is disabled on this board.",
              );
              return;
            }
            if (isUserSuspendedOnBoard(resolved.user, board.id)) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended on this board.",
              );
              return;
            }
            try {
              const contentType = validateAttachmentContentType(arg.data.contentType);
              validateAttachmentByteSize(arg.data.sizeBytes);
              const filename = sanitizeAttachmentFilename(arg.data.filename, contentType);
              const altText = validateAttachmentAltText(arg.data.altText);
              const now = fixtureNow();
              stagedSeq += 1;
              const stagedUploadId = `staged_${stagedSeq}`;
              const token = randomBytes(12).toString("hex");
              uploadTokens.set(token, stagedUploadId);
              const expiresAt = now + COMMUNITY_ATTACHMENT_LIMITS.stagingTtlMs;
              stagedUploads.set(stagedUploadId, {
                id: stagedUploadId,
                boardId: board.id,
                ownerUserId: resolved.user.id,
                targetKind: arg.data.targetKind,
                status: "pending_upload",
                contentType,
                filename,
                altText,
                createdAt: now,
                expiresAt,
              });
              finishMutation({
                stagedUploadId,
                uploadUrl: `${convexUrl}/api/community-storage/upload?token=${token}`,
                expiresAt,
                maxFileBytes: COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes,
                maxDimensionPx: COMMUNITY_ATTACHMENT_LIMITS.maxDimensionPx,
              });
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Invalid screenshot upload.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "attachments:discardStagedUpload") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            const arg = z.object({ stagedUploadId: z.string() }).safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid input.");
              return;
            }
            const staged = stagedUploads.get(arg.data.stagedUploadId);
            if (!staged) {
              finishMutation({ discarded: false });
              return;
            }
            if (staged.ownerUserId !== resolved.user.id) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            if (staged.status === "consumed") {
              mutationFailure(socket, message.requestId, "conflict", "Already attached.");
              return;
            }
            stagedUploads.delete(staged.id);
            if (staged.rawStorageId) reclaimFixtureStorageIfUnreferenced(staged.rawStorageId);
            if (staged.sanitizedStorageId) {
              reclaimFixtureStorageIfUnreferenced(staged.sanitizedStorageId);
            }
            finishMutation({ discarded: true });
            return;
          }

          const applyFixtureInstallationSuspension = (
            actor: FixtureUser,
            target: FixtureUser,
            suspended: boolean,
            reason: string,
          ) => {
            if (suspended && ownerIds.has(target.id)) {
              const remainingActive = [...ownerIds].filter((id) => {
                if (id === target.id) return false;
                const u = usersById.get(id);
                return Boolean(u && !u.suspended);
              }).length;
              if (remainingActive < 1) {
                throw {
                  data: {
                    code: "last_owner_required",
                    message: "Cannot suspend last active owner.",
                  },
                };
              }
            }
            target.suspended = suspended;
            if (suspended) {
              target.suspendedReason = reason;
            } else {
              delete target.suspendedReason;
            }
            recordAudit({
              action: suspended ? "participant.suspend" : "participant.unsuspend",
              actorHandle: actor.handle,
              actorDisplayName: actor.displayName,
              targetHandle: target.handle,
              targetDisplayName: target.displayName,
              summary: `${suspended ? "Suspended" : "Restored"} account ${target.displayName}`,
            });
            return { participantHandle: target.handle, suspended: target.suspended };
          };

          const applyFixtureBoardSuspension = (
            actor: FixtureUser,
            board: FixtureBoard,
            target: FixtureUser,
            suspended: boolean,
            reason: string,
          ) => {
            if (suspended && ownerIds.has(target.id)) {
              throw {
                data: {
                  code: "forbidden",
                  message: "Installation owners cannot be suspended on an individual board.",
                },
              };
            }
            let map = boardSuspensions.get(board.id);
            if (!map) {
              map = new Map<string, FixtureBoardSuspension>();
              boardSuspensions.set(board.id, map);
            }
            if (suspended) {
              boardSuspensionSeq += 1;
              map.set(target.id, {
                id: `bsusp_${boardSuspensionSeq}`,
                boardId: board.id,
                userId: target.id,
                reason,
                suspendedAt: fixtureNow(),
                suspendedByUserId: actor.id,
              });
              recordAudit({
                action: "moderation.board_suspend",
                actorHandle: actor.handle,
                actorDisplayName: actor.displayName,
                targetHandle: target.handle,
                targetDisplayName: target.displayName,
                boardId: board.id,
                boardSlug: board.slug,
                boardName: board.name,
                summary: `Suspended ${target.displayName} on ${board.name}`,
              });
            } else {
              map.delete(target.id);
              recordAudit({
                action: "moderation.board_reinstate",
                actorHandle: actor.handle,
                actorDisplayName: actor.displayName,
                targetHandle: target.handle,
                targetDisplayName: target.displayName,
                boardId: board.id,
                boardSlug: board.slug,
                boardName: board.name,
                summary: `Reinstated ${target.displayName} on ${board.name}`,
              });
            }
            return { boardId: board.id, participantHandle: target.handle, suspended };
          };

          const applyFixtureContentModeration = (
            actor: FixtureUser,
            board: FixtureBoard,
            targetKind: ModerationTargetKind,
            feedbackItemId: string,
            commentId: string | undefined,
            action: "hide" | "restore" | "lock_discussion" | "unlock_discussion",
            expectedVersion: number | undefined,
          ) => {
            const now = fixtureNow();
            const item = items.find((i) => i.id === feedbackItemId && i.projectSlug === board.slug);
            if (!item) {
              throw { data: { code: "not_found", message: "Request not found on this board." } };
            }
            if (action === "lock_discussion" || action === "unlock_discussion") {
              if (item.visibility === "removed") {
                throw {
                  data: { code: "conflict", message: "Removed requests cannot be moderated." },
                };
              }
              const currentVersion =
                expectedVersion !== undefined
                  ? assertFeedbackItemVersion(item, expectedVersion)
                  : item.version;
              const nextLocked = action === "lock_discussion";
              item.discussionLocked = nextLocked;
              item.version = currentVersion + 1;
              item.updatedAt = now;
              const outcome: ModerationOutcome = nextLocked
                ? "discussion_locked"
                : "discussion_unlocked";
              recordAudit({
                action: nextLocked ? "moderation.discussion_lock" : "moderation.discussion_unlock",
                actorHandle: actor.handle,
                actorDisplayName: actor.displayName,
                targetDisplayName: item.authorName,
                boardId: board.id,
                boardSlug: board.slug,
                boardName: board.name,
                summary: nextLocked
                  ? `Locked discussion on ${item.slug} in ${board.name}`
                  : `Unlocked discussion on ${item.slug} in ${board.name}`,
              });
              return {
                visibility: item.visibility,
                discussionLocked: nextLocked,
                version: item.version,
                effectivePublic: isFeedbackItemPublished(board, item),
                outcome,
              };
            }
            if (targetKind === "comment") {
              const comment = fixtureComments.find(
                (c) => c.id === commentId && c.feedbackItemId === item.id && c.boardId === board.id,
              );
              if (!comment) {
                throw { data: { code: "not_found", message: "Comment not found on this board." } };
              }
              const prevVisibility = comment.visibility;
              if (prevVisibility === "removed" || isCommentWithdrawn(comment)) {
                throw {
                  data: {
                    code: "conflict",
                    message: "Withdrawn or removed comments cannot be moderated.",
                  },
                };
              }
              const currentVersion =
                expectedVersion !== undefined
                  ? assertCommentVersion(comment, expectedVersion)
                  : comment.version;
              const nextVisibility: FeedbackVisibility = action === "hide" ? "hidden" : "public";
              comment.visibility = nextVisibility;
              comment.version = currentVersion + 1;
              comment.updatedAt = now;
              if (prevVisibility === "public" && nextVisibility === "hidden") {
                item.commentCount = Math.max(0, item.commentCount - 1);
                item.updatedAt = now;
              } else if (prevVisibility === "hidden" && nextVisibility === "public") {
                item.commentCount += 1;
                item.updatedAt = now;
              }
              const effectivePublic = isCommentPublished(board, item, comment);
              const outcome: ModerationOutcome =
                nextVisibility === "hidden" ? "content_hidden" : "content_restored";
              recordAudit({
                action:
                  nextVisibility === "hidden"
                    ? "moderation.content_hide"
                    : "moderation.content_restore",
                actorHandle: actor.handle,
                actorDisplayName: actor.displayName,
                targetDisplayName: comment.authorName,
                boardId: board.id,
                boardSlug: board.slug,
                boardName: board.name,
                summary:
                  nextVisibility === "hidden"
                    ? `Hidden comment on ${item.slug} in ${board.name}`
                    : `Restored comment on ${item.slug} in ${board.name}`,
              });
              return {
                visibility: nextVisibility,
                discussionLocked: isDiscussionLocked(item),
                version: comment.version,
                effectivePublic,
                outcome,
              };
            }
            if (item.visibility === "removed") {
              throw {
                data: { code: "conflict", message: "Removed requests cannot be moderated." },
              };
            }
            const currentVersion =
              expectedVersion !== undefined
                ? assertFeedbackItemVersion(item, expectedVersion)
                : item.version;
            const nextVisibility: FeedbackVisibility = action === "hide" ? "hidden" : "public";
            item.visibility = nextVisibility;
            item.version = currentVersion + 1;
            item.updatedAt = now;
            const effectivePublic = isFeedbackItemPublished(board, item);
            const outcome: ModerationOutcome =
              nextVisibility === "hidden" ? "content_hidden" : "content_restored";
            recordAudit({
              action:
                nextVisibility === "hidden"
                  ? "moderation.content_hide"
                  : "moderation.content_restore",
              actorHandle: actor.handle,
              actorDisplayName: actor.displayName,
              targetDisplayName: item.authorName,
              boardId: board.id,
              boardSlug: board.slug,
              boardName: board.name,
              summary:
                nextVisibility === "hidden"
                  ? `Hidden request ${item.slug} in ${board.name}`
                  : `Restored request ${item.slug} in ${board.name}`,
            });
            return {
              visibility: nextVisibility,
              discussionLocked: isDiscussionLocked(item),
              version: item.version,
              effectivePublic,
              outcome,
            };
          };

          if (message.udfPath === "access:setParticipantSuspension") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z
              .object({
                participantHandle: z.string(),
                suspended: z.boolean(),
                reason: z.string(),
              })
              .safeParse(message.args?.[0]);
            if (!resolved || !isUserOwner(resolved.user)) {
              mutationFailure(socket, message.requestId, "forbidden", "Owner access required.");
              return;
            }
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid input.");
              return;
            }
            const target = findUserByHandle(arg.data.participantHandle);
            if (!target) {
              mutationFailure(socket, message.requestId, "not_found", "Not found.");
              return;
            }
            try {
              const reason = validateModerationReason(arg.data.reason);
              const result = applyFixtureInstallationSuspension(
                resolved.user,
                target,
                arg.data.suspended,
                reason,
              );
              finishMutation(result);
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Invalid suspension request.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "moderation:reportContent") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended.",
              );
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                targetKind: z.enum(["submission", "comment"]),
                targetId: z.string(),
                reasonCategory: z
                  .enum(["spam", "harassment", "off_topic", "inappropriate", "other"])
                  .optional(),
                reason: z.string(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid report input.");
              return;
            }
            const board = boards.find((b) => b.id === arg.data.boardId);
            if (!board) {
              mutationFailure(socket, message.requestId, "not_found", "Board not found.");
              return;
            }
            if (isUserSuspendedOnBoard(resolved.user, board.id)) {
              mutationFailure(
                socket,
                message.requestId,
                "account_suspended",
                "This account is suspended on this board.",
              );
              return;
            }
            if (!board.published || board.archived) {
              const isManager =
                isUserOwner(resolved.user) ||
                maintainerBoardIdsFor(resolved.user).includes(board.id);
              mutationFailure(
                socket,
                message.requestId,
                isManager ? "participation_disabled" : "not_found",
                isManager ? "Reporting is closed on this board." : "Board not found.",
              );
              return;
            }
            try {
              const reason = validateModerationReason(arg.data.reason);
              const reasonCategory: ReportReasonCategory = arg.data.reasonCategory ?? "other";
              let item: FixtureItem | undefined;
              let comment: FixtureComment | undefined;
              if (arg.data.targetKind === "submission") {
                item = items.find(
                  (i) => i.id === arg.data.targetId && i.projectSlug === board.slug,
                );
                if (!item || item.visibility !== "public") {
                  mutationFailure(socket, message.requestId, "not_found", "Request not found.");
                  return;
                }
              } else {
                const foundComment = fixtureComments.find(
                  (c) => c.id === arg.data.targetId && c.boardId === board.id,
                );
                if (
                  !foundComment ||
                  foundComment.visibility !== "public" ||
                  isCommentWithdrawn(foundComment)
                ) {
                  mutationFailure(socket, message.requestId, "not_found", "Comment not found.");
                  return;
                }
                comment = foundComment;
                item = items.find((i) => i.id === foundComment.feedbackItemId);
                if (!item || item.visibility !== "public") {
                  mutationFailure(socket, message.requestId, "not_found", "Comment not found.");
                  return;
                }
              }
              const now = fixtureNow();
              const existingOpen = moderationQueueItems.find(
                (q) =>
                  q.disposition === "open" &&
                  q.targetKind === arg.data.targetKind &&
                  q.feedbackItemId === item.id &&
                  (arg.data.targetKind === "comment" ? q.commentId === comment?.id : true),
              );
              if (existingOpen) {
                const dup = moderationReports.some(
                  (r) => r.queueItemId === existingOpen.id && r.reporterUserId === resolved.user.id,
                );
                if (dup) {
                  finishMutation({
                    queueItemId: existingOpen.id,
                    status: "duplicate_suppressed",
                    suppressed: true,
                  });
                  return;
                }
                reportSeq += 1;
                moderationReports.push({
                  id: `rep_${reportSeq}`,
                  queueItemId: existingOpen.id,
                  boardId: board.id,
                  targetKind: arg.data.targetKind,
                  feedbackItemId: item.id,
                  ...(comment ? { commentId: comment.id } : {}),
                  reporterUserId: resolved.user.id,
                  reporterHandle: resolved.user.handle,
                  reporterDisplayName: resolved.user.displayName,
                  reasonCategory,
                  reason,
                  createdAt: now,
                });
                existingOpen.reportCount += 1;
                existingOpen.latestReasonCategory = reasonCategory;
                existingOpen.latestReason = reason;
                existingOpen.updatedAt = now;
                finishMutation({
                  queueItemId: existingOpen.id,
                  status: "submitted",
                  suppressed: false,
                });
                return;
              }
              const targetAuthorUser =
                arg.data.targetKind === "comment"
                  ? comment?.authorUserId
                    ? usersById.get(comment.authorUserId)
                    : undefined
                  : item.authorUserId
                    ? usersById.get(item.authorUserId)
                    : undefined;
              queueSeq += 1;
              const queueItemId = `mq_${queueSeq}`;
              moderationQueueItems.unshift({
                id: queueItemId,
                boardId: board.id,
                targetKind: arg.data.targetKind,
                sourceKind: "report",
                disposition: "open",
                feedbackItemId: item.id,
                ...(comment ? { commentId: comment.id } : {}),
                targetSlug: item.slug,
                targetTitle: item.title,
                targetExcerpt: excerptFixtureText(comment ? comment.body : item.summary),
                ...(targetAuthorUser ? { targetAuthorUserId: targetAuthorUser.id } : {}),
                ...(targetAuthorUser ? { targetAuthorHandle: targetAuthorUser.handle } : {}),
                targetAuthorDisplayName: comment ? comment.authorName : item.authorName,
                reportCount: 1,
                spamSignals: [],
                latestReasonCategory: reasonCategory,
                latestReason: reason,
                version: 1,
                createdAt: now,
                updatedAt: now,
              });
              reportSeq += 1;
              moderationReports.push({
                id: `rep_${reportSeq}`,
                queueItemId,
                boardId: board.id,
                targetKind: arg.data.targetKind,
                feedbackItemId: item.id,
                ...(comment ? { commentId: comment.id } : {}),
                reporterUserId: resolved.user.id,
                reporterHandle: resolved.user.handle,
                reporterDisplayName: resolved.user.displayName,
                reasonCategory,
                reason,
                createdAt: now,
              });
              finishMutation({
                queueItemId,
                status: "submitted",
                suppressed: false,
              });
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Invalid report.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "moderation:decideQueueItem") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            const arg = z
              .object({
                queueItemId: z.string(),
                expectedVersion: z.number(),
                action: z.enum([
                  "dismiss",
                  "hide_content",
                  "restore_content",
                  "lock_discussion",
                  "unlock_discussion",
                  "suspend_board",
                  "reinstate_board",
                  "suspend_installation",
                  "reinstate_installation",
                ]),
                reason: z.string(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid decision.");
              return;
            }
            const queueItem = moderationQueueItems.find((q) => q.id === arg.data.queueItemId);
            if (!queueItem) {
              mutationFailure(socket, message.requestId, "not_found", "Queue item not found.");
              return;
            }
            const board = boards.find((b) => b.id === queueItem.boardId);
            if (
              !board ||
              resolved.user.suspended ||
              (!isUserOwner(resolved.user) &&
                !maintainerBoardIdsFor(resolved.user).includes(board.id))
            ) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            if (
              (arg.data.action === "suspend_installation" ||
                arg.data.action === "reinstate_installation") &&
              !isUserOwner(resolved.user)
            ) {
              mutationFailure(socket, message.requestId, "forbidden", "Owner access required.");
              return;
            }
            try {
              const currentVersion = assertModerationQueueVersion(
                queueItem,
                arg.data.expectedVersion,
              );
              const reason = validateModerationReason(arg.data.reason);
              const now = fixtureNow();
              let nextDisposition: ModerationDisposition = "actioned";
              let outcome: ModerationOutcome;
              let effectivePublic: boolean | undefined;

              if (arg.data.action === "dismiss") {
                if (queueItem.disposition !== "open") {
                  mutationFailure(socket, message.requestId, "conflict", "Already resolved.");
                  return;
                }
                nextDisposition = "dismissed";
                outcome = "dismissed";
                recordAudit({
                  action: "moderation.report_dismiss",
                  actorHandle: resolved.user.handle,
                  actorDisplayName: resolved.user.displayName,
                  ...(queueItem.targetAuthorHandle
                    ? { targetHandle: queueItem.targetAuthorHandle }
                    : {}),
                  targetDisplayName: queueItem.targetAuthorDisplayName,
                  boardId: board.id,
                  boardSlug: board.slug,
                  boardName: board.name,
                  summary: `Dismissed report on ${queueItem.targetSlug} in ${board.name}`,
                });
              } else if (
                arg.data.action === "hide_content" ||
                arg.data.action === "restore_content" ||
                arg.data.action === "lock_discussion" ||
                arg.data.action === "unlock_discussion"
              ) {
                const contentAction =
                  arg.data.action === "hide_content"
                    ? "hide"
                    : arg.data.action === "restore_content"
                      ? "restore"
                      : arg.data.action;
                const result = applyFixtureContentModeration(
                  resolved.user,
                  board,
                  queueItem.targetKind,
                  queueItem.feedbackItemId,
                  queueItem.commentId,
                  contentAction,
                  undefined,
                );
                outcome = result.outcome;
                effectivePublic = result.effectivePublic;
              } else {
                const targetUser = queueItem.targetAuthorUserId
                  ? usersById.get(queueItem.targetAuthorUserId)
                  : undefined;
                if (!targetUser) {
                  mutationFailure(
                    socket,
                    message.requestId,
                    "not_found",
                    "Target participant not found.",
                  );
                  return;
                }
                const suspended =
                  arg.data.action === "suspend_board" || arg.data.action === "suspend_installation";
                if (arg.data.action === "suspend_board" || arg.data.action === "reinstate_board") {
                  applyFixtureBoardSuspension(resolved.user, board, targetUser, suspended, reason);
                } else {
                  applyFixtureInstallationSuspension(resolved.user, targetUser, suspended, reason);
                }
                outcome = suspended ? "participant_suspended" : "participant_reinstated";
              }

              queueItem.disposition = nextDisposition;
              queueItem.outcome = outcome;
              queueItem.resolutionReason = reason;
              queueItem.resolvedByHandle = resolved.user.handle;
              queueItem.resolvedByDisplayName = resolved.user.displayName;
              queueItem.resolvedAt = now;
              queueItem.version = currentVersion + 1;
              queueItem.updatedAt = now;

              finishMutation({
                queueItemId: queueItem.id,
                disposition: queueItem.disposition,
                outcome,
                version: queueItem.version,
                ...(effectivePublic !== undefined ? { effectivePublic } : {}),
              });
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Could not apply moderation decision.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "moderation:moderateContent") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                targetKind: z.enum(["submission", "comment"]),
                targetId: z.string(),
                action: z.enum(["hide", "restore", "lock_discussion", "unlock_discussion"]),
                expectedVersion: z.number(),
                reason: z.string(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid moderation.");
              return;
            }
            const board = boards.find((b) => b.id === arg.data.boardId);
            if (
              !board ||
              resolved.user.suspended ||
              (!isUserOwner(resolved.user) &&
                !maintainerBoardIdsFor(resolved.user).includes(board.id))
            ) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            try {
              const reason = validateModerationReason(arg.data.reason);
              let feedbackItemId: string;
              let commentId: string | undefined;
              if (arg.data.targetKind === "comment") {
                const comment = fixtureComments.find(
                  (c) => c.id === arg.data.targetId && c.boardId === board.id,
                );
                if (!comment) {
                  mutationFailure(socket, message.requestId, "not_found", "Comment not found.");
                  return;
                }
                feedbackItemId = comment.feedbackItemId;
                commentId = comment.id;
              } else {
                feedbackItemId = arg.data.targetId;
              }
              const result = applyFixtureContentModeration(
                resolved.user,
                board,
                arg.data.targetKind,
                feedbackItemId,
                commentId,
                arg.data.action,
                arg.data.expectedVersion,
              );
              const openQueue = moderationQueueItems.find(
                (q) =>
                  q.disposition === "open" &&
                  q.targetKind === arg.data.targetKind &&
                  q.feedbackItemId === feedbackItemId &&
                  (arg.data.targetKind === "comment" ? q.commentId === commentId : true),
              );
              if (openQueue) {
                const now = fixtureNow();
                openQueue.disposition = "actioned";
                openQueue.outcome = result.outcome;
                openQueue.resolutionReason = reason;
                openQueue.resolvedByHandle = resolved.user.handle;
                openQueue.resolvedByDisplayName = resolved.user.displayName;
                openQueue.resolvedAt = now;
                openQueue.version += 1;
                openQueue.updatedAt = now;
              }
              finishMutation({
                targetKind: arg.data.targetKind,
                targetId: arg.data.targetId,
                visibility: result.visibility,
                discussionLocked: result.discussionLocked,
                version: result.version,
                effectivePublic: result.effectivePublic,
              });
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Could not moderate content.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "moderation:setBoardSuspension") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                participantHandle: z.string(),
                suspended: z.boolean(),
                reason: z.string(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid input.");
              return;
            }
            const board = boards.find((b) => b.id === arg.data.boardId);
            if (
              !board ||
              resolved.user.suspended ||
              (!isUserOwner(resolved.user) &&
                !maintainerBoardIdsFor(resolved.user).includes(board.id))
            ) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            const target = findUserByHandle(arg.data.participantHandle);
            if (!target) {
              mutationFailure(socket, message.requestId, "not_found", "Account not found.");
              return;
            }
            try {
              const reason = validateModerationReason(arg.data.reason);
              const result = applyFixtureBoardSuspension(
                resolved.user,
                board,
                target,
                arg.data.suspended,
                reason,
              );
              finishMutation(result);
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Could not update board suspension.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }

          if (message.udfPath === "moderation:setInstallationSuspension") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved || !isUserOwner(resolved.user)) {
              mutationFailure(socket, message.requestId, "forbidden", "Owner access required.");
              return;
            }
            const arg = z
              .object({
                participantHandle: z.string(),
                suspended: z.boolean(),
                reason: z.string(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid input.");
              return;
            }
            const target = findUserByHandle(arg.data.participantHandle);
            if (!target) {
              mutationFailure(socket, message.requestId, "not_found", "Account not found.");
              return;
            }
            try {
              const reason = validateModerationReason(arg.data.reason);
              const result = applyFixtureInstallationSuspension(
                resolved.user,
                target,
                arg.data.suspended,
                reason,
              );
              finishMutation(result);
              return;
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Could not update account suspension.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }
          }
          if (message.udfPath === "notifications:setFollowing") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(socket, message.requestId, "account_suspended", "Account suspended.");
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                feedbackItemId: z.string(),
                following: z.boolean(),
              })
              .safeParse(message.args?.[0] ?? {});
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid follow args.");
              return;
            }
            const targetBoard = boards.find((b) => b.id === arg.data.boardId);
            const resolvedFollowTarget = resolveCanonicalFixtureItem(arg.data.feedbackItemId);
            const targetItem = resolvedFollowTarget?.canonical;
            if (!targetBoard || !targetItem) {
              mutationFailure(socket, message.requestId, "not_found", "Request not found.");
              return;
            }
            const idx = fixtureSubscriptions.findIndex(
              (s) => s.feedbackItemId === targetItem.id && s.userId === resolved.user.id,
            );
            let changed = false;
            if (arg.data.following) {
              if (isUserSuspendedOnBoard(resolved.user, targetBoard.id)) {
                mutationFailure(socket, message.requestId, "account_suspended", "Board suspended.");
                return;
              }
              fixtureSubscriptionOptOuts.delete(`${targetItem.id}:${resolved.user.id}`);
              if (idx === -1) {
                subscriptionSeq += 1;
                fixtureSubscriptions.push({
                  id: `sub_${subscriptionSeq}`,
                  boardId: targetBoard.id,
                  feedbackItemId: targetItem.id,
                  userId: resolved.user.id,
                  createdAt: Date.now(),
                });
                changed = true;
              }
            } else {
              fixtureSubscriptionOptOuts.add(`${targetItem.id}:${resolved.user.id}`);
              if (idx !== -1) {
                fixtureSubscriptions.splice(idx, 1);
                changed = true;
              }
            }
            finishMutation({
              boardId: targetBoard.id,
              feedbackItemId: targetItem.id,
              following: arg.data.following,
              changed,
            });
            return;
          }

          if (message.udfPath === "notifications:updatePreferences") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(socket, message.requestId, "account_suspended", "Account suspended.");
              return;
            }
            const arg = z
              .object({
                emailEnabled: z.boolean().optional(),
                newReplyEnabled: z.boolean().optional(),
                statusChangeEnabled: z.boolean().optional(),
                releasePublishedEnabled: z.boolean().optional(),
              })
              .safeParse(message.args?.[0] ?? {});
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid preferences.");
              return;
            }
            const current = getEffectiveFixturePrefs(resolved.user.id);
            const next = {
              emailEnabled: arg.data.emailEnabled ?? current.emailEnabled,
              newReplyEnabled: arg.data.newReplyEnabled ?? current.newReplyEnabled,
              statusChangeEnabled: arg.data.statusChangeEnabled ?? current.statusChangeEnabled,
              releasePublishedEnabled:
                arg.data.releasePublishedEnabled ?? current.releasePublishedEnabled,
              updatedAt: Date.now(),
            };
            fixturePreferences.set(resolved.user.id, next);
            finishMutation({
              ...next,
              mailConfigured: authMethods.emailLink,
            });
            return;
          }

          if (message.udfPath === "notifications:redeemUnsubscribeToken") {
            const arg = z.object({ token: z.string() }).safeParse(message.args?.[0] ?? {});
            const rawToken = arg.success ? arg.data.token.trim() : "";
            const record = fixtureUnsubscribeTokens.get(rawToken);
            if (!record) {
              mutationFailure(
                socket,
                message.requestId,
                "unsubscribe_token_invalid",
                "This unsubscribe link is invalid.",
              );
              return;
            }
            if (record.expiresAt <= Date.now()) {
              mutationFailure(
                socket,
                message.requestId,
                "unsubscribe_token_expired",
                "This unsubscribe link has expired.",
              );
              return;
            }
            let alreadyUnsubscribed = record.redeemedAt !== undefined;
            let boardSlug: string | undefined;
            let boardName: string | undefined;
            let itemSlug: string | undefined;
            let itemTitle: string | undefined;
            if (record.scope === "request" && record.feedbackItemId) {
              const idx = fixtureSubscriptions.findIndex(
                (s) => s.feedbackItemId === record.feedbackItemId && s.userId === record.authUserId,
              );
              if (idx !== -1) {
                fixtureSubscriptions.splice(idx, 1);
                alreadyUnsubscribed = false;
              } else {
                alreadyUnsubscribed = true;
              }
              const board = boards.find((b) => b.id === record.boardId);
              const item = items.find((i) => i.id === record.feedbackItemId);
              if (board && item && isFeedbackItemPublished(board, item)) {
                boardSlug = board.slug;
                boardName = board.name;
                itemSlug = item.slug;
                itemTitle = item.title;
              }
            } else {
              const current = getEffectiveFixturePrefs(record.authUserId);
              alreadyUnsubscribed = !current.emailEnabled;
              fixturePreferences.set(record.authUserId, {
                ...current,
                emailEnabled: false,
                updatedAt: Date.now(),
              });
            }
            record.redeemedAt = Date.now();
            finishMutation({
              ok: true as const,
              scope: record.scope,
              alreadyUnsubscribed,
              ...(boardSlug ? { boardSlug } : {}),
              ...(boardName ? { boardName } : {}),
              ...(itemSlug ? { itemSlug } : {}),
              ...(itemTitle ? { itemTitle } : {}),
            });
            return;
          }

          if (message.udfPath === "notifications:retryDelivery") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            const arg = z.object({ deliveryId: z.string() }).safeParse(message.args?.[0] ?? {});
            const delivery = arg.success
              ? fixtureDeliveries.find((d) => d.id === arg.data.deliveryId)
              : undefined;
            if (!delivery) {
              mutationFailure(socket, message.requestId, "not_found", "Delivery not found.");
              return;
            }
            const isOwner = isUserOwner(resolved.user);
            const maintainerIds = new Set(maintainerBoardIdsFor(resolved.user));
            if (!isOwner && !maintainerIds.has(delivery.boardId)) {
              mutationFailure(socket, message.requestId, "forbidden", "Forbidden.");
              return;
            }
            if (
              (delivery.status !== "failed" && delivery.status !== "retry_scheduled") ||
              !delivery.retryable
            ) {
              mutationFailure(
                socket,
                message.requestId,
                "delivery_not_retryable",
                "Delivery cannot be retried.",
              );
              return;
            }
            const now = Date.now();
            delivery.maxAttempts = Math.max(delivery.maxAttempts, delivery.attemptCount + 1);
            deliverFixtureNotificationRecord(delivery, now);
            recordAudit({
              action: "notification.delivery_retry",
              actorHandle: resolved.user.handle,
              actorDisplayName: resolved.user.displayName,
              boardId: delivery.boardId,
              boardSlug: delivery.boardSlug,
              boardName: delivery.boardName,
              summary: `Queued retry for notification delivery on ${delivery.boardName}`,
            });
            finishMutation({
              id: delivery.id,
              status: delivery.status,
              attemptCount: delivery.attemptCount,
              maxAttempts: delivery.maxAttempts,
            });
            return;
          }

          if (message.udfPath === "merges:commit") {
            const now = fixtureNow();
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              mutationFailure(socket, message.requestId, "unauthenticated", "Sign in required.");
              return;
            }
            if (resolved.user.suspended) {
              mutationFailure(socket, message.requestId, "account_suspended", "Account suspended.");
              return;
            }
            const arg = z
              .object({
                boardId: z.string(),
                sourceItemId: z.string(),
                destinationItemId: z.string(),
                confirmedDestinationId: z.string(),
                expectedSourceVersion: z.number(),
                expectedDestinationVersion: z.number(),
                expectedBoardVersion: z.number().optional(),
                requestId: z.string(),
                reason: z.string().optional(),
              })
              .safeParse(message.args?.[0] ?? {});
            if (!arg.success) {
              mutationFailure(socket, message.requestId, "invalid_input", "Invalid merge request.");
              return;
            }
            const board = boards.find((b) => b.id === arg.data.boardId);
            const isManager =
              board !== undefined &&
              (isUserOwner(resolved.user) ||
                maintainerBoardIdsFor(resolved.user).includes(board.id));
            if (!board || !isManager) {
              mutationFailure(socket, message.requestId, "forbidden", "Manager access required.");
              return;
            }
            if (arg.data.confirmedDestinationId !== arg.data.destinationItemId) {
              mutationFailure(
                socket,
                message.requestId,
                "invalid_input",
                "Destination must be confirmed.",
              );
              return;
            }

            const reqKey = `${board.id}:${arg.data.requestId}`;
            const reqHash = createHash("sha256")
              .update(
                JSON.stringify({
                  boardId: board.id,
                  sourceItemId: arg.data.sourceItemId,
                  destinationItemId: arg.data.destinationItemId,
                }),
              )
              .digest("hex");
            const existingOp = fixtureMergeOps.get(reqKey);
            if (existingOp) {
              if (existingOp.requestHash !== reqHash) {
                mutationFailure(
                  socket,
                  message.requestId,
                  "conflict",
                  "Request ID already used for another merge.",
                  { field: "requestId" },
                );
                return;
              }
              finishMutation(existingOp);
              return;
            }

            if (arg.data.sourceItemId === arg.data.destinationItemId) {
              mutationFailure(
                socket,
                message.requestId,
                "merge_self",
                "A request cannot be merged into itself.",
              );
              return;
            }
            const source = items.find((i) => i.id === arg.data.sourceItemId);
            const destination = items.find((i) => i.id === arg.data.destinationItemId);
            if (!source || !destination) {
              mutationFailure(socket, message.requestId, "not_found", "Request not found.");
              return;
            }
            if (source.projectSlug !== board.slug || destination.projectSlug !== board.slug) {
              mutationFailure(
                socket,
                message.requestId,
                "merge_cross_board",
                "Cross-board merges are not allowed.",
              );
              return;
            }
            if (source.visibility !== "public" || destination.visibility !== "public") {
              mutationFailure(
                socket,
                message.requestId,
                "merge_hidden",
                "Hidden requests cannot be merged.",
              );
              return;
            }
            if (
              source.mergedIntoFeedbackItemId !== undefined ||
              destination.mergedIntoFeedbackItemId !== undefined
            ) {
              mutationFailure(socket, message.requestId, "merge_already_merged", "Already merged.");
              return;
            }
            if (!areFeedbackKindsMergeCompatible(source.kind, destination.kind)) {
              mutationFailure(
                socket,
                message.requestId,
                "merge_incompatible",
                "Incompatible kinds.",
              );
              return;
            }
            try {
              assertFeedbackItemVersion(source, arg.data.expectedSourceVersion);
              assertFeedbackItemVersion(destination, arg.data.expectedDestinationVersion);
              if (arg.data.expectedBoardVersion !== undefined) {
                assertBoardVersion(board, arg.data.expectedBoardVersion);
              }
              if (arg.data.reason && arg.data.reason.trim().length > 0) {
                validateModerationReason(arg.data.reason);
              }
            } catch (error) {
              const parsedErr = parseFixtureError(error, "Version conflict.");
              mutationFailure(
                socket,
                message.requestId,
                parsedErr.code,
                parsedErr.message,
                parsedErr.field ? { field: parsedErr.field } : {},
              );
              return;
            }

            // 1. Collapse chains.
            let chainsCollapsed = 0;
            for (const candidate of items) {
              if (candidate.mergedIntoFeedbackItemId === source.id) {
                candidate.mergedIntoFeedbackItemId = destination.id;
                candidate.updatedAt = now;
                chainsCollapsed += 1;
              }
            }

            // 2. Mark source merged & preserve destination status.
            source.mergedIntoFeedbackItemId = destination.id;
            source.version += 1;
            source.updatedAt = now;
            destination.version += 1;
            destination.mergedSourceCount =
              (destination.mergedSourceCount ?? 0) + 1 + (source.mergedSourceCount ?? 0);
            destination.updatedAt = now;

            // 3. Create preserved source post entry + rebind submission attachments.
            commentSeq += 1;
            const preservedCommentId = `cmt_${commentSeq}`;
            fixtureComments.push({
              id: preservedCommentId,
              boardId: board.id,
              feedbackItemId: destination.id,
              ...(source.authorUserId ? { authorUserId: source.authorUserId } : {}),
              authorName: source.authorName,
              body: source.summary,
              visibility: "public",
              version: 1,
              createdAt: source.createdAt,
              updatedAt: source.updatedAt,
              mergedFromFeedbackItemId: source.id,
              mergedFromSlug: source.slug,
              mergedFromTitle: source.title,
            });
            destination.commentCount += 1;

            let attachmentsMoved = 0;
            for (const att of fixtureAttachments.values()) {
              if (att.feedbackItemId === source.id && att.parentKind === "submission") {
                att.feedbackItemId = destination.id;
                att.parentKind = "comment";
                att.commentId = preservedCommentId;
                attachmentsMoved += 1;
              }
            }

            // 4. Move source comments & comment attachments (preserving IDs, hidden states, attribution).
            let commentsMoved = 0;
            let hiddenCommentsMoved = 0;
            for (const comment of fixtureComments) {
              if (comment.feedbackItemId !== source.id) continue;
              comment.feedbackItemId = destination.id;
              for (const att of fixtureAttachments.values()) {
                if (att.commentId === comment.id && att.feedbackItemId !== destination.id) {
                  att.feedbackItemId = destination.id;
                  attachmentsMoved += 1;
                }
              }
              const vis = getCommentVisibility(comment);
              if (vis === "public" && !isCommentWithdrawn(comment)) {
                commentsMoved += 1;
                destination.commentCount += 1;
                source.commentCount = Math.max(0, source.commentCount - 1);
              } else if (vis === "hidden") {
                hiddenCommentsMoved += 1;
              }
            }

            // 5. Consolidate votes (destination wins on conflict).
            let votesMigrated = 0;
            let votesDeduplicated = 0;
            let votesConflicted = 0;
            const srcVoteEntries = [...votesByKey.entries()].filter(([voteKey]) =>
              voteKey.startsWith(`${source.id}:`),
            );
            for (const [voteKey, srcVote] of srcVoteEntries) {
              const userId = voteKey.slice(source.id.length + 1);
              votesByKey.delete(voteKey);
              const srcEff = getEffectiveVoteDirection(srcVote, board, destination.kind);
              const destVote = votesByKey.get(`${destination.id}:${userId}`);
              const destEff = getEffectiveVoteDirection(destVote, board, destination.kind);
              if (destEff !== null) {
                if (srcEff !== null) {
                  votesDeduplicated += 1;
                  if (srcEff !== destEff) votesConflicted += 1;
                }
              } else if (srcEff !== null) {
                votesByKey.set(`${destination.id}:${userId}`, { ...srcVote });
                if (srcEff === "up") {
                  destination.upvotes += 1;
                  if (srcVote.trendingExpiresAt && srcVote.trendingExpiresAt > now) {
                    destination.trendingUpvotes += 1;
                  }
                } else {
                  destination.downvotes += 1;
                  if (srcVote.trendingExpiresAt && srcVote.trendingExpiresAt > now) {
                    destination.trendingDownvotes += 1;
                  }
                }
                votesMigrated += 1;
              }
            }
            const nextNet = computeNetScoreForPolicy(
              destination.upvotes,
              destination.downvotes,
              board.votingMode,
              destination.kind,
            );
            const nextTrending = computeNetScoreForPolicy(
              destination.trendingUpvotes,
              destination.trendingDownvotes,
              board.votingMode,
              destination.kind,
            );
            destination.votes = nextNet;
            destination.netScore = nextNet;
            destination.trendingScore = nextTrending;
            destination.affectedCount = destination.kind === "bug" ? destination.upvotes : 0;

            // 6. Union followers once honoring opt-outs (zero historical notifications).
            let followersMigrated = 0;
            let followersDeduplicated = 0;
            let followersOptedOut = 0;
            for (let i = fixtureSubscriptions.length - 1; i >= 0; i -= 1) {
              const sub = fixtureSubscriptions[i]!;
              if (sub.feedbackItemId !== source.id) continue;
              if (fixtureSubscriptionOptOuts.has(`${destination.id}:${sub.userId}`)) {
                fixtureSubscriptions.splice(i, 1);
                followersOptedOut += 1;
              } else if (
                fixtureSubscriptions.some(
                  (other) => other.feedbackItemId === destination.id && other.userId === sub.userId,
                )
              ) {
                fixtureSubscriptions.splice(i, 1);
                followersDeduplicated += 1;
              } else {
                sub.feedbackItemId = destination.id;
                followersMigrated += 1;
              }
            }

            mergeOpSeq += 1;
            const opRecord = {
              operationId: `merge_${mergeOpSeq}`,
              boardId: board.id,
              boardSlug: board.slug,
              sourceItemId: source.id,
              sourceSlug: source.slug,
              sourceTitle: source.title,
              destinationItemId: destination.id,
              destinationSlug: destination.slug,
              destinationTitle: destination.title,
              requestId: arg.data.requestId,
              requestHash: reqHash,
              status: "completed" as const,
              phase: "done" as const,
              batchesProcessed: 1,
              preservedSourceCommentId: preservedCommentId,
              chainsCollapsed,
              commentsMoved,
              hiddenCommentsMoved,
              attachmentsMoved,
              votesMigrated,
              votesDeduplicated,
              votesConflicted,
              followersMigrated,
              followersDeduplicated,
              followersOptedOut,
              createdAt: now,
              updatedAt: now,
              completedAt: now,
            };
            fixtureMergeOps.set(reqKey, opRecord);

            recordAudit({
              action: "feedback.merge",
              actorHandle: resolved.user.handle,
              actorDisplayName: resolved.user.displayName,
              boardId: board.id,
              boardSlug: board.slug,
              boardName: board.name,
              summary: `Merged duplicate ${source.slug} into ${destination.slug} in ${board.name}`,
            });

            finishMutation(opRecord);
            return;
          }

          sendWsText(socket, {
            type: "MutationResponse",
            requestId: message.requestId,
            success: false,
            result: `Unknown mutation ${message.udfPath ?? ""}`,
            ts: null,
            logLines: [],
          });
          return;
        }

        if (message.type === "Action" && message.requestId !== undefined) {
          const actionRequestId = message.requestId;
          const failAction = (code: string, msg: string, extra: Record<string, unknown> = {}) => {
            sendWsText(socket, {
              type: "ActionResponse",
              requestId: actionRequestId,
              success: false,
              result: msg,
              errorData: { code, message: msg, ...extra },
              logLines: [],
            });
          };

          if (message.udfPath === "attachmentActions:finalizeUpload") {
            const resolved = resolveSessionByToken(session.sessionToken);
            if (!resolved) {
              failAction("unauthenticated", "Sign in to perform this action.");
              return;
            }
            if (resolved.user.suspended) {
              failAction("account_suspended", "This account is suspended.");
              return;
            }
            const arg = z
              .object({
                stagedUploadId: z.string(),
                rawStorageId: z.string(),
                claimedContentType: z.string(),
                altText: z.string().optional(),
              })
              .safeParse(message.args?.[0]);
            if (!arg.success) {
              failAction("invalid_input", "Invalid finalize payload.");
              return;
            }
            const staged = stagedUploads.get(arg.data.stagedUploadId);
            if (!staged) {
              failAction("not_found", "Staged screenshot upload was not found.", {
                field: "attachments",
              });
              return;
            }
            if (staged.ownerUserId !== resolved.user.id) {
              failAction("forbidden", "You can only finalize your own screenshot uploads.", {
                field: "attachments",
              });
              return;
            }
            if (isUserSuspendedOnBoard(resolved.user, staged.boardId)) {
              failAction("account_suspended", "This account is suspended on this board.", {
                field: "attachments",
              });
              return;
            }
            if (staged.status !== "pending_upload" || staged.expiresAt <= fixtureNow()) {
              failAction("conflict", "This screenshot upload expired or was already processed.", {
                field: "attachments",
              });
              return;
            }
            const rawBlob = storageBlobs.get(arg.data.rawStorageId);
            if (!rawBlob) {
              staged.status = "discarded";
              failAction("invalid_image", "Uploaded screenshot bytes could not be found.", {
                field: "file",
              });
              return;
            }
            void sanitizeUploadedImageBytes(rawBlob.bytes, arg.data.claimedContentType)
              .then((sanitized) => {
                storageBlobs.delete(arg.data.rawStorageId);
                storageSeq += 1;
                const sanitizedStorageId = `storage_${storageSeq}`;
                storageBlobs.set(sanitizedStorageId, {
                  bytes: sanitized.bytes,
                  contentType: sanitized.contentType,
                });
                const altText =
                  arg.data.altText !== undefined
                    ? validateAttachmentAltText(arg.data.altText)
                    : staged.altText;
                staged.status = "ready";
                delete staged.rawStorageId;
                staged.sanitizedStorageId = sanitizedStorageId;
                staged.contentType = sanitized.contentType;
                staged.width = sanitized.width;
                staged.height = sanitized.height;
                staged.sizeBytes = sanitized.sizeBytes;
                staged.sha256 = sanitized.sha256;
                staged.altText = altText;
                sendWsText(socket, {
                  type: "ActionResponse",
                  requestId: actionRequestId,
                  success: true,
                  result: {
                    id: staged.id,
                    filename: staged.filename,
                    altText,
                    contentType: sanitized.contentType,
                    width: sanitized.width,
                    height: sanitized.height,
                    sizeBytes: sanitized.sizeBytes,
                    expiresAt: staged.expiresAt,
                    previewUrl: stagedAttachmentDeliveryPath(staged.id),
                  },
                  logLines: [],
                });
              })
              .catch((error: unknown) => {
                staged.status = "discarded";
                storageBlobs.delete(arg.data.rawStorageId);
                const parsedErr = parseFixtureError(error, "Invalid screenshot image.");
                failAction(
                  parsedErr.code,
                  parsedErr.message,
                  parsedErr.field ? { field: parsedErr.field } : {},
                );
              });
            return;
          }

          failAction("not_found", `Unknown action ${message.udfPath ?? ""}`);
          return;
        }

        if (message.type === "ModifyQuerySet") {
          const baseVersion = message.baseVersion ?? session.querySetVersion;
          const newVersion = message.newVersion ?? baseVersion + 1;
          const apply = () => {
            if (outage || socket.destroyed) return;
            const startVersion = {
              querySet: session.querySetVersion,
              ts: u64Base64(session.ts),
              identity: session.identity,
            };
            session.querySetVersion = newVersion;
            session.ts += 1;
            const modifications: unknown[] = [];
            for (const mod of message.modifications ?? []) {
              if (mod.type === "Remove") {
                session.queries.delete(mod.queryId);
                modifications.push({ type: "QueryRemoved", queryId: mod.queryId });
              } else if (mod.type === "Add" && mod.udfPath) {
                const args = mod.args ?? [{}];
                session.queries.set(mod.queryId, { udfPath: mod.udfPath, args });
                const result = evaluateQuery(mod.udfPath, args, session);
                modifications.push(
                  result.ok
                    ? {
                        type: "QueryUpdated",
                        queryId: mod.queryId,
                        value: result.value,
                        logLines: [],
                      }
                    : {
                        type: "QueryFailed",
                        queryId: mod.queryId,
                        errorMessage: result.errorMessage,
                        ...("errorData" in result && result.errorData
                          ? { errorData: result.errorData }
                          : {}),
                        logLines: [],
                      },
                );
              }
            }
            sendWsText(socket, {
              type: "Transition",
              startVersion,
              endVersion: {
                querySet: session.querySetVersion,
                ts: u64Base64(session.ts),
                identity: session.identity,
              },
              modifications,
            });
          };
          if (held) session.pendingResponses.push(apply);
          else apply();
        }
      },
      () => {
        sessions.delete(session);
      },
    );
  });

  const convexPort = await listenLoopback(convexServer);
  const convexUrl = `http://127.0.0.1:${convexPort}`;

  const rawIndexHtml = readFileSync(join(distDir, "index.html"), "utf8");
  const configuredIndexHtml = rawIndexHtml.replace(
    "</head>",
    `  <meta name="kanvil-community-convex-url" content="${convexUrl}" />\n  </head>`,
  );

  const staticServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/unconfigured" || pathname === "/unconfigured/") {
      res.writeHead(200, { "Content-Type": mimeTypes[".html"] });
      res.end(rawIndexHtml);
      return;
    }
    const candidate = resolve(distDir, pathname.replace(/^\/+/, ""));
    if (candidate.startsWith(`${distDir}${sep}`) && pathname !== "/") {
      try {
        if (statSync(candidate).isFile()) {
          res.writeHead(200, {
            "Content-Type": mimeTypes[extname(candidate)] ?? "application/octet-stream",
          });
          res.end(readFileSync(candidate));
          return;
        }
      } catch {
        /* Fall back to SPA index.html. */
      }
    }
    if (pathname.startsWith("/assets/")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": mimeTypes[".html"],
      "Cache-Control": "no-cache",
    });
    res.end(configuredIndexHtml);
  });

  const staticPort = await listenLoopback(staticServer);
  const publicHost = options.host ?? "127.0.0.1";
  staticOrigin = `http://${publicHost}:${staticPort}`;

  return {
    url: `${staticOrigin}/`,
    unconfiguredUrl: `${staticOrigin}/unconfigured`,
    convexUrl,
    hold() {
      held = true;
    },
    release() {
      held = false;
      for (const session of sessions) {
        const queued = session.pendingResponses.splice(0);
        for (const run of queued) run();
      }
    },
    setOutage(down: boolean) {
      outage = down;
      if (down) {
        for (const session of sessions) {
          closeWs(session.socket);
        }
        sessions.clear();
      }
    },
    setBoardName(slug: string, name: string) {
      boards = boards.map((board) =>
        board.slug === slug ? { ...board, name, version: board.version + 1 } : board,
      );
      persistState();
      if (!outage && !held) pushAllSessions();
    },
    setBoardSubmissionsEnabled(slug: string, enabled: boolean) {
      boards = boards.map((board) =>
        board.slug === slug
          ? { ...board, submissionsEnabled: enabled, version: board.version + 1 }
          : board,
      );
      persistState();
      if (!outage && !held) pushAllSessions();
    },
    setBoardVotingMode(slug: string, mode: BoardVotingMode) {
      const target = boards.find((board) => board.slug === slug);
      if (target) {
        const prevMode = target.votingMode;
        target.votingMode = mode;
        target.votingEnabled = mode !== "disabled";
        applyBoardVotingPolicyTransition(target, prevMode, mode);
        target.version += 1;
      }
      persistState();
      if (!outage && !held) pushAllSessions();
    },
    advanceClock(ms: number) {
      clockOffsetMs += ms;
      expireFixtureTrendingVotes(fixtureNow());
      if (!outage && !held) pushAllSessions();
    },
    setBoardDiscussionsEnabled(slug: string, enabled: boolean) {
      boards = boards.map((board) =>
        board.slug === slug
          ? { ...board, discussionsEnabled: enabled, version: board.version + 1 }
          : board,
      );
      persistState();
      if (!outage && !held) pushAllSessions();
    },
    seedComment(input: {
      boardSlug: string;
      itemSlug: string;
      id?: string;
      authorName: string;
      authorUserId?: string;
      staticTeam?: boolean;
      body: string;
      visibility?: FeedbackVisibility;
      createdAt?: number;
    }) {
      const board = boards.find((b) => b.slug === input.boardSlug);
      const item = items.find(
        (i) => i.projectSlug === input.boardSlug && i.slug === input.itemSlug,
      );
      if (!board || !item) {
        throw new Error(`Missing board/item ${input.boardSlug}/${input.itemSlug}`);
      }
      commentSeq += 1;
      const createdAt = input.createdAt ?? Date.now();
      const visibility = input.visibility ?? "public";
      const record: FixtureComment = {
        id: input.id ?? `seed_cmt_${commentSeq}`,
        boardId: board.id,
        feedbackItemId: item.id,
        ...(input.authorUserId ? { authorUserId: input.authorUserId } : {}),
        authorName: input.authorName,
        ...(input.staticTeam ? { staticTeam: true } : {}),
        body: input.body,
        visibility,
        version: 1,
        createdAt,
        updatedAt: createdAt,
      };
      fixtureComments.push(record);
      if (visibility === "public") {
        item.commentCount += 1;
      }
      if (!outage && !held) pushAllSessions();
      return {
        id: record.id,
        boardId: record.boardId,
        feedbackItemId: record.feedbackItemId,
        authorName: record.authorName,
        ...(record.staticTeam ? { authorRole: "team" as const } : {}),
        body: record.body,
        visibility: record.visibility,
        withdrawn: false,
        version: record.version,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        canEdit: false,
        canWithdraw: false,
      };
    },
    editCommentExternally(commentId: string, body: string) {
      const target = fixtureComments.find((c) => c.id === commentId);
      if (!target) throw new Error(`Missing comment ${commentId}`);
      const now = Date.now();
      target.body = body;
      target.version += 1;
      target.updatedAt = now;
      target.editedAt = now;
      if (!outage && !held) pushAllSessions();
    },
    setNextCommentError(error: { code: string; message: string } | null) {
      nextCommentError = error;
    },
    setItemVisibility(boardSlug: string, itemSlug: string, visibility: FeedbackVisibility) {
      const target = items.find(
        (candidate) => candidate.projectSlug === boardSlug && candidate.slug === itemSlug,
      );
      if (target) {
        target.visibility = visibility;
        if (visibility === "removed") {
          for (const [attId, att] of fixtureAttachments.entries()) {
            if (att.feedbackItemId === target.id) {
              fixtureAttachments.delete(attId);
              reclaimFixtureStorageIfUnreferenced(att.storageId);
            }
          }
        }
        if (!outage && !held) pushAllSessions();
      }
    },
    failNextUploadOnce() {
      failNextUpload = true;
    },
    getStorageBlobCount() {
      return storageBlobs.size;
    },
    grantBoardMaintainerLive(boardSlug: string, handle: string) {
      const board = boards.find((candidate) => candidate.slug === boardSlug);
      const user = findUserByHandle(handle);
      if (board && user) {
        const boardMap = boardGrants.get(board.id) ?? new Map<string, number>();
        boardMap.set(user.id, Date.now());
        boardGrants.set(board.id, boardMap);
        persistState();
        if (!outage && !held) pushAllSessions();
      }
    },
    seedFeedbackItem(input: {
      boardSlug: string;
      slug?: string;
      title: string;
      summary: string;
      kind: FeedbackKind;
      status?: FeedbackStatus;
      category: string;
      visibility?: FeedbackVisibility;
      authorName?: string;
      createdAt?: number;
      upvotes?: number;
      downvotes?: number;
      trendingUpvotes?: number;
      trendingDownvotes?: number;
    }) {
      const target = boards.find((candidate) => candidate.slug === input.boardSlug);
      itemSeq += 1;
      const createdAt = input.createdAt ?? fixtureNow();
      const upvotes = input.upvotes ?? 1;
      const downvotes = input.downvotes ?? 0;
      const trendingUpvotes = input.trendingUpvotes ?? 0;
      const trendingDownvotes = input.trendingDownvotes ?? 0;
      const mode: BoardVotingMode = target?.votingMode ?? "positive";
      const netScore = computeNetScoreForPolicy(upvotes, downvotes, mode, input.kind);
      const trendingScore = computeNetScoreForPolicy(
        trendingUpvotes,
        trendingDownvotes,
        mode,
        input.kind,
      );
      const item: FixtureItem = {
        id: `seed_item_${itemSeq}`,
        ...(target ? { boardId: target.id } : {}),
        projectSlug: input.boardSlug,
        slug: input.slug ?? slugifyFeedbackTitle(input.title, `s${itemSeq}`),
        title: input.title,
        summary: input.summary,
        kind: input.kind,
        status: input.status ?? "under_review",
        category: input.category,
        visibility: input.visibility ?? "public",
        version: 1,
        votes: netScore,
        upvotes,
        downvotes,
        affectedCount: input.kind === "bug" ? upvotes : 0,
        netScore,
        trendingUpvotes,
        trendingDownvotes,
        trendingScore,
        viewerVote: null,
        commentCount: 0,
        authorName: input.authorName ?? "Seed Author",
        createdAt,
        updatedAt: createdAt,
        comments: [],
      };
      items.push(item);
      if (!outage && !held) pushAllSessions();
      return item;
    },
    getBoardItems(boardSlug: string) {
      return items.filter((item) => item.projectSlug === boardSlug);
    },
    setNextOAuthOutcome(outcome: ScriptedOAuthOutcome) {
      nextOAuthOutcome = outcome;
    },
    getEmailLinks() {
      return emailLinks;
    },
    getNotificationEmails() {
      return capturedNotificationEmails;
    },
    setFailNextNotificationMail(fail: boolean) {
      failNextNotificationMail = fail;
    },
    seedExpiredUnsubscribeToken(input: {
      email: string;
      scope: NotificationUnsubscribeScope;
      boardSlug?: string;
      itemSlug?: string;
    }) {
      const user = findUserByEmail(input.email);
      if (!user) throw new Error(`Unknown fixture user ${input.email}`);
      const board = input.boardSlug ? boards.find((b) => b.slug === input.boardSlug) : undefined;
      const item =
        board && input.itemSlug
          ? items.find((i) => i.projectSlug === board.slug && i.slug === input.itemSlug)
          : undefined;
      const token = randomBytes(24).toString("hex");
      fixtureUnsubscribeTokens.set(token, {
        authUserId: user.id,
        scope: input.scope,
        ...(board ? { boardId: board.id } : {}),
        ...(item ? { feedbackItemId: item.id } : {}),
        expiresAt: Date.now() - 60_000,
      });
      return token;
    },
    issueBootstrapToken() {
      bootstrapToken = `boot_${randomBytes(16).toString("hex")}`;
      recordAudit({
        action: "bootstrap_token.issue",
        summary: "Operator issued a one-use owner bootstrap token",
      });
      persistState();
      if (!outage && !held) pushAllSessions();
      return bootstrapToken;
    },
    seedParticipant(input: { email: string; displayName: string }) {
      userSeq += 1;
      const user: FixtureUser = {
        id: `user_${userSeq}`,
        handle: `p_${userSeq.toString(16).padStart(8, "0")}`,
        email: input.email.trim().toLowerCase(),
        displayName: input.displayName,
        emailLinkEnabled: true,
        suspended: false,
        linkedProviders: [],
      };
      usersById.set(user.id, user);
      persistState();
      if (!outage && !held) pushAllSessions();
      return { id: user.id, handle: user.handle };
    },
    revokeBoardMaintainerLive(boardSlug: string, handle: string) {
      const board = boards.find((candidate) => candidate.slug === boardSlug);
      const user = findUserByHandle(handle);
      if (board && user) {
        boardGrants.get(board.id)?.delete(user.id);
        recordAudit({
          action: "board_grant.revoke",
          targetHandle: user.handle,
          targetDisplayName: user.displayName,
          boardId: board.id,
          boardSlug: board.slug,
          boardName: board.name,
          summary: `Revoked maintainer access on ${board.name} from ${user.displayName}`,
        });
        persistState();
        if (!outage && !held) pushAllSessions();
      }
    },
    exportSnapshot(outputPath: string) {
      writeFileSync(outputPath, serializeState(), { mode: 0o600 });
      chmodSync(outputPath, 0o600);
    },
    importSnapshot(inputPath: string) {
      applySerializedState(readFileSync(inputPath, "utf8"));
      persistState();
      if (!outage && !held) pushAllSessions();
    },
    async close() {
      persistState();
      for (const session of sessions) {
        session.socket.destroy();
      }
      sessions.clear();
      await Promise.all([closeServer(staticServer), closeServer(convexServer)]);
    },
  };
}
