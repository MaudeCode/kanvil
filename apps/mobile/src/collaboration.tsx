import {
  formatTimestamp,
  relationReference,
  relationChoices,
  parseRelationChoice,
} from "@kanvil/contracts";
import { appendQuotedReply, resolveReplyAfterSubmit } from "@kanvil/contracts/drafts";
import { t, formatRelativeTime } from "@kanvil/contracts/i18n";
import { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memberName, type Ticket, type Output } from "@kanvil/contracts";
import { useConnection, useIdentity, useOperation, useProjectAccess } from "./data.tsx";
import {
  Body,
  Button,
  Choice,
  ErrorNotice,
  Field,
  Markdown,
  Section,
  Sheet,
  Row,
  TicketRow,
  styles,
  MarkdownField,
  Menu,
  TicketGlyph,
  UserAvatar,
  usePalette,
} from "./ui.tsx";
import type { ScreenProps } from "./navigation.ts";

export function Relations({
  ticket,
  navigation,
}: {
  ticket: Ticket;
  navigation: Pick<ScreenProps<"Ticket">["navigation"], "navigate" | "push">;
}) {
  const access = useProjectAccess(ticket.projectId),
    color = usePalette();
  const { api } = useConnection(),
    [open, setOpen] = useState(false),
    [query, setQuery] = useState(""),
    [target, setTarget] = useState(""),
    [type, setType] = useState("blocks:outgoing");
  const [offset, setOffset] = useState(0);
  const parent = useQuery(api.ticketReference(ticket.projectId, ticket.parentId));
  const children = useQuery(
    api.ticketRows("list_tickets", {
      projectId: ticket.projectId,
      parentId: ticket.id,
      archived: "include",
      limit: 20,
      offset,
    }),
  );
  const relations = useQuery(
      api.query("list_relations", { projectId: ticket.projectId, ticketId: ticket.id }),
    ),
    matches = useQuery({
      ...api.ticketRows("list_tickets", { projectId: ticket.projectId, q: query, limit: 30 }),
      enabled: open && access.canWrite,
    });
  const add = useOperation("add_relation"),
    remove = useOperation("remove_relation");
  return (
    <Section
      title={t("native.relations.title")}
      count={
        (relations.data?.length ?? 0) + (children.data?.total ?? 0) + (ticket.parentId ? 1 : 0)
      }
      action={
        access.canWrite && (
          <Button compact plain title={t("native.relations.add")} onPress={() => setOpen(true)} />
        )
      }
    >
      {ticket.parentId && (
        <Button
          title={
            parent.data
              ? t("native.relations.parent", {
                  key: parent.data.key,
                  title: parent.data.title,
                })
              : t("native.relations.openParent")
          }
          onPress={() =>
            navigation.push("Ticket", { projectId: ticket.projectId, ticketId: ticket.parentId! })
          }
        />
      )}
      {children.data && (children.data.total > 0 || offset > 0) && (
        <>
          <Body>{t("native.relations.children")}</Body>
          {children.data.items.map((child) => (
            <TicketRow
              key={child.id}
              ticket={child}
              onPress={() =>
                navigation.push("Ticket", { projectId: ticket.projectId, ticketId: child.id })
              }
            />
          ))}
          {(children.data.total > 20 || offset > 0) && (
            <View style={styles.actions}>
              <Button
                title={t("native.relations.previousChildren")}
                disabled={!offset}
                onPress={() => setOffset(Math.max(0, offset - 20))}
              />
              <Button
                title={t("native.relations.nextChildren")}
                disabled={offset + 20 >= children.data.total}
                onPress={() => setOffset(offset + 20)}
              />
            </View>
          )}
        </>
      )}
      {relations.data?.map((relation) => {
        const reference = relationReference(relation, ticket.id);
        return (
          <Row
            key={relation.id}
            overline={reference.label}
            title={reference.title}
            disabled={reference.restricted}
            onPress={() =>
              navigation.push("Ticket", {
                projectId: reference.projectId ?? ticket.projectId,
                ticketId: reference.id,
              })
            }
            trailing={
              access.canWrite ? (
                <Button
                  compact
                  plain
                  title=""
                  accessibilityLabel={t("native.relations.remove")}
                  leading={<TicketGlyph name="x" color={color.muted} size={18} />}
                  onPress={() =>
                    Alert.alert(t("native.relations.removeTitle"), "", [
                      { text: t("common.action.cancel"), style: "cancel" },
                      {
                        text: t("common.action.remove"),
                        style: "destructive",
                        onPress: () =>
                          remove.mutate({ projectId: ticket.projectId, relationId: relation.id }),
                      },
                    ])
                  }
                />
              ) : (
                <View />
              )
            }
          />
        );
      })}
      <ErrorNotice error={relations.error ?? remove.error ?? parent.error ?? children.error} />
      <Sheet
        title={t("native.relations.add")}
        open={open && access.canWrite}
        onClose={() => setOpen(false)}
      >
        <Field label={t("native.relations.find")} value={query} onChangeText={setQuery} />
        <Choice
          label={t("native.relations.type")}
          value={type}
          onChange={setType}
          options={relationChoices}
        />
        <Choice
          label={t("native.relations.ticket")}
          value={target}
          onChange={setTarget}
          options={[
            { value: "", label: t("native.relations.choose") },
            ...(matches.data?.items
              .filter((item) => item.id !== ticket.id)
              .map((item) => ({ value: item.id, label: `${item.key} · ${item.title}` })) ?? []),
          ]}
        />
        <ErrorNotice error={matches.error ?? add.error} />
        <Button
          title={t("common.action.add")}
          primary
          disabled={!access.canWrite || !target || add.isPending}
          onPress={() => {
            if (!access.canWrite) return;
            void add
              .mutateAsync({
                projectId: ticket.projectId,
                ticketId: ticket.id,
                targetId: target,
                ...parseRelationChoice(type),
              })
              .then(() => setOpen(false))
              .catch(() => {});
          }}
        />
      </Sheet>
    </Section>
  );
}
type MobileWindowMode =
  | { kind: "around"; commentId: string }
  | { kind: "unread" }
  | { kind: "before"; commentId: string; offset: number }
  | { kind: "after"; commentId: string; offset: number }
  | { kind: "offset"; offset: number };

