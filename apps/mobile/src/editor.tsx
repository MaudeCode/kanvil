import { View, type ScrollView } from "react-native";
import { ProjectIcon } from "./project-icon.tsx";
import { labelOptions } from "./ticket-values.tsx";
import { TicketProperties } from "./ticket-properties.tsx";
import { useEffect, useState, useRef, type ComponentRef } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  capabilitiesOf,
  difficulties,
  difficultyLabels,
  formatCustomFieldValue,
  kinds,
  kindLabels,
  priorities,
  priorityLabels,
  stateLabels,
  states,
  type CustomField,
  type Ticket,
  type WorkflowState,
} from "@kanvil/contracts";
import { formatDate, t } from "@kanvil/contracts/i18n";
import {
  createTicketDraft,
  draftConflictKeysForChange,
  draftConstraintMessage,
  draftFieldLabel,
  isDraftCustomFieldValue,
  isDraftScheduleValue,
  isDraftStatusValue,
  mergeTicketDraft,
  resolveTicketDraft,
  splitTags,
  type DraftChoice,
  type DraftConflict,
  type DraftConflictKey,
  type DraftResolutions,
  type TicketDraft,
} from "@kanvil/contracts/drafts";
import {
  discardNativeDraft,
  draftStorageKey,
  loadNativeDraft,
  reconcileNativeDraft,
  saveNativeDraft,
  submitNativeDraft,
} from "./editor-draft.ts";
import {
  useConnection,
  useIdentity,
  useOperation,
  useAllProjects,
  useProjectAccess,
} from "./data.tsx";
import {
  Body,
  Button,
  Check,
  Choice,
  ErrorNotice,
  Field,
  Loading,
  Screen,
  Section,
  Sheet,
  DateField,
  CustomFieldInput,
  MarkdownField,
  TicketPicker,
  TicketTags,
  usePalette,
} from "./ui.tsx";
import type { ScreenProps } from "./navigation.ts";

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function formatConflictValue(
  conflict: DraftConflict,
  value: unknown,
  context: {
    customFields?: readonly CustomField[] | undefined;
    workflow?: readonly WorkflowState[] | undefined;
    members?: readonly { userId: string; name: string }[] | undefined;
  },
): string {
  if (conflict.customFieldId) {
    const def = context.customFields?.find((field) => field.id === conflict.customFieldId);
    if (def && isDraftCustomFieldValue(value))
      return formatCustomFieldValue(def, value) || t("ticket.field.noValue");
    if (!isDraftCustomFieldValue(value) || value === null) return t("ticket.field.noValue");
    return Array.isArray(value) ? value.join(", ") : String(value);
  }
  switch (conflict.key) {
    case "status": {
      if (!isDraftStatusValue(value)) return t("common.state.none");
      const matched = value.stateId
        ? context.workflow?.find((state) => state.id === value.stateId)
        : undefined;
      if (matched) return matched.name;
      const status = states.find((item) => item === value.status);
      return status ? stateLabels[status] : value.status;
    }
    case "priority": {
      const priority = priorities.find((item) => item === value);
      return priority ? priorityLabels[priority] : t("common.state.none");
    }
    case "kind": {
      const kind = kinds.find((item) => item === value);
      return kind ? kindLabels[kind] : t("common.state.none");
    }
    case "difficulty": {
      const difficulty = difficulties.find((item) => item === value);
      return difficulty ? difficultyLabels[difficulty] : t("common.difficulty.none");
    }
    case "assigneeId": {
      if (typeof value !== "string" || !value) return t("common.state.unassigned");
      return context.members?.find((member) => member.userId === value)?.name ?? value;
    }
    case "parentId":
      return typeof value === "string" && value ? value : t("ticket.picker.noParent");
    case "epicId":
      return typeof value === "string" && value ? value : t("ticket.property.noEpic");
    case "labels":
    case "scopes": {
      const tags = isStringList(value) ? value : [];
      return tags.length ? tags.join(", ") : t("common.state.none");
    }
    case "automationReady":
      return value ? t("detail.editor.readyForAgents") : t("detail.editor.notReady");
    case "archived":
      return value ? t("detail.page.archived") : t("ticket.field.unchecked");
    case "schedule": {
      if (!isDraftScheduleValue(value)) return t("common.state.none");
      const start = value.startAt ? formatDate(value.startAt) : t("common.state.none");
      const due = value.dueAt ? formatDate(value.dueAt) : t("common.state.none");
      return `${t("ticket.date.start")}: ${start} · ${t("ticket.date.due")}: ${due}`;
    }
    case "title":
    case "description":
    case "acceptanceCriteria":
    case "holdReason":
      return typeof value === "string" && value ? value : t("common.state.none");
    default:
      return t("common.state.none");
  }
}

