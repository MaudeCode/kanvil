import { MessageSquare, Pencil, Quote, Send, Trash2 } from "lucide-react";
import { MarkdownField, type MarkdownFieldHandle } from "./components/markdown-field.tsx";
import { useInlineUpload } from "./ticket-resources.tsx";
import { submitOnModEnter } from "./forms.ts";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Epic, Output, Ticket } from "@kanvil/contracts";
import { appendQuotedReply, resolveReplyAfterSubmit } from "@kanvil/contracts/drafts";
import { t } from "@kanvil/contracts/i18n";
import {
  api,
  ActorName,
  useIdentity,
  useOperation,
  useProjectAccess,
  useWorkspaceAccess,
} from "./data.tsx";
import {
  Button,
  Confirm,
  EmptyState,
  ErrorNotice,
  IconButton,
  Markdown,
  RelativeTime,
} from "./ui.tsx";
import {
  clearReplyDraftIfSubmitted,
  readReplyDraft,
  subscribeReplyDraft,
  webReplyDraftKey,
  writeReplyDraft,
} from "./lib/reply-draft.ts";
import { Spinner } from "@/components/ui/spinner";
import { Kbd } from "@/components/ui/kbd";
import { ButtonGroup } from "@/components/ui/button-group";

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type WindowMode =
  | { kind: "around"; commentId: string }
  | { kind: "unread" }
  | { kind: "before"; commentId: string; offset: number }
  | { kind: "after"; commentId: string; offset: number }
  | { kind: "offset"; offset: number };

function initialWindowMode(isEpic: boolean, anchorId: string | null): WindowMode {
  if (anchorId) return { kind: "around", commentId: anchorId };
  return isEpic ? { kind: "offset", offset: 0 } : { kind: "unread" };
}

