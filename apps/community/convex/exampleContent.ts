import { v } from "convex/values";

export const feedbackKinds = ["bug", "feature", "suggestion"] as const;
export type FeedbackKind = (typeof feedbackKinds)[number];

export const boardVotingModes = ["up_down", "positive", "disabled"] as const;
export type BoardVotingMode = (typeof boardVotingModes)[number];

export const boardVotingModeValidator = v.union(
  v.literal("up_down"),
  v.literal("positive"),
  v.literal("disabled"),
);

export const voteDirections = ["up", "down"] as const;
export type VoteDirection = (typeof voteDirections)[number];

export const voteDirectionValidator = v.union(v.literal("up"), v.literal("down"));

export type ViewerVote = VoteDirection | null;
export const viewerVoteValidator = v.union(v.literal("up"), v.literal("down"), v.null());

export const feedbackSorts = ["recent", "top", "trending"] as const;
export type FeedbackSort = (typeof feedbackSorts)[number];

export const feedbackSortValidator = v.union(
  v.literal("recent"),
  v.literal("top"),
  v.literal("trending"),
);

export const feedbackKindValidator = v.union(
  v.literal("bug"),
  v.literal("feature"),
  v.literal("suggestion"),
);

export const feedbackVisibilities = ["public", "hidden", "removed"] as const;
export type FeedbackVisibility = (typeof feedbackVisibilities)[number];

export const feedbackVisibilityValidator = v.union(
  v.literal("public"),
  v.literal("hidden"),
  v.literal("removed"),
);

export const moderationTargetKinds = ["submission", "comment"] as const;
export type ModerationTargetKind = (typeof moderationTargetKinds)[number];

export const moderationTargetKindValidator = v.union(v.literal("submission"), v.literal("comment"));

export const moderationQueueSources = ["report", "suspected_spam"] as const;
export type ModerationQueueSource = (typeof moderationQueueSources)[number];

export const moderationQueueSourceValidator = v.union(
  v.literal("report"),
  v.literal("suspected_spam"),
);

export const moderationQueueFilterTypes = [
  "submission",
  "comment",
  "report",
  "suspected_spam",
] as const;
export type ModerationQueueFilterType = (typeof moderationQueueFilterTypes)[number];

export const moderationDispositions = ["open", "dismissed", "actioned"] as const;
export type ModerationDisposition = (typeof moderationDispositions)[number];

export const moderationDispositionValidator = v.union(
  v.literal("open"),
  v.literal("dismissed"),
  v.literal("actioned"),
);

export const moderationOutcomes = [
  "dismissed",
  "content_hidden",
  "content_restored",
  "discussion_locked",
  "discussion_unlocked",
  "participant_suspended",
  "participant_reinstated",
] as const;
export type ModerationOutcome = (typeof moderationOutcomes)[number];

export const moderationOutcomeValidator = v.union(
  v.literal("dismissed"),
  v.literal("content_hidden"),
  v.literal("content_restored"),
  v.literal("discussion_locked"),
  v.literal("discussion_unlocked"),
  v.literal("participant_suspended"),
  v.literal("participant_reinstated"),
);

export const reportReasonCategories = [
  "spam",
  "harassment",
  "off_topic",
  "inappropriate",
  "other",
] as const;
export type ReportReasonCategory = (typeof reportReasonCategories)[number];

export const reportReasonCategoryValidator = v.union(
  v.literal("spam"),
  v.literal("harassment"),
  v.literal("off_topic"),
  v.literal("inappropriate"),
  v.literal("other"),
);

export const feedbackStatusValidator = v.union(
  v.literal("under_review"),
  v.literal("planned"),
  v.literal("in_progress"),
  v.literal("shipped"),
);

export type FeedbackStatus = "under_review" | "planned" | "in_progress" | "shipped";

export const attachmentContentTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export type AttachmentContentType = (typeof attachmentContentTypes)[number];

export const attachmentContentTypeValidator = v.union(
  v.literal("image/png"),
  v.literal("image/jpeg"),
  v.literal("image/webp"),
);

export const attachmentParentKinds = ["submission", "comment"] as const;
export type AttachmentParentKind = (typeof attachmentParentKinds)[number];

export const attachmentParentKindValidator = v.union(v.literal("submission"), v.literal("comment"));

export const notificationEventKinds = [
  "comment_created",
  "status_changed",
  "release_published",
] as const;
export type NotificationEventKind = (typeof notificationEventKinds)[number];