export function Discussion({
  ticket,
  commentId,
}: {
  ticket: Ticket;
  commentId?: string | undefined;
}) {
  const { api, prefix } = useConnection(),
    cache = useQueryClient(),
    identity = useIdentity(),
    [windowMode, setWindowMode] = useState<MobileWindowMode>(() =>
      commentId ? { kind: "around", commentId } : { kind: "unread" },
    ),
    [lastTarget, setLastTarget] = useState(`${ticket.id}:${commentId ?? ""}`),
    [body, setBody] = useState(""),
    [error, setError] = useState<unknown>(),
    [replying, setReplying] = useState(false);
  const bodyRef = useRef(body);
  useEffect(() => {
    bodyRef.current = body;
  }, [body]);
  const targetKey = `${ticket.id}:${commentId ?? ""}`;
  if (targetKey !== lastTarget) {
    setLastTarget(targetKey);
    setWindowMode(commentId ? { kind: "around", commentId } : { kind: "unread" });
  }
  const access = useProjectAccess(ticket.projectId);
  const key = `${prefix}:${identity.id}:comment:${ticket.id}`;
  const queryInput =
    windowMode.kind === "around"
      ? { projectId: ticket.projectId, ticketId: ticket.id, aroundCommentId: windowMode.commentId }
      : windowMode.kind === "unread"
        ? { projectId: ticket.projectId, ticketId: ticket.id, aroundUnread: true }
        : windowMode.kind === "before"
          ? {
              projectId: ticket.projectId,
              ticketId: ticket.id,
              beforeCommentId: windowMode.commentId,
              offset: windowMode.offset,
            }
          : windowMode.kind === "after"
            ? {
                projectId: ticket.projectId,
                ticketId: ticket.id,
                afterCommentId: windowMode.commentId,
                offset: windowMode.offset,
              }
            : { projectId: ticket.projectId, ticketId: ticket.id, offset: windowMode.offset };
  const baseQuery = api.query("list_comments", queryInput);
  const comments = useQuery({
      ...baseQuery,
      queryFn: async (context) => {
        const data = await baseQuery.queryFn(context);
        if (windowMode.kind === "unread") {
          cache.setQueryData(
            api.query("list_comments", {
              projectId: ticket.projectId,
              ticketId: ticket.id,
              offset: data.offset,
            }).queryKey,
            data,
            { updatedAt: Date.now() },
          );
        }
        return data;
      },
    }),
    add = useOperation("add_comment"),
    markRead = useOperation("mark_discussion_read");
  const markedReadKey = useRef<string | null>(null);
  if (windowMode.kind === "unread" && comments.data && !comments.isFetching)
    setWindowMode({ kind: "offset", offset: comments.data.offset });
  useEffect(() => {
    if (windowMode.kind === "unread" || !comments.data || comments.isFetching) return;
    const lastVisible = comments.data.items.at(-1);
    const unreadCount = comments.data.unreadCount ?? 0;
    if (!lastVisible || !unreadCount) return;
    const markKey = `${ticket.id}:${lastVisible.id}:${unreadCount}:${comments.dataUpdatedAt}`;
    if (markedReadKey.current === markKey) return;
    markedReadKey.current = markKey;
    markRead.mutate({
      projectId: ticket.projectId,
      ticketId: ticket.id,
      throughCommentId: lastVisible.id,
    });
  }, [
    comments.data,
    comments.dataUpdatedAt,
    comments.isFetching,
    markRead,
    ticket.id,
    ticket.projectId,
    windowMode.kind,
  ]);
  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(key)
      .then((value) => {
        if (active) setBody(value ?? "");
      })
      .catch(setError);
    return () => {
      active = false;
    };
  }, [key]);
  const updateBody = (next: string) => {
    bodyRef.current = next;
    setBody(next);
    void (next.length ? AsyncStorage.setItem(key, next) : AsyncStorage.removeItem(key)).catch(
      setError,
    );
  };
  const items = comments.data?.items ?? [];
  const currentOffset = comments.data?.offset ?? 0;
  const hasPrevious = comments.data?.hasPrevious ?? currentOffset > 0;
  const hasNext =
    comments.data?.hasNext ?? currentOffset + items.length < (comments.data?.total ?? 0);
  const missingTarget =
    windowMode.kind === "around" &&
    commentId === windowMode.commentId &&
    comments.data?.targetFound === false;
  return (
    <Section
      title={t("native.discussion.title")}
      count={comments.data?.total}
      action={
        access.canWrite && (
          <Button
            compact
            plain
            title={t("native.discussion.submit")}
            onPress={() => setReplying(true)}
          />
        )
      }
    >
      <ErrorNotice
        error={comments.error}
        retrying={comments.isFetching}
        onRetry={() => {
          void comments.refetch();
        }}
      />
      {missingTarget && (
        <Body muted small>
          {t("detail.discussion.commentRemoved")}
        </Body>
      )}
      {items.map((comment) => (
        <Comment
          key={comment.id}
          comment={comment}
          canQuote={access.canWrite}
          onQuote={(quotedBody) => {
            updateBody(appendQuotedReply(bodyRef.current, quotedBody));
            setReplying(true);
          }}
        />
      ))}
      {(hasPrevious || hasNext) && (
        <View style={styles.actions}>
          <Button
            title={t("detail.discussion.previous")}
            disabled={!hasPrevious || comments.isFetching}
            onPress={() => {
              const first = items[0];
              const fallback = Math.max(0, currentOffset - 50);
              setWindowMode(
                first
                  ? { kind: "before", commentId: first.id, offset: fallback }
                  : { kind: "offset", offset: fallback },
              );
            }}
          />
          <Button
            title={t("detail.discussion.next")}
            disabled={!hasNext || comments.isFetching}
            onPress={() => {
              const last = items.at(-1);
              const fallback = currentOffset + items.length;
              setWindowMode(
                last
                  ? { kind: "after", commentId: last.id, offset: fallback }
                  : { kind: "offset", offset: fallback },
              );
            }}
          />
        </View>
      )}
      {body.trim() && (
        <Body muted small>
          {t("detail.editor.savedLocally")}
        </Body>
      )}
      <Sheet
        title={t("native.discussion.submit")}
        open={replying}
        onClose={() => setReplying(false)}
      >
        <MarkdownField
          label={t("detail.discussion.comment")}
          autoFocus
          value={body}
          onChangeText={updateBody}
          maxLength={50000}
        />
        <ErrorNotice error={error ?? comments.error ?? add.error} />
        <Button
          title={t("native.discussion.submit")}
          primary
          disabled={!body.trim() || add.isPending}
          onPress={() => {
            const submitted = bodyRef.current;
            void add
              .mutateAsync({ projectId: ticket.projectId, ticketId: ticket.id, body: submitted })
              .then(async (created) => {
                const remaining = resolveReplyAfterSubmit(bodyRef.current, submitted);
                bodyRef.current = remaining;
                setBody(remaining);
                if (!remaining) await AsyncStorage.removeItem(key);
                setWindowMode({ kind: "around", commentId: created.id });
                if (!remaining) setReplying(false);
              })
              .catch(setError);
          }}
        />
      </Sheet>
    </Section>
  );
}
function Comment({
  comment,
  canQuote,
  onQuote,
}: {
  comment: Output<"list_comments">["items"][number];
  canQuote: boolean;
  onQuote: (body: string) => void;
}) {
  const color = usePalette();
  const identity = useIdentity(),
    { api } = useConnection(),
    [open, setOpen] = useState(false),
    [body, setBody] = useState(comment.body),
    [editingVersion, setEditingVersion] = useState(comment.version);
  const members = useQuery(api.query("list_members", { projectId: comment.projectId })),
    deleted = useQuery({
      ...api.query("list_deleted_accounts", {}),
      enabled: !!members.data && !members.data.some((member) => member.userId === comment.actorId),
    }),
    update = useOperation("update_comment"),
    remove = useOperation("delete_comment");
  return (
    <View style={{ gap: 10, paddingVertical: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <UserAvatar
          name={memberName(members.data, deleted.data, comment.actorId)}
          image={members.data?.find((member) => member.userId === comment.actorId)?.image ?? null}
          size={28}
        />
        <View style={{ flex: 1, gap: 2 }}>
          <Body small>
            {comment.actorId === identity.id
              ? t("native.discussion.you")
              : memberName(members.data, deleted.data, comment.actorId)}
          </Body>
          <Body muted small accessibilityLabel={formatTimestamp(comment.createdAt)}>
            {formatRelativeTime(comment.createdAt)}
          </Body>
        </View>
        {(canQuote || comment.actorId === identity.id || identity.admin) && (
          <Menu
            title={t("ticket.selection.more")}
            items={[
              ...(canQuote
                ? [
                    {
                      type: "action" as const,
                      label: t("detail.discussion.quoteReply"),
                      onPress: () => onQuote(comment.body),
                    },
                  ]
                : []),
              ...(comment.actorId === identity.id || identity.admin
                ? [
                    {
                      type: "action" as const,
                      label: t("native.discussion.edit"),
                      onPress: () => {
                        setBody(comment.body);
                        setEditingVersion(comment.version);
                        setOpen(true);
                      },
                    },
                    {
                      type: "action" as const,
                      label: t("native.discussion.delete"),
                      destructive: true,
                      onPress: () =>
                        Alert.alert(
                          t("native.discussion.deleteTitle"),
                          t("native.discussion.deleteMessage"),
                          [
                            { text: t("common.action.cancel"), style: "cancel" },
                            {
                              text: t("common.action.delete"),
                              style: "destructive",
                              onPress: () =>
                                remove.mutate({
                                  projectId: comment.projectId,
                                  commentId: comment.id,
                                  expectedVersion: comment.version,
                                }),
                            },
                          ],
                        ),
                    },
                  ]
                : []),
            ]}
          >
            <Button
              compact
              plain
              title=""
              accessibilityLabel={t("ticket.selection.more")}
              leading={<TicketGlyph name="ellipsis" color={color.muted} />}
              onPress={() => {}}
            />
          </Menu>
        )}
      </View>
      <Markdown>{comment.body}</Markdown>
      <ErrorNotice error={remove.error} />
      <Sheet title={t("native.discussion.edit")} open={open} onClose={() => setOpen(false)}>
        <Field
          label={t("native.discussion.editField")}
          multiline
          value={body}
          maxLength={50000}
          onChangeText={setBody}
        />
        <ErrorNotice error={update.error} />
        <Button
          title={t("native.discussion.save")}
          disabled={!body.trim() || update.isPending}
          primary
          onPress={() => {
            void update
              .mutateAsync({
                projectId: comment.projectId,
                commentId: comment.id,
                expectedVersion: editingVersion,
                body,
              })
              .then(() => setOpen(false))
              .catch(() => {});
          }}
        />
      </Sheet>
    </View>
  );
}