// `anchor` is the URL hash, which names a comment when a search result or Inbox entry links one.
export function Discussion({
  ticket,
  epic,
  anchor: hash = "",
}: { anchor?: string } & ({ ticket: Ticket; epic?: never } | { epic: Epic; ticket?: never })) {
  const projectId = ticket?.projectId ?? "",
    ticketId = ticket?.id ?? "";
  const workspaceId = epic?.workspaceId ?? "",
    epicId = epic?.id ?? "";
  const identity = useIdentity();
  const cache = useQueryClient();
  const editorRef = useRef<MarkdownFieldHandle | null>(null);

  const anchored = hash.startsWith("comment-") ? hash.slice("comment-".length) : null;
  const validAnchor = anchored && uuidRe.test(anchored) ? anchored : null;
  const invalidAnchor = anchored !== null && validAnchor === null;

  const subjectKey = epic ? `epic:${epicId}` : `ticket:${ticketId}`;
  const navKey = `${subjectKey}:${anchored ?? ""}`;
  const [lastNavKey, setLastNavKey] = useState(navKey);
  const [windowMode, setWindowMode] = useState<WindowMode>(() =>
    initialWindowMode(!!epic, validAnchor),
  );
  const [unreadHighlight, setUnreadHighlight] = useState<string | null>(null);
  if (navKey !== lastNavKey) {
    setLastNavKey(navKey);
    setWindowMode(initialWindowMode(!!epic, validAnchor));
    setUnreadHighlight(null);
  }

  const draftKey = identity.id
    ? webReplyDraftKey({
        accountId: identity.id,
        kind: epic ? "epic" : "ticket",
        targetId: epic ? epicId : ticketId,
      })
    : null;
  const [lastDraftKey, setLastDraftKey] = useState(draftKey);
  const [body, setBodyState] = useState(() => readReplyDraft(draftKey));
  if (draftKey !== lastDraftKey) {
    setLastDraftKey(draftKey);
    setBodyState(readReplyDraft(draftKey));
  }
  const bodyRef = useRef(body);
  const draftKeyRef = useRef(draftKey);
  useEffect(() => {
    bodyRef.current = body;
    draftKeyRef.current = draftKey;
  }, [body, draftKey]);
  useEffect(
    () =>
      subscribeReplyDraft(draftKey, (next) => {
        bodyRef.current = next;
        setBodyState(next);
      }),
    [draftKey],
  );
  const changeBody = (next: string) => {
    bodyRef.current = next;
    setBodyState(next);
    writeReplyDraft(draftKey, next);
  };

  const ticketInput =
    windowMode.kind === "around"
      ? { projectId, ticketId, aroundCommentId: windowMode.commentId }
      : windowMode.kind === "unread"
        ? { projectId, ticketId, aroundUnread: true }
        : windowMode.kind === "before"
          ? {
              projectId,
              ticketId,
              beforeCommentId: windowMode.commentId,
              offset: windowMode.offset,
            }
          : windowMode.kind === "after"
            ? {
                projectId,
                ticketId,
                afterCommentId: windowMode.commentId,
                offset: windowMode.offset,
              }
            : { projectId, ticketId, offset: windowMode.offset };
  const epicInput =
    windowMode.kind === "around"
      ? { workspaceId, epicId, aroundCommentId: windowMode.commentId }
      : windowMode.kind === "before"
        ? { workspaceId, epicId, beforeCommentId: windowMode.commentId, offset: windowMode.offset }
        : windowMode.kind === "after"
          ? { workspaceId, epicId, afterCommentId: windowMode.commentId, offset: windowMode.offset }
          : { workspaceId, epicId, offset: windowMode.kind === "offset" ? windowMode.offset : 0 };

  const baseTicketQuery = api.query("list_comments", ticketInput);
  const ticketComments = useQuery({
    ...baseTicketQuery,
    queryFn: async (context) => {
      const data = await baseTicketQuery.queryFn(context);
      if (windowMode.kind === "unread") {
        const stable = api.query("list_comments", {
          projectId,
          ticketId,
          offset: data.offset,
        });
        cache.setQueryData(stable.queryKey, data, { updatedAt: Date.now() });
      }
      return data;
    },
    enabled: !!ticket,
  });
  const epicComments = useQuery({
    ...api.query("list_epic_comments", epicInput),
    enabled: !!epic,
  });
  const comments = epic ? epicComments : ticketComments;
  const markRead = useOperation("mark_discussion_read");
  const markedReadKey = useRef<string | null>(null);

  // Lock onto the resolved unread window once loaded so later refetches do not jump back to page 1.
  if (ticket && windowMode.kind === "unread" && comments.data && !comments.isFetching) {
    if (comments.data.unreadCommentId) setUnreadHighlight(comments.data.unreadCommentId);
    setWindowMode({ kind: "offset", offset: comments.data.offset });
  }

  // Advance this actor's discussion read watermark when a window with unread comments loads.
  useEffect(() => {
    if (!ticket || windowMode.kind === "unread" || !comments.data || comments.isFetching) return;
    const { items, unreadCount } = comments.data;
    const lastVisible = items.at(-1);
    if (!lastVisible || !unreadCount) return;
    const key = `${ticketId}:${lastVisible.id}:${unreadCount}:${comments.dataUpdatedAt}`;
    if (markedReadKey.current === key) return;
    markedReadKey.current = key;
    markRead.mutate({ projectId, ticketId, throughCommentId: lastVisible.id });
  }, [
    comments.data,
    comments.dataUpdatedAt,
    comments.isFetching,
    markRead,
    projectId,
    ticket,
    ticketId,
    windowMode.kind,
  ]);

  const missing =
    invalidAnchor ||
    (windowMode.kind === "around" &&
      validAnchor === windowMode.commentId &&
      comments.data?.targetFound === false);
  const highlightedId = validAnchor ?? unreadHighlight;

  const upload = useInlineUpload(projectId, { ticketId });
  const inlineUpload = ticket ? upload : undefined;
  const pendingSubmit = useRef<{ key: string | null; body: string } | null>(null);
  // Clear the submitted draft as soon as the server accepts the comment, before cache refetches
  // render the new comment or a navigation/reload interrupts `mutateAsync`.
  const onCommentSaved = (created: { id: string }) => {
    const submitted = pendingSubmit.current;
    pendingSubmit.current = null;
    if (submitted) {
      const stored = clearReplyDraftIfSubmitted(submitted.key, submitted.body);
      if (draftKeyRef.current === submitted.key) {
        const remaining = stored || resolveReplyAfterSubmit(bodyRef.current, submitted.body);
        bodyRef.current = remaining;
        setBodyState(remaining);
        setUnreadHighlight(null);
        setWindowMode({ kind: "around", commentId: created.id });
      }
      return;
    }
    setUnreadHighlight(null);
    setWindowMode({ kind: "around", commentId: created.id });
  };
  const addTicket = useOperation("add_comment", onCommentSaved),
    addEpic = useOperation("add_epic_comment", onCommentSaved),
    ticketAccess = useProjectAccess(projectId, !!ticket),
    workspaceAccess = useWorkspaceAccess(workspaceId);
  const access = epic ? workspaceAccess : ticketAccess,
    add = epic ? addEpic : addTicket;
  const post = (content: string) =>
    epic
      ? addEpic.mutateAsync({ workspaceId, epicId, body: content })
      : addTicket.mutateAsync({ projectId, ticketId, body: content });

  const quoteComment = (commentBody: string) => {
    changeBody(appendQuotedReply(bodyRef.current, commentBody));
    editorRef.current?.focusEnd();
  };

  const items = comments.data?.items ?? [];
  const currentOffset = comments.data?.offset ?? 0;
  const hasPrevious = comments.data?.hasPrevious ?? currentOffset > 0;
  const hasNext =
    comments.data?.hasNext ?? currentOffset + items.length < (comments.data?.total ?? 0);

  return (
    <section>
      <ErrorNotice error={comments.error ?? add.error} />
      {missing && (
        <p
          role="status"
          className="mb-4 border-l-2 border-muted-foreground/40 pl-3 text-xs text-muted-foreground"
        >
          {t("detail.discussion.commentRemoved")}
        </p>
      )}
      {comments.data?.total === 0 && (
        <EmptyState title={t("detail.discussion.empty")} icon={MessageSquare} className="py-8" />
      )}
      <div className="divide-y">
        {items.map((comment) => (
          <Comment
            key={comment.id}
            comment={comment}
            linked={comment.id === highlightedId}
            onQuote={quoteComment}
          />
        ))}
      </div>
      {(hasPrevious || hasNext) && (
        <ButtonGroup className="mt-5 justify-end">
          <Button
            size="sm"
            disabled={!hasPrevious || comments.isFetching}
            onClick={() => {
              const first = items[0];
              const fallback = Math.max(0, currentOffset - 50);
              setWindowMode(
                first
                  ? { kind: "before", commentId: first.id, offset: fallback }
                  : { kind: "offset", offset: fallback },
              );
            }}
          >
            {t("detail.discussion.previous")}
          </Button>
          <Button
            size="sm"
            disabled={!hasNext || comments.isFetching}
            onClick={() => {
              const last = items.at(-1);
              const fallback = currentOffset + items.length;
              setWindowMode(
                last
                  ? { kind: "after", commentId: last.id, offset: fallback }
                  : { kind: "offset", offset: fallback },
              );
            }}
          >
            {t("detail.discussion.next")}
          </Button>
        </ButtonGroup>
      )}
      {access.canWrite && (
        <form
          onKeyDown={submitOnModEnter}
          className="mt-6"
          onSubmit={(event) => {
            event.preventDefault();
            const submitted = bodyRef.current;
            const submitKey = draftKey;
            if (!submitted.trim()) return;
            pendingSubmit.current = { key: submitKey, body: submitted };
            void post(submitted).catch(() => {
              pendingSubmit.current = null;
            });
          }}
        >
          <MarkdownField
            label={t("detail.discussion.comment")}
            value={body}
            onChange={changeBody}
            editorRef={editorRef}
            rows={3}
            required
            maxLength={50000}
            {...(ticket ? { mentions: ticket.projectId } : {})}
            {...(inlineUpload ? { onUpload: inlineUpload } : {})}
            placeholder={t("detail.discussion.placeholder")}
            footer={
              <Button type="submit" variant="default" disabled={add.isPending || !body.trim()}>
                {add.isPending ? <Spinner /> : <Send />}
                {add.isPending ? t("detail.discussion.posting") : t("detail.discussion.comment")}
                <Kbd
                  aria-hidden="true"
                  className="ml-1 hidden border-transparent bg-primary-foreground/20 text-primary-foreground shadow-none sm:inline-flex"
                >
                  ⌘↵
                </Kbd>
              </Button>
            }
          />
        </form>
      )}
    </section>
  );
}
function Comment({
  comment,
  linked,
  onQuote,
}: {
  comment: Output<"list_comments">["items"][number] | Output<"list_epic_comments">["items"][number];
  linked: boolean;
  onQuote: (body: string) => void;
}) {
  const epic = "workspaceId" in comment;
  const projectId = epic ? "" : comment.projectId,
    workspaceId = epic ? comment.workspaceId : "";
  const identity = useIdentity(),
    ticketAccess = useProjectAccess(projectId, !epic),
    workspaceAccess = useWorkspaceAccess(workspaceId),
    updateTicket = useOperation("update_comment"),
    updateEpic = useOperation("update_epic_comment"),
    upload = useInlineUpload(projectId, { ticketId: epic ? "" : comment.ticketId }),
    removeTicket = useOperation("delete_comment"),
    removeEpic = useOperation("delete_epic_comment");
  const access = epic ? workspaceAccess : ticketAccess,
    update = epic ? updateEpic : updateTicket;
  const inlineUpload = epic ? undefined : upload;
  const save = (body: string, expectedVersion: number) =>
    epic
      ? updateEpic.mutateAsync({
          workspaceId,
          epicId: comment.epicId,
          commentId: comment.id,
          expectedVersion,
          body,
        })
      : updateTicket.mutateAsync({ projectId, commentId: comment.id, expectedVersion, body });
  const remove = () =>
    epic
      ? removeEpic.mutateAsync({
          workspaceId,
          epicId: comment.epicId,
          commentId: comment.id,
          expectedVersion: comment.version,
        })
      : removeTicket.mutateAsync({
          projectId,
          commentId: comment.id,
          expectedVersion: comment.version,
        });
  const [editing, setEditing] = useState(false),
    [body, setBody] = useState(comment.body),
    [editingVersion, setEditingVersion] = useState(comment.version);
  const own = comment.actorId === identity.id;
  // Bring the linked or initial unread comment into view and mark it.
  const article = useRef<HTMLElement>(null);
  useEffect(() => {
    if (linked) article.current?.scrollIntoView({ block: "center" });
  }, [linked]);
  return (
    <article
      ref={article}
      id={`comment-${comment.id}`}
      data-linked={linked}
      className="group/comment relative scroll-mt-16 py-4 animate-in fade-in-0 duration-200 data-[linked=true]:animate-row-in data-[linked=true]:shadow-[inset_2px_0_0_var(--primary)] data-[linked=true]:pl-3"
    >
      <div className="mb-3 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 pr-24 text-xs text-muted-foreground">
        <strong className="text-foreground">
          <ActorName
            projectId={projectId}
            workspaceId={epic ? workspaceId : undefined}
            actorId={comment.actorId}
            agent={comment.agent}
            avatar
          />
        </strong>
        <RelativeTime value={comment.createdAt} />
        {comment.updatedAt !== comment.createdAt && <span>{t("detail.discussion.edited")}</span>}
      </div>
      {editing ? (
        <form
          onKeyDown={submitOnModEnter}
          onSubmit={(event) => {
            event.preventDefault();
            void save(body, editingVersion)
              .then(() => setEditing(false))
              .catch(() => {});
          }}
        >
          <MarkdownField
            label={t("detail.discussion.edit")}
            value={body}
            onChange={setBody}
            rows={4}
            required
            maxLength={50000}
            {...(!epic ? { mentions: projectId } : {})}
            {...(inlineUpload ? { onUpload: inlineUpload } : {})}
            footer={
              <>
                <Button size="sm" disabled={update.isPending} onClick={() => setEditing(false)}>
                  {t("common.action.cancel")}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="default"
                  disabled={update.isPending || !body.trim()}
                >
                  {update.isPending ? <Spinner /> : null}
                  {t("common.action.save")}
                </Button>
              </>
            }
          />
        </form>
      ) : (
        <Markdown>{comment.body}</Markdown>
      )}
      {!editing && access.canWrite && (
        <div className="absolute top-3 right-0 flex items-center gap-1 opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100 max-md:opacity-100">
          <IconButton
            label={t("detail.discussion.quoteReply")}
            size="icon-sm"
            onClick={() => onQuote(comment.body)}
          >
            <Quote />
          </IconButton>
          {(own || access.canAdmin) && (
            <>
              <IconButton
                label={t("detail.discussion.edit")}
                size="icon-sm"
                onClick={() => {
                  setBody(comment.body);
                  setEditingVersion(comment.version);
                  setEditing(true);
                }}
              >
                <Pencil />
              </IconButton>
              <Confirm
                label={t("detail.discussion.delete")}
                icon={<Trash2 />}
                danger
                description={t("detail.discussion.deleteConfirm")}
                onConfirm={remove}
              />
            </>
          )}
        </div>
      )}
      <ErrorNotice error={update.error ?? removeEpic.error ?? removeTicket.error} />
    </article>
  );
}