export const notificationEventKindValidator = v.union(
  v.literal("comment_created"),
  v.literal("status_changed"),
  v.literal("release_published"),
);

export const notificationDeliveryStatuses = [
  "queued",
  "sending",
  "sent",
  "retry_scheduled",
  "failed",
  "suppressed",
] as const;
export type NotificationDeliveryStatus = (typeof notificationDeliveryStatuses)[number];

export const notificationDeliveryStatusValidator = v.union(
  v.literal("queued"),
  v.literal("sending"),
  v.literal("sent"),
  v.literal("retry_scheduled"),
  v.literal("failed"),
  v.literal("suppressed"),
);

export const notificationUnsubscribeScopes = ["request", "all_activity"] as const;
export type NotificationUnsubscribeScope = (typeof notificationUnsubscribeScopes)[number];

export const notificationUnsubscribeScopeValidator = v.union(
  v.literal("request"),
  v.literal("all_activity"),
);

export const notificationSuppressionReasons = [
  "unsubscribed",
  "preferences_disabled",
  "self_action",
  "account_suspended",
  "board_suspended",
  "content_unavailable",
  "email_unverified",
  "missing_email",
] as const;
export type NotificationSuppressionReason = (typeof notificationSuppressionReasons)[number];

export const notificationSuppressionReasonValidator = v.union(
  v.literal("unsubscribed"),
  v.literal("preferences_disabled"),
  v.literal("self_action"),
  v.literal("account_suspended"),
  v.literal("board_suspended"),
  v.literal("content_unavailable"),
  v.literal("email_unverified"),
  v.literal("missing_email"),
);

export const publicAttachmentValidator = v.object({
  id: v.string(),
  filename: v.string(),
  altText: v.string(),
  contentType: attachmentContentTypeValidator,
  width: v.number(),
  height: v.number(),
  sizeBytes: v.number(),
  url: v.string(),
  createdAt: v.number(),
});

export interface PublicAttachment {
  readonly id: string;
  readonly filename: string;
  readonly altText: string;
  readonly contentType: AttachmentContentType;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly url: string;
  readonly createdAt: number;
}

export const feedbackCommentValidator = v.object({
  id: v.string(),
  authorName: v.string(),
  authorRole: v.optional(v.literal("team")),
  body: v.string(),
  createdAt: v.number(),
  attachments: v.optional(v.array(publicAttachmentValidator)),
});

export interface FeedbackComment {
  id: string;
  authorName: string;
  authorRole?: "team";
  body: string;
  createdAt: number;
  attachments?: PublicAttachment[];
}

export const boardValidator = v.object({
  slug: v.string(),
  name: v.string(),
  summary: v.string(),
  brandMarkUrl: v.optional(v.string()),
  accentColor: v.optional(v.string()),
  categories: v.optional(v.array(v.string())),
  votingMode: v.optional(boardVotingModeValidator),
  publishedItemCount: v.optional(v.number()),
});

export interface PortalBoard {
  slug: string;
  name: string;
  summary: string;
  brandMarkUrl?: string;
  accentColor?: string;
  categories?: string[];
  votingMode?: BoardVotingMode;
  publishedItemCount?: number;
}

export const feedbackItemValidator = v.object({
  id: v.string(),
  boardId: v.optional(v.string()),
  projectSlug: v.string(),
  slug: v.string(),
  title: v.string(),
  summary: v.string(),
  kind: feedbackKindValidator,
  status: feedbackStatusValidator,
  category: v.string(),
  visibility: feedbackVisibilityValidator,
  discussionLocked: v.optional(v.boolean()),
  version: v.number(),
  votes: v.number(),
  upvotes: v.number(),
  downvotes: v.number(),
  affectedCount: v.number(),
  netScore: v.number(),
  trendingScore: v.number(),
  viewerVote: viewerVoteValidator,
  commentCount: v.number(),
  authorName: v.string(),
  createdAt: v.number(),
  updatedAt: v.number(),
  releaseTag: v.optional(v.string()),
  redirectedFromSlug: v.optional(v.string()),
  mergedSourceCount: v.optional(v.number()),
  mergeInProgress: v.optional(v.boolean()),
  attachments: v.optional(v.array(publicAttachmentValidator)),
  comments: v.array(feedbackCommentValidator),
});

