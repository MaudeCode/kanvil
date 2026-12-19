import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Bell,
  BellRing,
  Check,
  Eye,
  EyeOff,
  Flag,
  GitMerge,
  Inbox,
  Link2,
  Lock,
  MessageSquare,
  Pencil,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { formatDate, formatNumber, formatRelativeTime, t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@kanvil/ui/dialog";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@kanvil/ui/empty";
import { IconButton } from "@kanvil/ui/icon-button";
import { PublicMarkdown } from "@kanvil/ui/public-markdown";
import { Separator } from "@kanvil/ui/separator";
import { Spinner } from "@kanvil/ui/spinner";
import { Textarea } from "@kanvil/ui/textarea";
import type { PublicComment } from "../../convex/comments.ts";
import type {
  BoardVotingMode,
  FeedbackComment,
  FeedbackItem,
  ModerationTargetKind,
  PortalBoard,
  ReportReasonCategory,
  ViewerVote,
} from "../../convex/exampleContent.ts";
import type { DirectContentModerationAction } from "../../convex/moderation.ts";
import { COMMUNITY_ATTACHMENT_LIMITS, COMMUNITY_INPUT_LIMITS } from "../../convex/policy.ts";
import {
  extractReadyAttachmentBindings,
  revokeAttachmentPreviewUrls,
  type AttachmentUploadController,
  type StagedAttachmentDraft,
} from "../lib/attachments.ts";
import { extractCommunityError, formatCommunityError } from "../lib/auth-client.ts";
import { boardPath, commentAnchorId, commentPath, itemPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { useToast } from "../lib/toast.tsx";
import type { PortalViewer } from "./auth-dialog.tsx";
import {
  ModerationReasonDialog,
  ReportAbuseDialog,
  type ModerationActionRequest,
  type ReportTarget,
} from "./moderation-dialogs.tsx";
import { ScreenshotGallery } from "./screenshot-gallery.tsx";
import { ScreenshotUploader } from "./screenshot-uploader.tsx";
import { AuthorMark, KindBadge, StatusPill, VotePill } from "./status-badge.tsx";

export interface DiscussionController {
  readonly loading: boolean;
  readonly comments: readonly PublicComment[];
  readonly commentCount: number;
  readonly discussionsEnabled: boolean;
  readonly discussionLocked: boolean;
  readonly canComment: boolean;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: () => Promise<void>;
  readonly hasNewer: boolean;
  readonly loadingNewer: boolean;
  readonly onLoadNewer: () => Promise<void>;
  readonly onJumpToLatest: () => void;
  readonly onCreateComment: (input: {
    body: string;
    requestId: string;
    attachments?: readonly { readonly stagedUploadId: string; readonly altText?: string }[];
  }) => Promise<PublicComment>;
  readonly onEditComment: (input: {
    commentId: string;
    body: string;
    expectedVersion: number;
  }) => Promise<PublicComment>;
  readonly onWithdrawComment: (input: {
    commentId: string;
    expectedVersion: number;
  }) => Promise<void>;
}

function createCommentRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `cmt-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function toStaticPublicComment(comment: FeedbackComment, item: FeedbackItem): PublicComment {
  return {
    id: comment.id,
    boardId: item.boardId ?? item.projectSlug,
    feedbackItemId: item.id,
    authorName: comment.authorName,
    ...(comment.authorRole ? { authorRole: comment.authorRole } : {}),
    body: comment.body,
    visibility: "public",
    withdrawn: false,
    version: 1,
    createdAt: comment.createdAt,
    updatedAt: comment.createdAt,
    ...(comment.attachments && comment.attachments.length > 0
      ? { attachments: [...comment.attachments] }
      : {}),
    canEdit: false,
    canWithdraw: false,
  };
}

function CommentRow({
  boardSlug,
  itemSlug,
  comment,
  convexSiteUrl,
  highlighted,
  canReport,
  canModerate,
  onSelectPermalink,
  onEdit,
  onRequestWithdraw,
  onRequestReport,
  onRequestModerate,
}: {
  boardSlug: string;
  itemSlug: string;
  comment: PublicComment;
  convexSiteUrl?: string | null | undefined;
  highlighted: boolean;
  canReport?: boolean;
  canModerate?: boolean;
  onSelectPermalink: (href: string) => void;
  onEdit?:
    | ((input: {
        commentId: string;
        body: string;
        expectedVersion: number;
      }) => Promise<PublicComment>)
    | undefined;
  onRequestWithdraw?: ((comment: PublicComment) => void) | undefined;
  onRequestReport?: ((comment: PublicComment) => void) | undefined;
  onRequestModerate?: ((comment: PublicComment, action: "hide" | "restore") => void) | undefined;
}) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [editVersion, setEditVersion] = useState(comment.version);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [hasVersionConflict, setHasVersionConflict] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const anchorId = commentAnchorId(comment.id);
  const permalink = commentPath(boardSlug, itemSlug, comment.id);

  const handleCopyPermalink = async () => {
    onSelectPermalink(permalink);
    try {
      const absolute = new URL(permalink, window.location.origin).href;
      await navigator.clipboard?.writeText(absolute);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts; URL hash is still updated.
    }
  };

  const startEditing = () => {
    setEditDraft(comment.body ?? "");
    setEditVersion(comment.version);
    setEditError(null);
    setHasVersionConflict(false);
    setEditing(true);
  };

  const cancelEditing = () => {
    if (saving) return;
    setEditing(false);
    setEditError(null);
    setHasVersionConflict(false);
  };

  const reloadLatestForEdit = () => {
    setEditDraft(comment.body ?? "");
    setEditVersion(comment.version);
    setEditError(null);
    setHasVersionConflict(false);
  };

  const submitEdit = async () => {
    if (!onEdit || saving || editDraft.trim().length === 0) return;
    setSaving(true);
    setEditError(null);
    setHasVersionConflict(false);
    try {
      await onEdit({
        commentId: comment.id,
        body: editDraft,
        expectedVersion: editVersion,
      });
      setEditing(false);
    } catch (err) {
      const extracted = extractCommunityError(err);
      setHasVersionConflict(extracted.code.trim().toLowerCase() === "version_conflict");
      setEditError(formatCommunityError(err, "comment"));
    } finally {
      setSaving(false);
    }
  };

  const handleEditFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitEdit();
  };

  const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitEdit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      cancelEditing();
    }
  };

  const rowClasses = [
    "py-5 first:pt-0 scroll-mt-24 transition-colors",
    highlighted ? "border-l-2 border-primary bg-primary/6 pl-3 pr-2 rounded-r-md" : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (comment.withdrawn) {
    return (
      <li id={anchorId} tabIndex={-1} className={rowClasses}>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="italic">{t("community.discussion.withdrawn")}</span>
          <a
            href={permalink}
            onClick={(event) => {
              if (isPlainLeftClick(event)) {
                event.preventDefault();
                onSelectPermalink(permalink);
              }
            }}
            className="rounded-sm transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <time dateTime={new Date(comment.createdAt).toISOString()}>
              {formatRelativeTime(comment.createdAt)}
            </time>
          </a>
        </div>
      </li>
    );
  }

  const isTeam = comment.authorRole === "team";

  return (
    <li id={anchorId} tabIndex={-1} className={rowClasses}>
      <div
        className={
          isTeam
            ? "rounded-r-md border-l-2 border-primary/55 bg-primary/[0.03] py-1 pr-2 pl-3.5"
            : undefined
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <AuthorMark name={comment.authorName ?? ""} />
            {isTeam && (
              <span className="inline-flex items-center rounded-full bg-primary/12 px-2 py-0.5 text-[10.5px] font-semibold tracking-tight text-primary">
                {t("community.detail.team")}
              </span>
            )}
            <span aria-hidden="true" className="text-border">
              ·
            </span>
            <a
              href={permalink}
              onClick={(event) => {
                if (isPlainLeftClick(event)) {
                  event.preventDefault();
                  onSelectPermalink(permalink);
                }
              }}
              className="rounded-sm transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <time dateTime={new Date(comment.createdAt).toISOString()}>
                {formatRelativeTime(comment.createdAt)}
              </time>
            </a>
            {comment.editedAt !== undefined && (
              <>
                <span aria-hidden="true" className="text-border">
                  ·
                </span>
                <span>{t("community.discussion.edited")}</span>
              </>
            )}
            {comment.mergedFromTitle && (
              <Badge variant="secondary">{t("community.merge.mergedBadge")}</Badge>
            )}
            {comment.visibility === "hidden" && (
              <Badge variant="destructive">{t("community.moderation.hiddenBadge")}</Badge>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <IconButton
              size="icon-xs"
              label={copied ? t("common.state.copied") : t("community.discussion.copyLink")}
              onClick={() => void handleCopyPermalink()}
            >
              {copied ? <Check className="text-primary" /> : <Link2 />}
            </IconButton>
            {canReport && comment.visibility === "public" && onRequestReport && !editing && (
              <IconButton
                size="icon-xs"
                label={t("community.moderation.reportComment")}
                onClick={() => onRequestReport(comment)}
              >
                <Flag />
              </IconButton>
            )}
            {canModerate && comment.visibility !== "removed" && onRequestModerate && !editing && (
              <IconButton
                size="icon-xs"
                label={
                  comment.visibility === "hidden"
                    ? t("community.moderation.actions.restore")
                    : t("community.moderation.actions.hide")
                }
                onClick={() =>
                  onRequestModerate(comment, comment.visibility === "hidden" ? "restore" : "hide")
                }
              >
                {comment.visibility === "hidden" ? <Eye /> : <EyeOff />}
              </IconButton>
            )}
            {comment.canEdit && onEdit && !editing && (
              <IconButton
                size="icon-xs"
                label={t("community.discussion.editComment")}
                onClick={startEditing}
              >
                <Pencil />
              </IconButton>
            )}
            {comment.canWithdraw && onRequestWithdraw && !editing && (
              <IconButton
                size="icon-xs"
                label={t("community.discussion.withdrawComment")}
                onClick={() => onRequestWithdraw(comment)}
              >
                <Trash2 />
              </IconButton>
            )}
          </div>
        </div>

        {editing ? (
          <form onSubmit={handleEditFormSubmit} className="mt-3 flex flex-col gap-2.5 pl-0 sm:pl-6">
            {editError && (
              <Alert variant="destructive">
                <AlertCircle aria-hidden="true" />
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>{editError}</span>
                  {hasVersionConflict && (
                    <Button type="button" size="xs" variant="outline" onClick={reloadLatestForEdit}>
                      {t("community.manage.reloadBoard")}
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            )}
            <Textarea
              aria-label={t("community.discussion.editComment")}
              rows={3}
              required
              maxLength={COMMUNITY_INPUT_LIMITS.commentBodyMax}
              value={editDraft}
              onChange={(event) => {
                setEditDraft(event.target.value);
                setEditError(null);
                setHasVersionConflict(false);
              }}
              onKeyDown={handleEditKeyDown}
              disabled={saving}
            />
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={cancelEditing}
              >
                {t("common.action.cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="default"
                disabled={saving || editDraft.trim().length === 0}
              >
                {saving && <Spinner />}
                <span>{saving ? t("common.state.saving") : t("common.action.save")}</span>
              </Button>
            </div>
          </form>
        ) : (
          <>
            {comment.mergedFromTitle && (
              <p
                dir="auto"
                className="mt-2 mb-0 pl-0 text-xs font-medium text-muted-foreground sm:pl-6"
              >
                {t("community.merge.mergedFromTitle", { title: comment.mergedFromTitle })}
              </p>
            )}
            <PublicMarkdown className="mt-2.5 pl-0 text-[14px] leading-relaxed text-foreground/90 sm:pl-6">
              {comment.body ?? ""}
            </PublicMarkdown>
            <ScreenshotGallery
              attachments={comment.attachments}
              convexSiteUrl={convexSiteUrl}
              className="mt-3 pl-0 sm:pl-6"
            />
          </>
        )}
      </div>
    </li>
  );
}

export function FeedbackDetailPage({
  board,
  item,
  votingMode = "positive",
  busyVote = false,
  voteError,
  onDismissVoteError,
  onVote,
  onNavigate,
  viewer,
  canSignIn = false,
  onOpenSignIn,
  highlightedCommentId = null,
  discussion,
  convexSiteUrl,
  attachmentUploader,
  boardId,
  canModerate = false,
  boardSuspended = false,
  following = false,
  canFollow = false,
  busyFollow = false,
  onToggleFollow,
  onReportContent,
  onModerateContent,
  onRequestMerge,
  redirectedFromSlug,
  onDismissRedirectNotice,
}: {
  board: PortalBoard;
  item: FeedbackItem | null;
  votingMode?: BoardVotingMode;
  busyVote?: boolean;
  voteError?: string | null;
  onDismissVoteError?: (() => void) | undefined;
  onVote: (item: FeedbackItem, direction: ViewerVote) => void;
  onNavigate: (path: string) => void;
  viewer?: PortalViewer | undefined;
  canSignIn?: boolean;
  onOpenSignIn?: () => void;
  highlightedCommentId?: string | null;
  discussion?: DiscussionController | undefined;
  convexSiteUrl?: string | null | undefined;
  attachmentUploader?: AttachmentUploadController | undefined;
  boardId?: string | null | undefined;
  canModerate?: boolean;
  boardSuspended?: boolean;
  following?: boolean;
  canFollow?: boolean;
  busyFollow?: boolean;
  onToggleFollow?: ((nextFollowing: boolean) => void) | undefined;
  onReportContent?:
    | ((input: {
        boardId: string;
        targetKind: ModerationTargetKind;
        targetId: string;
        reasonCategory: ReportReasonCategory;
        reason: string;
      }) => Promise<{ status: "submitted" | "duplicate_suppressed"; suppressed: boolean }>)
    | undefined;
  onModerateContent?:
    | ((input: {
        boardId: string;
        targetKind: ModerationTargetKind;
        targetId: string;
        action: DirectContentModerationAction;
        expectedVersion: number;
        reason: string;
      }) => Promise<unknown>)
    | undefined;
  onRequestMerge?: (() => void) | undefined;
  redirectedFromSlug?: string | null | undefined;
  onDismissRedirectNotice?: (() => void) | undefined;
}) {
  const feedbackUrl = boardPath(board.slug);
  const [replyDraft, setReplyDraft] = useState("");
  const [replyAttachments, setReplyAttachments] = useState<readonly StagedAttachmentDraft[]>([]);
  const replyAttachmentsRef = useRef<readonly StagedAttachmentDraft[]>(replyAttachments);
  useEffect(() => {
    replyAttachmentsRef.current = replyAttachments;
  }, [replyAttachments]);
  useEffect(() => {
    return () => {
      revokeAttachmentPreviewUrls(replyAttachmentsRef.current);
    };
  }, []);
  const [replyRequestId, setReplyRequestId] = useState<string>(() => createCommentRequestId());
  const [replying, setReplying] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [withdrawTarget, setWithdrawTarget] = useState<{
    id: string;
    version: number;
  } | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
  const [moderationAction, setModerationAction] = useState<ModerationActionRequest | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const toast = useToast();
  const scrolledTargetRef = useRef<string | null>(null);

  const visibleComments: readonly PublicComment[] = discussion
    ? discussion.comments
    : item
      ? item.comments.map((comment) => toStaticPublicComment(comment, item))
      : [];
  const highlightedPresent = Boolean(
    highlightedCommentId && visibleComments.some((comment) => comment.id === highlightedCommentId),
  );

  useEffect(() => {
    if (!highlightedCommentId) {
      scrolledTargetRef.current = null;
      return;
    }
    if (!highlightedPresent || scrolledTargetRef.current === highlightedCommentId) return;
    const element = document.getElementById(commentAnchorId(highlightedCommentId));
    if (!element) return;
    scrolledTargetRef.current = highlightedCommentId;
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
  }, [highlightedCommentId, highlightedPresent]);

  if (!item) {
    return (
      <section className="flex flex-1 flex-col">
        <a
          href={feedbackUrl}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onNavigate(feedbackUrl);
            }
          }}
          className="mb-6 inline-flex w-fit items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          <span>{t("community.detail.back")}</span>
        </a>
        <Empty className="border-t border-border/60 py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Inbox />
            </EmptyMedia>
            <EmptyTitle>{t("community.detail.notFound")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </section>
    );
  }

  const showVoteControls = votingMode !== "disabled";

  const handleCopyItemLink = async () => {
    try {
      const absolute = new URL(itemPath(board.slug, item.slug), window.location.origin).href;
      await navigator.clipboard?.writeText(absolute);
      setCopiedLink(true);
      toast.show(t("shell.ui.copied", { value: t("shell.copy.link.copied") }));
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };
  const categoryUrl = `${feedbackUrl}?category=${encodeURIComponent(item.category)}`;
  const kindUrl = `${feedbackUrl}?kind=${encodeURIComponent(item.kind)}`;
  const commentCount = discussion ? discussion.commentCount : item.comments.length;

  const replyUploadsInProgress = replyAttachments.some(
    (entry) => entry.status === "uploading" || entry.status === "processing",
  );
  const replyHasUploadErrors = replyAttachments.some((entry) => entry.status === "error");

  const submitReply = async () => {
    if (!discussion || replying || replyDraft.trim().length === 0) return;
    if (replyUploadsInProgress) {
      setReplyError(t("community.attachments.waitForUploads"));
      return;
    }
    if (replyHasUploadErrors) {
      setReplyError(t("community.attachments.resolveErrors"));
      return;
    }
    setReplying(true);
    setReplyError(null);
    try {
      const readyAttachments = extractReadyAttachmentBindings(replyAttachments);
      await discussion.onCreateComment({
        body: replyDraft,
        requestId: replyRequestId,
        ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
      });
      revokeAttachmentPreviewUrls(replyAttachments);
      setReplyDraft("");
      setReplyAttachments([]);
      setReplyRequestId(createCommentRequestId());
    } catch (err) {
      // Preserve both the user's draft and requestId so retrying after transient failures deduplicates safely.
      setReplyError(formatCommunityError(err, "comment"));
    } finally {
      setReplying(false);
    }
  };

  const handleReplySubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitReply();
  };

  const handleReplyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitReply();
    }
  };

  const confirmWithdraw = async () => {
    if (!discussion || !withdrawTarget || withdrawing) return;
    setWithdrawing(true);
    setWithdrawError(null);
    try {
      await discussion.onWithdrawComment({
        commentId: withdrawTarget.id,
        expectedVersion: withdrawTarget.version,
      });
      setWithdrawTarget(null);
    } catch (err) {
      setWithdrawError(formatCommunityError(err, "comment"));
    } finally {
      setWithdrawing(false);
    }
  };

  const isSuspended = Boolean(viewer?.authenticated && viewer.access?.suspended);
  const isSuspendedOnThisBoard = isSuspended || boardSuspended;
  const resolvedBoardId = boardId ?? item.boardId ?? null;
  const canMemberReport = Boolean(
    viewer?.authenticated && !isSuspendedOnThisBoard && resolvedBoardId && onReportContent,
  );
  const isDiscussionLocked = Boolean(item.discussionLocked || discussion?.discussionLocked);
  const isItemHidden = item.visibility === "hidden";

  const openItemModeration = (action: DirectContentModerationAction) => {
    if (!resolvedBoardId || !onModerateContent) return;
    const targetVersion = item.version;
    const title =
      action === "hide"
        ? t("community.moderation.actions.hide")
        : action === "restore"
          ? t("community.moderation.actions.restore")
          : action === "lock_discussion"
            ? t("community.moderation.actions.lockDiscussion")
            : t("community.moderation.actions.unlockDiscussion");
    setModerationAction({
      title,
      targetSummary: item.title,
      destructive: action === "hide" || action === "lock_discussion",
      onConfirm: async (reason) => {
        await onModerateContent({
          boardId: resolvedBoardId,
          targetKind: "submission",
          targetId: item.id,
          action,
          expectedVersion: targetVersion,
          reason,
        });
      },
    });
  };

  const openCommentModeration = (comment: PublicComment, action: "hide" | "restore") => {
    if (!resolvedBoardId || !onModerateContent) return;
    const targetVersion = comment.version;
    setModerationAction({
      title:
        action === "hide"
          ? t("community.moderation.actions.hide")
          : t("community.moderation.actions.restore"),
      targetSummary: comment.body?.slice(0, 120) ?? item.title,
      destructive: action === "hide",
      onConfirm: async (reason) => {
        await onModerateContent({
          boardId: resolvedBoardId,
          targetKind: "comment",
          targetId: comment.id,
          action,
          expectedVersion: targetVersion,
          reason,
        });
      },
    });
  };

  return (
    <article className="flex flex-1 flex-col">
      <nav
        aria-label={t("community.detail.back")}
        className="mb-6 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
      >
        <a
          href={feedbackUrl}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onNavigate(feedbackUrl);
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-sm font-medium transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          <span>{t("community.tabs.feedback")}</span>
        </a>
        <span aria-hidden="true" className="text-border">
          /
        </span>
        <a
          href={categoryUrl}
          onClick={(event) => {
            if (isPlainLeftClick(event)) {
              event.preventDefault();
              onNavigate(categoryUrl);
            }
          }}
          className="rounded-sm transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {item.category}
        </a>
      </nav>

      {redirectedFromSlug && (
        <div className="mb-6 animate-in fade-in-0">
          <Alert>
            <GitMerge className="size-4" aria-hidden="true" />
            <AlertDescription>{t("community.merge.redirectedNotice")}</AlertDescription>
            {onDismissRedirectNotice && (
              <AlertAction className="top-1/2 -translate-y-1/2">
                <IconButton
                  size="icon-xs"
                  label={t("shell.primitive.close")}
                  onClick={onDismissRedirectNotice}
                >
                  <X />
                </IconButton>
              </AlertAction>
            )}
          </Alert>
        </div>
      )}

      {voteError && (
        <div className="mb-6 animate-in fade-in-0">
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{voteError}</AlertDescription>
            {onDismissVoteError && (
              <AlertAction>
                <IconButton label={t("shell.primitive.close")} onClick={onDismissVoteError}>
                  <X />
                </IconButton>
              </AlertAction>
            )}
          </Alert>
        </div>
      )}

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_220px] lg:gap-12">
        <div className="min-w-0">
          <div className="flex items-start gap-4">
            {showVoteControls && (
              <VotePill
                title={item.title}
                kind={item.kind}
                votingMode={votingMode}
                netScore={item.netScore}
                affectedCount={item.affectedCount}
                viewerVote={item.viewerVote}
                busy={busyVote}
                onVote={(direction) => onVote(item, direction)}
              />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:justify-between sm:gap-2">
                <h1
                  dir="auto"
                  className="min-w-0 flex-1 text-xl font-semibold leading-snug tracking-[-0.02em] sm:text-2xl"
                >
                  {item.title}
                </h1>
                <div className="flex shrink-0 items-center gap-0.5">
                  <IconButton
                    size="icon-xs"
                    label={t("shell.copy.link.label")}
                    onClick={() => void handleCopyItemLink()}
                  >
                    {copiedLink ? <Check className="text-[var(--success)]" /> : <Link2 />}
                  </IconButton>
                  {onToggleFollow &&
                    !isItemHidden &&
                    (canFollow || following || (!viewer?.authenticated && canSignIn)) && (
                      <IconButton
                        size="icon-xs"
                        aria-pressed={following}
                        disabled={busyFollow}
                        className={following ? "text-primary" : undefined}
                        label={
                          following
                            ? t("community.notifications.unfollow")
                            : t("community.notifications.follow")
                        }
                        onClick={() => onToggleFollow(!following)}
                      >
                        {busyFollow ? <Spinner /> : following ? <BellRing /> : <Bell />}
                      </IconButton>
                    )}
                  {canMemberReport && !isItemHidden && resolvedBoardId && (
                    <IconButton
                      size="icon-xs"
                      label={t("community.moderation.reportRequest")}
                      onClick={() =>
                        setReportTarget({
                          boardId: resolvedBoardId,
                          targetKind: "submission",
                          targetId: item.id,
                          label: item.title,
                        })
                      }
                    >
                      <Flag />
                    </IconButton>
                  )}
                  {canModerate && resolvedBoardId && onModerateContent && (
                    <>
                      {(onToggleFollow || canMemberReport) && !isItemHidden && (
                        <span aria-hidden="true" className="mx-1 h-4 w-px bg-border/80" />
                      )}
                      {!isItemHidden && onRequestMerge && (
                        <IconButton
                          size="icon-xs"
                          label={t("community.merge.action")}
                          onClick={onRequestMerge}
                        >
                          <GitMerge />
                        </IconButton>
                      )}
                      <IconButton
                        size="icon-xs"
                        label={
                          isItemHidden
                            ? t("community.moderation.actions.restore")
                            : t("community.moderation.actions.hide")
                        }
                        onClick={() => openItemModeration(isItemHidden ? "restore" : "hide")}
                      >
                        {isItemHidden ? <Eye /> : <EyeOff />}
                      </IconButton>
                      <IconButton
                        size="icon-xs"
                        label={
                          isDiscussionLocked
                            ? t("community.moderation.actions.unlockDiscussion")
                            : t("community.moderation.actions.lockDiscussion")
                        }
                        onClick={() =>
                          openItemModeration(
                            isDiscussionLocked ? "unlock_discussion" : "lock_discussion",
                          )
                        }
                      >
                        {isDiscussionLocked ? <Unlock /> : <Lock />}
                      </IconButton>
                    </>
                  )}
                </div>
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                <AuthorMark name={item.authorName} />
                <span aria-hidden="true" className="text-border">
                  ·
                </span>
                <time dateTime={new Date(item.createdAt).toISOString()}>
                  {formatRelativeTime(item.createdAt)}
                </time>
                {item.mergedSourceCount !== undefined && item.mergedSourceCount > 0 && (
                  <Badge variant="secondary" className="gap-1 tabular-nums">
                    <GitMerge className="size-3" aria-hidden="true" />
                    <span>
                      {t("community.merge.mergedCountBadge", { count: item.mergedSourceCount })}
                    </span>
                  </Badge>
                )}
                {item.mergeInProgress && (
                  <Badge variant="outline" className="gap-1">
                    <Spinner className="size-3" />
                    <span>{t("community.merge.inProgress")}</span>
                  </Badge>
                )}
                {isItemHidden && (
                  <Badge variant="destructive">{t("community.moderation.hiddenBadge")}</Badge>
                )}
                {isDiscussionLocked && (
                  <Badge variant="outline" className="gap-1">
                    <Lock className="size-3" aria-hidden="true" />
                    <span>{t("community.discussion.lockedBadge")}</span>
                  </Badge>
                )}
              </div>
            </div>
          </div>

          <PublicMarkdown
            className={`mt-6 text-[15px] leading-relaxed text-foreground/90 ${
              showVoteControls ? "sm:pl-16" : ""
            }`}
          >
            {item.summary}
          </PublicMarkdown>

          <ScreenshotGallery
            attachments={item.attachments}
            convexSiteUrl={convexSiteUrl}
            className={`mt-4 ${showVoteControls ? "sm:pl-16" : ""}`}
          />

          <Separator className="my-8" />

          <section
            aria-labelledby="discussion-heading"
            className={showVoteControls ? "sm:pl-16" : ""}
          >
            <div className="mb-6 flex items-center justify-between gap-2">
              <h2
                id="discussion-heading"
                className="m-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground"
              >
                {t("community.detail.discussion")}
              </h2>
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                <MessageSquare className="size-3.5 opacity-75" aria-hidden="true" />
                {formatNumber(commentCount)}
              </span>
            </div>

            {discussion?.hasOlder && (
              <div className="mb-5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={discussion.loadingOlder}
                  onClick={() => void discussion.onLoadOlder()}
                >
                  {discussion.loadingOlder && <Spinner />}
                  <span>
                    {discussion.loadingOlder
                      ? t("community.state.loading")
                      : t("community.discussion.loadOlder")}
                  </span>
                </Button>
              </div>
            )}

            {discussion?.loading && visibleComments.length === 0 ? (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-2 text-sm text-muted-foreground"
              >
                <Spinner />
                <span>{t("community.state.loading")}</span>
              </div>
            ) : visibleComments.length > 0 ? (
              <ol className="m-0 list-none divide-y divide-border/60 p-0">
                {visibleComments.map((comment) => (
                  <CommentRow
                    key={comment.id}
                    boardSlug={board.slug}
                    itemSlug={item.slug}
                    comment={comment}
                    convexSiteUrl={convexSiteUrl}
                    highlighted={highlightedCommentId === comment.id}
                    canReport={canMemberReport}
                    canModerate={Boolean(canModerate && resolvedBoardId && onModerateContent)}
                    onSelectPermalink={onNavigate}
                    onEdit={discussion?.onEditComment}
                    onRequestWithdraw={
                      discussion
                        ? (target) => {
                            setWithdrawError(null);
                            setWithdrawTarget({ id: target.id, version: target.version });
                          }
                        : undefined
                    }
                    onRequestReport={
                      canMemberReport && resolvedBoardId
                        ? (target) =>
                            setReportTarget({
                              boardId: resolvedBoardId,
                              targetKind: "comment",
                              targetId: target.id,
                              label: target.body?.slice(0, 120) ?? item.title,
                            })
                        : undefined
                    }
                    onRequestModerate={
                      canModerate && resolvedBoardId && onModerateContent
                        ? openCommentModeration
                        : undefined
                    }
                  />
                ))}
              </ol>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("community.detail.emptyDiscussion")}
              </p>
            )}

            {discussion?.hasNewer && (
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={discussion.loadingNewer}
                  onClick={() => void discussion.onLoadNewer()}
                >
                  {discussion.loadingNewer && <Spinner />}
                  <span>
                    {discussion.loadingNewer
                      ? t("community.state.loading")
                      : t("community.discussion.loadNewer")}
                  </span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={discussion.loadingNewer}
                  onClick={discussion.onJumpToLatest}
                >
                  {t("community.discussion.jumpToLatest")}
                </Button>
              </div>
            )}

            {discussion && !discussion.loading && (
              <div className="mt-6 border-t border-border/60 pt-6">
                {isDiscussionLocked ? (
                  <p className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Lock className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{t("community.discussion.locked")}</span>
                  </p>
                ) : !discussion.discussionsEnabled ? (
                  <p className="text-sm text-muted-foreground">
                    {t("community.discussion.closed")}
                  </p>
                ) : isSuspended ? (
                  <Alert variant="destructive">
                    <AlertCircle aria-hidden="true" />
                    <AlertDescription>
                      {t("community.manage.error.accountSuspended")}
                    </AlertDescription>
                  </Alert>
                ) : boardSuspended ? (
                  <Alert variant="destructive">
                    <AlertCircle aria-hidden="true" />
                    <AlertDescription>{t("community.discussion.boardSuspended")}</AlertDescription>
                  </Alert>
                ) : !viewer?.authenticated ? (
                  canSignIn &&
                  onOpenSignIn && (
                    <Button type="button" variant="outline" size="sm" onClick={onOpenSignIn}>
                      {t("community.discussion.signInToReply")}
                    </Button>
                  )
                ) : discussion.canComment ? (
                  <form onSubmit={handleReplySubmit} className="flex flex-col gap-3">
                    {replyError && (
                      <Alert variant="destructive">
                        <AlertCircle aria-hidden="true" />
                        <AlertDescription>{replyError}</AlertDescription>
                      </Alert>
                    )}
                    <Textarea
                      aria-label={t("community.discussion.replyLabel")}
                      placeholder={t("community.discussion.replyPlaceholder")}
                      rows={3}
                      required
                      maxLength={COMMUNITY_INPUT_LIMITS.commentBodyMax}
                      value={replyDraft}
                      onChange={(event) => {
                        setReplyDraft(event.target.value);
                        setReplyRequestId(createCommentRequestId());
                        setReplyError(null);
                      }}
                      onKeyDown={handleReplyKeyDown}
                      disabled={replying}
                    />
                    <div className="flex flex-col gap-2">
                      <ScreenshotUploader
                        boardId={item.boardId ?? board.slug}
                        targetKind="comment"
                        items={replyAttachments}
                        setItems={setReplyAttachments}
                        uploader={attachmentUploader}
                        disabled={replying}
                        maxCount={COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerComment}
                        onMutated={() => {
                          setReplyRequestId(createCommentRequestId());
                          setReplyError(null);
                        }}
                      />
                      <div className="flex justify-end">
                        <Button
                          type="submit"
                          size="sm"
                          variant="default"
                          disabled={
                            replying ||
                            replyDraft.trim().length === 0 ||
                            replyUploadsInProgress ||
                            replyHasUploadErrors
                          }
                        >
                          {replying && <Spinner />}
                          <span>
                            {replying
                              ? t("community.discussion.replying")
                              : t("community.discussion.replySubmit")}
                          </span>
                        </Button>
                      </div>
                    </div>
                  </form>
                ) : null}
              </div>
            )}
          </section>
        </div>

        <aside className="border-t border-border/60 pt-6 lg:sticky lg:top-20 lg:self-start lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-5 text-xs sm:grid-cols-3 lg:grid-cols-1">
            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.status")}
              </dt>
              <dd className="m-0">
                <StatusPill status={item.status} />
              </dd>
            </div>

            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.kind")}
              </dt>
              <dd className="m-0">
                <a
                  href={kindUrl}
                  onClick={(event) => {
                    if (isPlainLeftClick(event)) {
                      event.preventDefault();
                      onNavigate(kindUrl);
                    }
                  }}
                  className="inline-flex rounded-sm transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <KindBadge kind={item.kind} />
                </a>
              </dd>
            </div>

            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.category")}
              </dt>
              <dd className="m-0">
                <a
                  href={categoryUrl}
                  onClick={(event) => {
                    if (isPlainLeftClick(event)) {
                      event.preventDefault();
                      onNavigate(categoryUrl);
                    }
                  }}
                  className="font-medium text-foreground transition-colors hover:text-primary"
                >
                  {item.category}
                </a>
              </dd>
            </div>

            {item.releaseTag && (
              <div className="flex flex-col gap-1.5">
                <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {t("community.detail.release")}
                </dt>
                <dd className="m-0">
                  <span className="inline-flex items-center rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold text-primary">
                    {item.releaseTag}
                  </span>
                </dd>
              </div>
            )}

            {votingMode !== "disabled" ? (
              <div className="flex flex-col gap-1.5">
                <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {item.kind === "bug"
                    ? t("community.detail.affected")
                    : t("community.detail.votes")}
                </dt>
                <dd className="m-0 flex flex-col gap-0.5 font-medium text-foreground tabular-nums">
                  <span>
                    {formatNumber(item.kind === "bug" ? item.affectedCount : item.netScore)}
                  </span>
                  {votingMode === "up_down" && item.kind !== "bug" && (
                    <span className="text-[11px] font-normal text-muted-foreground">
                      {t("community.detail.voteBreakdown", {
                        up: item.upvotes,
                        down: item.downvotes,
                      })}
                    </span>
                  )}
                </dd>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {t("community.detail.votes")}
                </dt>
                <dd className="m-0 text-muted-foreground">
                  {t("community.manage.votingMode.disabled")}
                </dd>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.author")}
              </dt>
              <dd className="m-0 text-foreground">
                <AuthorMark name={item.authorName} />
              </dd>
            </div>

            <div className="flex flex-col gap-1.5">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {t("community.detail.posted")}
              </dt>
              <dd className="m-0 text-foreground tabular-nums">
                {formatDate(item.createdAt, { dateStyle: "medium" })}
              </dd>
            </div>
          </dl>
        </aside>
      </div>

      <Dialog
        open={withdrawTarget !== null}
        onOpenChange={(nextOpen) => {
          if (withdrawing) return;
          if (!nextOpen) {
            setWithdrawTarget(null);
            setWithdrawError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("community.discussion.withdrawComment")}</DialogTitle>
            <DialogDescription>{t("community.discussion.withdrawDescription")}</DialogDescription>
          </DialogHeader>
          {withdrawError && (
            <Alert variant="destructive">
              <AlertCircle aria-hidden="true" />
              <AlertDescription>{withdrawError}</AlertDescription>
            </Alert>
          )}
          <DialogFooter className="py-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={withdrawing}
              onClick={() => {
                setWithdrawTarget(null);
                setWithdrawError(null);
              }}
            >
              {t("common.action.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={withdrawing}
              onClick={() => void confirmWithdraw()}
            >
              {withdrawing && <Spinner />}
              <span>
                {withdrawing
                  ? t("community.discussion.withdrawing")
                  : t("community.discussion.withdrawConfirm")}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {onReportContent && (
        <ReportAbuseDialog
          target={reportTarget}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setReportTarget(null);
          }}
          onSubmitReport={onReportContent}
        />
      )}

      <ModerationReasonDialog
        request={moderationAction}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setModerationAction(null);
        }}
      />
    </article>
  );
}