export function EditTicket({ route, navigation }: ScreenProps<"Edit">) {
  const { api } = useConnection(),
    { projectId, ticketId } = route.params;
  const current = useQuery({
    ...api.query("get_ticket", { projectId, ticketId: ticketId ?? "new" }),
    enabled: !!ticketId,
  });
  if (ticketId && current.isPending) return <Loading />;
  if (ticketId && !current.data)
    return (
      <Screen>
        <ErrorNotice
          error={current.error}
          retrying={current.isFetching}
          onRetry={() => {
            void current.refetch();
          }}
        />
      </Screen>
    );
  return (
    <Editor
      key={`${projectId}:${ticketId ?? "new"}`}
      projectId={projectId}
      {...(current.data ? { ticket: current.data.ticket } : {})}
      onSaved={(ticket) => {
        if (ticketId) navigation.goBack();
        else navigation.replace("Ticket", { projectId: ticket.projectId, ticketId: ticket.id });
      }}
    />
  );
}
function Editor({
  projectId: initialProjectId,
  ticket,
  onSaved,
}: {
  projectId: string;
  ticket?: Ticket;
  onSaved: (ticket: Ticket) => void;
}) {
  const { api, prefix } = useConnection(),
    identity = useIdentity(),
    cache = useQueryClient(),
    color = usePalette();
  const key = draftStorageKey(
    prefix,
    identity.id,
    ticket?.projectId ?? initialProjectId,
    ticket?.id,
  );
  const [initialTicket] = useState(ticket);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [draft, setDraft] = useState<TicketDraft>(() => createTicketDraft(ticket)),
    [storedDraft, setStoredDraft] = useState(false),
    [ready, setReady] = useState(false),
    [error, setError] = useState<unknown>(),
    [saving, setSaving] = useState(false),
    [discardMode, setDiscardMode] = useState<"draft" | "reload">(),
    [resolutions, setResolutions] = useState<DraftResolutions>({}),
    [mergedNotice, setMergedNotice] = useState<{
      version: number;
      fields: DraftConflictKey[];
    }>();
  const prevConflicts = useRef<DraftConflict[]>([]);
  const [createMore, setCreateMore] = useState(false);
  const [scopesText, setScopesText] = useState(draft.fields.scopes.join(", "));
  const create = useOperation("create_ticket"),
    update = useOperation("update_ticket");
  const projectId = ticket?.projectId ?? draft.projectId ?? initialProjectId;
  const projects = useAllProjects(),
    access = useProjectAccess(projectId);
  const customFields = useQuery(api.query("list_custom_fields", { projectId }));
  const workflow = useQuery(api.query("list_workflow_states", { projectId }));
  const members = useQuery(api.query("list_members", { projectId }));
  const catalog = useQuery(api.query("list_project_labels", { projectId }));

  useEffect(() => {
    let mounted = true;
    void loadNativeDraft(AsyncStorage, key, initialTicket)
      .then((loaded) => {
        if (mounted) {
          setDraft(loaded.draft);
          setStoredDraft(loaded.stored);
          setScopesText(loaded.draft.fields.scopes.join(", "));
          setReady(true);
        }
      })
      .catch((cause: unknown) => {
        if (mounted) {
          setError(cause);
          setReady(true);
        }
      });
    return () => {
      mounted = false;
    };
    // The draft belongs to this editor instance; incoming versions must not replace it directly.
  }, [key, initialTicket]);

  const merge =
    ready && ticket
      ? mergeTicketDraft(draft, ticket, { customFields: customFields.data })
      : undefined;
  const resolved = merge ? resolveTicketDraft(merge, resolutions) : undefined;

  useEffect(() => {
    if (!ready || !ticket || !merge) return undefined;
    let active = true;
    void reconcileNativeDraft(AsyncStorage, key, {
      draft,
      stored: storedDraft,
      ticket,
      previousConflicts: prevConflicts.current,
      resolutions,
      customFields: customFields.data,
    })
      .then((result) => {
        if (!active) return;
        if (result.merge.conflicts.length > 0) {
          prevConflicts.current = result.merge.conflicts;
          if (JSON.stringify(result.resolutions) !== JSON.stringify(resolutions))
            setResolutions(result.resolutions);
          setMergedNotice(undefined);
          return;
        }
        prevConflicts.current = [];
        if (Object.keys(resolutions).length) setResolutions({});
        if (!result.changed) return;
        setDraft(result.draft);
        setStoredDraft(result.stored);
        setScopesText(result.draft.fields.scopes.join(", "));
        if (result.mergedServerFields.length)
          setMergedNotice({
            version: result.merge.serverVersion,
            fields: result.mergedServerFields,
          });
      })
      .catch((cause: unknown) => {
        if (active) setError(cause);
      });
    return () => {
      active = false;
    };
  }, [ready, ticket, draft, storedDraft, merge, resolutions, customFields.data, key]);

  function change(next: TicketDraft) {
    setDraft(next);
    setStoredDraft(true);
    setError(undefined);
    void saveNativeDraft(AsyncStorage, key, next).catch(setError);
  }
  function updateFields(changes: Partial<TicketDraft["fields"]>, customFieldId?: string) {
    if (Object.keys(resolutions).length) {
      const touched = draftConflictKeysForChange(changes, customFieldId);
      if (touched.some((item) => resolutions[item] === "server")) {
        const nextResolutions = { ...resolutions };
        for (const item of touched)
          if (nextResolutions[item] === "server") delete nextResolutions[item];
        setResolutions(nextResolutions);
      }
    }
    change({ ...draft, fields: { ...draft.fields, ...changes } });
  }
  const set = <K extends keyof TicketDraft["fields"]>(field: K, value: TicketDraft["fields"][K]) =>
    updateFields({ [field]: value });

  const chooseConflict = (conflictKey: DraftConflictKey, choice: DraftChoice) => {
    setError(undefined);
    setResolutions((current) => ({ ...current, [conflictKey]: choice }));
  };
  const applyChoices = () => {
    if (!resolved || !resolved.ready) return;
    change(resolved.draft);
    setScopesText(resolved.draft.fields.scopes.join(", "));
    setResolutions({});
    setError(undefined);
    update.reset();
  };

  async function confirmDiscard() {
    try {
      const fresh = await discardNativeDraft(AsyncStorage, key, ticket);
      setDraft(fresh);
      setStoredDraft(false);
      setScopesText(fresh.fields.scopes.join(", "));
      setResolutions({});
      setMergedNotice(undefined);
      setError(undefined);
      update.reset();
      create.reset();
      setDiscardMode(undefined);
    } catch (cause) {
      setError(cause);
    } finally {
      setSaving(false);
    }
  }

  async function save() {
    if (saving) return;
    setError(undefined);
    setSaving(true);
    try {
      const outcome = await submitNativeDraft({
        storage: AsyncStorage,
        key,
        projectId,
        draft: {
          ...draft,
          fields: {
            ...draft.fields,
            scopes: splitTags(scopesText),
          },
        },
        resolutions,
        ticket,
        customFields: customFields.data,
        workflowStates: workflow.data,
        create: (input) => create.mutateAsync(input),
        update: (input) => update.mutateAsync(input),
        ...(ticket
          ? {
              refetchTicket: async () => {
                const refreshed = await cache.fetchQuery({
                  ...api.query("get_ticket", { projectId, ticketId: ticket.id }),
                  staleTime: 0,
                });
                return refreshed.ticket;
              },
            }
          : {}),
      });
      if (outcome.kind === "conflict") {
        update.reset();
        return;
      }
      setStoredDraft(false);
      if (!ticket && createMore) {
        const next: TicketDraft = {
          fields: { ...draft.fields, title: "", description: "", acceptanceCriteria: "" },
          projectId,
          uploads: [],
        };
        setDraft(next);
        setScopesText(next.fields.scopes.join(", "));
        scroll.current?.scrollTo({ y: 0, animated: true });
      } else onSaved(outcome.ticket);
    } catch (cause) {
      setError(cause);
    } finally {
      setSaving(false);
    }
  }

  if (!ready) return <Loading />;
  const fields = resolved ? resolved.fields : draft.fields,
    hasConflicts = (merge?.conflicts.length ?? 0) > 0,
    unresolvedConflicts = (resolved?.unresolved.length ?? 0) > 0,
    dirty = ticket
      ? storedDraft || hasConflicts || (merge?.autoMergedLocal.length ?? 0) > 0
      : storedDraft;
  const propertySummary = [
    fields.parentId ? t("detail.field.parentTicket") : "",
    fields.startAt ? t("ticket.date.start") : "",
    fields.dueAt ? t("ticket.date.due") : "",
    fields.scopes.length ? fields.scopes.join(", ") : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const conflictSummary = merge
    ? merge.missingBase
      ? t("detail.editor.conflictMissingBase", {
          version: merge.serverVersion,
          count: merge.conflicts.length,
        })
      : t("detail.editor.conflictSummary", {
          from: draft.version ?? 1,
          to: merge.serverVersion,
          count: merge.conflicts.length,
        })
    : "";

  return (
    <Screen form scrollRef={scroll}>
      {ticket && merge && hasConflicts && (
        <View
          accessibilityLabel={t("detail.editor.conflictRegion")}
          style={{
            borderTopWidth: 1,
            borderBottomWidth: 1,
            borderColor: color.line,
            paddingVertical: 12,
            gap: 12,
          }}
        >
          <View style={{ gap: 4 }}>
            <Body strong>{t("detail.editor.staleTitle")}</Body>
            <Body muted small>
              {conflictSummary}
              {merge.autoMergedServer.length
                ? ` ${t("detail.editor.conflictAutoMerged", { count: merge.autoMergedServer.length })}`
                : ""}
            </Body>
          </View>
          {merge.conflicts.map((conflict) => {
            const label = draftFieldLabel(conflict.key, customFields.data);
            const choice = resolutions[conflict.key];
            const constraint = draftConstraintMessage(conflict.constraint);
            const formatContext = {
              customFields: customFields.data,
              workflow: workflow.data,
              members: members.data,
            };
            const localText = formatConflictValue(conflict, conflict.local, formatContext);
            const serverText = formatConflictValue(conflict, conflict.server, formatContext);
            return (
              <View
                key={conflict.key}
                accessibilityLabel={label}
                style={{
                  borderTopWidth: 1,
                  borderTopColor: color.line,
                  paddingTop: 10,
                  gap: 8,
                }}
              >
                <Body strong small>
                  {label}
                </Body>
                {constraint ? (
                  <Body muted small>
                    {constraint}
                  </Body>
                ) : null}
                <View
                  style={{
                    borderLeftWidth: 2,
                    borderLeftColor: choice === "local" ? color.accent : color.line,
                    paddingLeft: 10,
                    gap: 4,
                  }}
                >
                  <Body muted small>
                    {t("detail.editor.yourDraft")}
                  </Body>
                  <Body small>{localText}</Body>
                  <Button
                    compact
                    selected={choice === "local"}
                    title={t("detail.editor.keepMine")}
                    accessibilityLabel={`${label}: ${t("detail.editor.keepMine")}`}
                    onPress={() => chooseConflict(conflict.key, "local")}
                  />
                </View>
                <View
                  style={{
                    borderLeftWidth: 2,
                    borderLeftColor: choice === "server" ? color.accent : color.line,
                    paddingLeft: 10,
                    gap: 4,
                  }}
                >
                  <Body muted small>
                    {t("detail.editor.serverVersion", { version: merge.serverVersion })}
                  </Body>
                  <Body small>{serverText}</Body>
                  <Button
                    compact
                    selected={choice === "server"}
                    title={t("detail.editor.useCurrent")}
                    accessibilityLabel={`${label}: ${t("detail.editor.useCurrent")}`}
                    onPress={() => chooseConflict(conflict.key, "server")}
                  />
                </View>
              </View>
            );
          })}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button
              compact
              disabled={!resolved?.ready || update.isPending}
              title={t("detail.editor.applyChoices")}
              onPress={applyChoices}
            />
            <Button
              compact
              danger
              disabled={update.isPending}
              title={t("detail.editor.discardAndReload")}
              onPress={() => setDiscardMode("reload")}
            />
          </View>
        </View>
      )}
      {mergedNotice && !hasConflicts && (
        <Body muted small>
          {t("detail.editor.autoMerged", {
            version: mergedNotice.version,
            fields: mergedNotice.fields
              .map((item) => draftFieldLabel(item, customFields.data))
              .join(", "),
          })}
        </Body>
      )}
      <ErrorNotice error={error ?? create.error ?? update.error} />
      <Field
        label={t("native.editor.title")}
        labelHidden
        variant="title"
        placeholder={t("native.editor.title")}
        value={fields.title}
        onChangeText={(value) => set("title", value)}
        maxLength={500}
        multiline
      />
      <TicketProperties
        compact
        projectId={projectId}
        value={fields}
        onChange={(changes) => updateFields(changes)}
        disabled={!access.canWrite}
        leading={
          !ticket && (
            <Choice
              label={t("ticket.project.label")}
              value={projectId}
              compact
              options={(projects.data ?? [])
                .filter(
                  (project) =>
                    !project.archivedAt &&
                    (identity.admin || capabilitiesOf(project).includes("ticket.write")),
                )
                .map((project) => ({
                  value: project.id,
                  label: project.name,
                  leading: <ProjectIcon project={project} size={18} />,
                }))}
              onChange={(next) => {
                change({
                  ...draft,
                  projectId: next,
                  fields: {
                    ...draft.fields,
                    stateId: null,
                    parentId: null,
                    assigneeId: null,
                    labels: [],
                    customFields: {},
                  },
                });
              }}
            />
          )
        }
      >
        <Choice
          label={t("ticket.tags.labels")}
          compact
          value=""
          selected={fields.labels}
          summary={
            fields.labels.length ? (
              <TicketTags projectId={projectId} tags={fields.labels} />
            ) : undefined
          }
          options={labelOptions(catalog.data ?? [])}
          onChange={() => {}}
          onToggle={(label) => {
            const next = fields.labels.includes(label)
              ? fields.labels.filter((value) => value !== label)
              : [...fields.labels, label];
            set("labels", next);
          }}
        />
      </TicketProperties>
      <MarkdownField
        label={t("native.detail.description")}
        status={
          storedDraft ? (
            <Body muted small>
              {t("detail.editor.savedLocally")}
            </Body>
          ) : undefined
        }
        value={fields.description}
        onChangeText={(value) => set("description", value)}
        maxLength={100000}
      />
      <Section
        title={t("native.detail.acceptanceCriteria")}
        collapsible
        initiallyOpen={!!fields.acceptanceCriteria}
      >
        <MarkdownField
          labelHidden
          label={t("native.detail.acceptanceCriteria")}
          value={fields.acceptanceCriteria}
          onChangeText={(value) => set("acceptanceCriteria", value)}
          maxLength={50000}
        />
      </Section>
      <Section
        title={t("detail.editor.moreProperties")}
        collapsible
        summary={
          propertySummary ? (
            <Body muted small>
              {propertySummary}
            </Body>
          ) : undefined
        }
      >
        <Field
          label={t("native.editor.scopes")}
          value={scopesText}
          onChangeText={(value) => {
            setScopesText(value);
            set("scopes", splitTags(value));
          }}
        />
        <TicketPicker
          label={t("detail.field.parentTicket")}
          projectId={projectId}
          value={fields.parentId}
          {...(ticket ? { excludeId: ticket.id } : {})}
          onChange={(value) => set("parentId", value)}
        />
        <DateField
          label={t("ticket.date.start")}
          value={fields.startAt}
          dayBoundary="start"
          bounds={{ to: fields.dueAt }}
          onChange={(value) => set("startAt", value)}
        />
        <DateField
          label={t("ticket.date.due")}
          value={fields.dueAt}
          dayBoundary="end"
          bounds={{ from: fields.startAt }}
          onChange={(value) => set("dueAt", value)}
        />
        {customFields.data?.map((field) => (
          <CustomFieldInput
            key={field.id}
            field={field}
            value={fields.customFields[field.id]}
            onChange={(value) => {
              const nextCustomFields = { ...draft.fields.customFields };
              if (value === null) delete nextCustomFields[field.id];
              else nextCustomFields[field.id] = value;
              updateFields({ customFields: nextCustomFields }, field.id);
            }}
          />
        ))}
        <Check
          label={t("native.editor.automationReady")}
          checked={fields.automationReady}
          onChange={(value) => set("automationReady", value)}
        />
        <Field
          label={t("native.editor.holdReason")}
          value={fields.holdReason ?? ""}
          onChangeText={(value) => set("holdReason", value || null)}
          maxLength={2000}
        />
      </Section>
      {dirty && !hasConflicts && (
        <Button
          title={t("detail.editor.discardDraft")}
          danger
          onPress={() => setDiscardMode("draft")}
        />
      )}
      <Sheet
        title={
          discardMode === "reload"
            ? t("detail.editor.discardAndReload")
            : t("detail.editor.discardDraft")
        }
        open={!!discardMode}
        onClose={() => setDiscardMode(undefined)}
      >
        <Body muted>
          {ticket ? t("detail.editor.discardConfirm") : t("detail.editor.discardNewConfirm")}
        </Body>
        <Button
          title={
            discardMode === "reload"
              ? t("detail.editor.discardAndReload")
              : t("detail.editor.discardDraft")
          }
          danger
          onPress={() => {
            void confirmDiscard();
          }}
        />
      </Sheet>

      <Button
        title={t("native.editor.save")}
        primary
        disabled={
          unresolvedConflicts ||
          saving ||
          create.isPending ||
          update.isPending ||
          !access.canWrite ||
          !fields.title.trim()
        }
        onPress={() => {
          void save();
        }}
      />
      {!ticket && (
        <Check
          label={t("detail.editor.createMore")}
          checked={createMore}
          onChange={setCreateMore}
        />
      )}
    </Screen>
  );
}