export interface FeedbackItem {
  id: string;
  boardId?: string;
  projectSlug: string;
  slug: string;
  title: string;
  summary: string;
  kind: FeedbackKind;
  status: FeedbackStatus;
  category: string;
  visibility: FeedbackVisibility;
  discussionLocked?: boolean;
  version: number;
  votes: number;
  upvotes: number;
  downvotes: number;
  affectedCount: number;
  netScore: number;
  trendingScore: number;
  viewerVote: ViewerVote;
  commentCount: number;
  authorName: string;
  createdAt: number;
  updatedAt: number;
  releaseTag?: string;
  redirectedFromSlug?: string;
  mergedSourceCount?: number;
  mergeInProgress?: boolean;
  attachments?: PublicAttachment[];
  comments: readonly FeedbackComment[];
}

export const similarFeedbackItemValidator = v.object({
  id: v.string(),
  projectSlug: v.string(),
  slug: v.string(),
  title: v.string(),
  kind: feedbackKindValidator,
  status: feedbackStatusValidator,
  category: v.string(),
  votes: v.number(),
  affectedCount: v.number(),
  netScore: v.number(),
  trendingScore: v.number(),
  commentCount: v.number(),
  authorName: v.string(),
  createdAt: v.number(),
  updatedAt: v.number(),
});

export interface SimilarFeedbackItem {
  id: string;
  projectSlug: string;
  slug: string;
  title: string;
  kind: FeedbackKind;
  status: FeedbackStatus;
  category: string;
  votes: number;
  affectedCount: number;
  netScore: number;
  trendingScore: number;
  commentCount: number;
  authorName: string;
  createdAt: number;
  updatedAt: number;
}

const referenceTime = Date.UTC(2026, 11, 16, 18, 0, 0);
const hour = 3_600_000;
const day = 86_400_000;

export const exampleBoards: readonly PortalBoard[] = [
  {
    slug: "xenon",
    name: "Xenon",
    summary: "Fast, keyboard-first desktop and mobile web browser.",
    accentColor: "#6366f1",
    categories: ["Sync", "Navigation", "Reading", "Profiles", "Performance", "Security"],
  },
  {
    slug: "talaria",
    name: "Talaria",
    summary: "Dual-screen iOS workspace and reader companion.",
    accentColor: "#0d9488",
    categories: ["Layout", "Offline", "Accessibility"],
  },
  {
    slug: "kanvil",
    name: "Kanvil",
    summary: "Self-hosted issue tracking for teams and coding agents.",
    accentColor: "#d97706",
    categories: ["Navigation", "Workflow", "Realtime"],
  },
];

export const exampleFeedbackItems: readonly FeedbackItem[] = [
  {
    id: "example:xenon:vertical-tab-groups-sync",
    projectSlug: "xenon",
    slug: "vertical-tab-groups-sync",
    title: "Sync vertical tab groups across devices",
    summary:
      "Keep pinned workspaces, collapsed tab groups, and custom sidebar order in sync across desktop and mobile without losing active tab positions.",
    kind: "feature",
    status: "in_progress",
    category: "Sync",
    visibility: "public",
    version: 1,
    votes: 84,
    upvotes: 84,
    downvotes: 0,
    affectedCount: 0,
    netScore: 84,
    trendingScore: 28,
    viewerVote: null,
    commentCount: 3,
    authorName: "Elena Vance",
    createdAt: referenceTime - 2 * day,
    updatedAt: referenceTime - 2 * day,
    comments: [
      {
        id: "c-vtg-1",
        authorName: "Marcus Chen",
        body: "Collapsed state per device is the main thing I need. Keeping the same groups while letting mobile stay compact would make switching painless.",
        createdAt: referenceTime - 2 * day + 4 * hour,
      },
      {
        id: "c-vtg-2",
        authorName: "Claire Morales",
        authorRole: "team",
        body: "We are syncing group membership, titles, colors, and sidebar order through the encrypted sync log now. Collapsed state stays local to each device so phone and desktop layouts do not fight each other.",
        createdAt: referenceTime - day - 6 * hour,
      },
      {
        id: "c-vtg-3",
        authorName: "Elena Vance",
        body: "Keeping collapsed state local per device is exactly the right call. Looking forward to testing it in the next nightly.",
        createdAt: referenceTime - day + 2 * hour,
      },
    ],
  },
  {
    id: "example:xenon:keyboard-split-view-resize",
    projectSlug: "xenon",
    slug: "keyboard-split-view-resize",
    title: "Resize split-view panes from the keyboard",
    summary:
      "Add keyboard shortcuts to step pane ratios, equalize columns, and swap active panes without reaching for the pointer.",
    kind: "feature",
    status: "planned",
    category: "Navigation",
    visibility: "public",
    version: 1,
    votes: 61,
    upvotes: 61,
    downvotes: 0,
    affectedCount: 0,
    netScore: 61,
    trendingScore: 19,
    viewerVote: null,
    commentCount: 2,
    authorName: "Devon Patel",
    createdAt: referenceTime - 5 * day,
    updatedAt: referenceTime - 5 * day,
    comments: [
      {
        id: "c-ksr-1",
        authorName: "Owen Gallagher",
        body: "Option+Shift+Left/Right to nudge by 5% and Option+Shift+0 to equalize would match how terminal multiplexers feel.",
        createdAt: referenceTime - 4 * day - 8 * hour,
      },
      {
        id: "c-ksr-2",
        authorName: "Claire Morales",
        authorRole: "team",
        body: "Scheduled for the next navigation pass. We will expose step-resize, equalize, and swap commands in the command bar as well so shortcuts can be rebound.",
        createdAt: referenceTime - 3 * day,
      },
    ],
  },
  {
    id: "example:xenon:per-site-reader-typography",
    projectSlug: "xenon",
    slug: "per-site-reader-typography",
    title: "Remember reader mode font and width per domain",
    summary:
      "Save preferred typeface, line height, and reading column width automatically for documentation and long-form articles.",
    kind: "suggestion",
    status: "under_review",
    category: "Reading",
    visibility: "public",
    version: 1,
    votes: 43,
    upvotes: 43,
    downvotes: 0,
    affectedCount: 0,
    netScore: 43,
    trendingScore: 11,
    viewerVote: null,
    commentCount: 2,
    authorName: "Nadia Okafor",
    createdAt: referenceTime - 7 * day,
    updatedAt: referenceTime - 7 * day,
    comments: [
      {
        id: "c-psr-1",
        authorName: "Samira Haddad",
        body: "Technical docs read much better wider with monospace code blocks, while essays feel better narrow and serif. Per-domain overrides would save a lot of toggling.",
        createdAt: referenceTime - 6 * day,
      },
      {
        id: "c-psr-2",
        authorName: "Nadia Okafor",
        body: "A small reset option back to the global default inside the reader popover would keep per-domain rules easy to manage.",
        createdAt: referenceTime - 5 * day - 5 * hour,
      },
    ],
  },
  {
    id: "example:xenon:container-profile-switcher",
    projectSlug: "xenon",
    slug: "container-profile-switcher",
    title: "Quick-switch workspace profiles from the command bar",
    summary:
      "Jump between work, personal, and test profiles with isolated cookies, extensions, and history in two keystrokes.",
    kind: "feature",
    status: "in_progress",
    category: "Profiles",
    visibility: "public",
    version: 1,
    votes: 52,
    upvotes: 52,
    downvotes: 0,
    affectedCount: 0,
    netScore: 52,
    trendingScore: 9,
    viewerVote: null,
    commentCount: 2,
    authorName: "Hannah Lindqvist",
    createdAt: referenceTime - 9 * day,
    updatedAt: referenceTime - 9 * day,
    comments: [
      {
        id: "c-cps-1",
        authorName: "Tariq Al-Mansoor",
        body: "Opening the current URL directly in another profile from the same command bar action would also be huge for staging vs production logins.",
        createdAt: referenceTime - 8 * day,
      },
      {
        id: "c-cps-2",
        authorName: "Claire Morales",
        authorRole: "team",
        body: "Profile switching is wired into Cmd+K on nightly. We are adding an 'Open current tab in profile' secondary action before shipping.",
        createdAt: referenceTime - 6 * day - 3 * hour,
      },
    ],
  },
  {
    id: "example:xenon:hardware-accelerated-smooth-scroll",
    projectSlug: "xenon",
    slug: "hardware-accelerated-smooth-scroll",
    title: "Reduce scroll latency on high-refresh displays",
    summary:
      "Match compositor frame pacing on 120Hz panels when scrolling heavy web apps, canvases, and long timelines.",
    kind: "bug",
    status: "shipped",
    category: "Performance",
    visibility: "public",
    version: 1,
    votes: 96,
    upvotes: 96,
    downvotes: 0,
    affectedCount: 96,
    netScore: 96,
    trendingScore: 6,
    viewerVote: null,
    commentCount: 2,
    authorName: "Alex Mercer",
    createdAt: referenceTime - 14 * day - 4 * hour,
    updatedAt: referenceTime - 14 * day - 4 * hour,
    releaseTag: "v1.4.0",
    comments: [
      {
        id: "c-hss-1",
        authorName: "Claire Morales",
        authorRole: "team",
        body: "Shipped in v1.4.0. Input prediction now locks directly to the display link cadence on 120Hz and ProMotion panels.",
        createdAt: referenceTime - 13 * day,
      },
      {
        id: "c-hss-2",
        authorName: "Alex Mercer",
        body: "Night and day difference on large boards and infinite feeds. Zero dropped frames on my 120Hz monitor now.",
        createdAt: referenceTime - 12 * day - 5 * hour,
      },
    ],
  },
  {
    id: "example:xenon:native-passkey-autofill-bar",
    projectSlug: "xenon",
    slug: "native-passkey-autofill-bar",
    title: "Inline passkey autofill in the command bar",
    summary:
      "Surface saved passkeys and WebAuthn prompts right below the address field with zero modal interruption.",
    kind: "feature",
    status: "shipped",
    category: "Security",
    visibility: "public",
    version: 1,
    votes: 73,
    upvotes: 73,
    downvotes: 0,
    affectedCount: 0,
    netScore: 73,
    trendingScore: 4,
    viewerVote: null,
    commentCount: 2,
    authorName: "Sora Takahashi",
    createdAt: referenceTime - 21 * day,
    updatedAt: referenceTime - 21 * day,
    releaseTag: "v1.3.2",
    comments: [
      {
        id: "c-npb-1",
        authorName: "Claire Morales",
        authorRole: "team",
        body: "Released in v1.3.2 with Touch ID and hardware security key support directly from the inline sheet.",
        createdAt: referenceTime - 20 * day,
      },
      {
        id: "c-npb-2",
        authorName: "Sora Takahashi",
        body: "Works cleanly with both local passkeys and YubiKey prompts. Much smoother than the old centered modal.",
        createdAt: referenceTime - 19 * day - 4 * hour,
      },
    ],
  },
  {
    id: "example:talaria:hinge-aware-split-reader",
    projectSlug: "talaria",
    slug: "hinge-aware-split-reader",
    title: "Snap article and references across the fold hinge",
    summary:
      "Automatically align footnotes, code samples, and linked previews on the secondary screen when unfolded.",
    kind: "feature",
    status: "in_progress",
    category: "Layout",
    visibility: "public",
    version: 1,
    votes: 48,
    upvotes: 48,
    downvotes: 0,
    affectedCount: 0,
    netScore: 48,
    trendingScore: 22,
    viewerVote: null,
    commentCount: 2,
    authorName: "Maya Lin",
    createdAt: referenceTime - 3 * day,
    updatedAt: referenceTime - 3 * day,
    comments: [
      {
        id: "c-hsr-1",
        authorName: "Jonas Berg",
        authorRole: "team",
        body: "Active on the dual-pane branch now. When the device unfolds past 145 degrees, tapped links open on the opposite pane automatically.",
        createdAt: referenceTime - 2 * day - 2 * hour,
      },
      {
        id: "c-hsr-2",
        authorName: "Maya Lin",
        body: "Love that it reacts to the hinge angle instead of forcing a manual split toggle.",
        createdAt: referenceTime - day - 9 * hour,
      },
    ],
  },
  {
    id: "example:talaria:offline-digest-queue",
    projectSlug: "talaria",
    slug: "offline-digest-queue",
    title: "Download saved threads for offline flights",
    summary:
      "Cache full article text, inline images, and highlights locally so reading lists stay readable without signal.",
    kind: "suggestion",
    status: "planned",
    category: "Offline",
    visibility: "public",
    version: 1,
    votes: 37,
    upvotes: 37,
    downvotes: 0,
    affectedCount: 0,
    netScore: 37,
    trendingScore: 10,
    viewerVote: null,
    commentCount: 1,
    authorName: "Lucas Ferreira",
    createdAt: referenceTime - 8 * day,
    updatedAt: referenceTime - 8 * day,
    comments: [
      {
        id: "c-odq-1",
        authorName: "Jonas Berg",
        authorRole: "team",
        body: "Planned alongside the local SQLite cache work so saved reading lists sync automatically on Wi-Fi.",
        createdAt: referenceTime - 6 * day,
      },
    ],
  },
  {
    id: "example:talaria:dynamic-type-scaling",
    projectSlug: "talaria",
    slug: "dynamic-type-scaling",
    title: "Honor system Dynamic Type across both panes",
    summary:
      "Scale body text, metadata rows, and inline citations smoothly with iOS accessibility text sizes.",
    kind: "bug",
    status: "shipped",
    category: "Accessibility",
    visibility: "public",
    version: 1,
    votes: 64,
    upvotes: 64,
    downvotes: 0,
    affectedCount: 64,
    netScore: 64,
    trendingScore: 5,
    viewerVote: null,
    commentCount: 1,
    authorName: "Priya Nair",
    createdAt: referenceTime - 16 * day,
    updatedAt: referenceTime - 16 * day,
    releaseTag: "v0.9.0",
    comments: [
      {
        id: "c-dts-1",
        authorName: "Jonas Berg",
        authorRole: "team",
        body: "Shipped in v0.9.0 across the reader, rail navigation, and compact phone viewports.",
        createdAt: referenceTime - 15 * day,
      },
    ],
  },
  {
    id: "example:kanvil:saved-view-keyboard-jump",
    projectSlug: "kanvil",
    slug: "saved-view-keyboard-jump",
    title: "Jump to saved views from the command palette",
    summary:
      "Index team and personal saved views inside Cmd+K so switching triage filters takes two keystrokes.",
    kind: "feature",
    status: "in_progress",
    category: "Navigation",
    visibility: "public",
    version: 1,
    votes: 57,
    upvotes: 57,
    downvotes: 0,
    affectedCount: 0,
    netScore: 57,
    trendingScore: 25,
    viewerVote: null,
    commentCount: 2,
    authorName: "Kieran Novak",
    createdAt: referenceTime - 4 * day,
    updatedAt: referenceTime - 4 * day,
    comments: [
      {
        id: "c-svk-1",
        authorName: "Avery Brooks",
        authorRole: "team",
        body: "In progress now. Saved views will appear under their own group in Cmd+K with their project badge.",
        createdAt: referenceTime - 3 * day - 4 * hour,
      },
      {
        id: "c-svk-2",
        authorName: "Kieran Novak",
        body: "Having the project badge right in the palette row will make shared view names like 'Triage' unambiguous.",
        createdAt: referenceTime - 2 * day,
      },
    ],
  },
  {
    id: "example:kanvil:batch-scope-picker",
    projectSlug: "kanvil",
    slug: "batch-scope-picker",
    title: "Bulk-assign scopes from the selection toolbar",
    summary:
      "Add or remove project scopes across all selected tickets without opening each ticket individually.",
    kind: "suggestion",
    status: "under_review",
    category: "Workflow",
    visibility: "public",
    version: 1,
    votes: 31,
    upvotes: 31,
    downvotes: 0,
    affectedCount: 0,
    netScore: 31,
    trendingScore: 8,
    viewerVote: null,
    commentCount: 1,
    authorName: "Hana Sato",
    createdAt: referenceTime - 10 * day,
    updatedAt: referenceTime - 10 * day,
    comments: [
      {
        id: "c-bsp-1",
        authorName: "Hana Sato",
        body: "Re-triaging an epic after splitting backend and web scopes currently takes a lot of clicks; a bulk toggle in the floating toolbar would cover it.",
        createdAt: referenceTime - 9 * day - 6 * hour,
      },
    ],
  },
  {
    id: "example:kanvil:realtime-claim-badges",
    projectSlug: "kanvil",
    slug: "realtime-claim-badges",
    title: "Show active worker claims live on ticket rows",
    summary:
      "Display live worker claim state and expiry directly on the ticket list so teammates avoid duplicate work.",
    kind: "feature",
    status: "shipped",
    category: "Realtime",
    visibility: "public",
    version: 1,
    votes: 69,
    upvotes: 69,
    downvotes: 0,
    affectedCount: 0,
    netScore: 69,
    trendingScore: 3,
    viewerVote: null,
    commentCount: 1,
    authorName: "Tessa Kowalski",
    createdAt: referenceTime - 18 * day,
    updatedAt: referenceTime - 18 * day,
    releaseTag: "v0.4.0",
    comments: [
      {
        id: "c-rcb-1",
        authorName: "Avery Brooks",
        authorRole: "team",
        body: "Shipped in v0.4.0 via the ordered SSE feed with immediate cache reconciliation.",
        createdAt: referenceTime - 17 * day,
      },
    ],
  },
];
