import {
  claimedDraftUploads,
  createTicketDraft,
  draftConflictKeysForChange,
  draftFieldLabel,
  mergeTicketDraft,
  pruneDraftUploads,
  pruneResolutions,
  resolveTicketDraft,
  ticketDefaults,
  ticketDraftChanges,
  ticketDraftSchema,
  validateTicketDraft,
  type DraftChoice,
  type DraftConflict,
  type DraftConflictKey,
  type DraftResolutions,
  type TicketDraft,
} from "@kanvil/contracts/drafts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiError, type Ticket } from "@kanvil/contracts";
import { t } from "@kanvil/contracts/i18n";
import { z } from "zod";
import { api, useAllProjects, useIdentity, useOperation, useProjectAccess } from "./data.tsx";
import { Button, Confirm, ErrorNotice, Input, Textarea, reportError, useModalBusy } from "./ui.tsx";
import {
  Maximize2,
  Minimize2,
  RotateCcw,
  Bot,
  ListChecks,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { DialogClose } from "@/components/ui/dialog";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Toggle } from "@/components/ui/toggle";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { DraftConflicts } from "./components/draft-conflicts.tsx";
import { MarkdownField } from "./components/markdown-field.tsx";
import { TicketPicker } from "./components/ticket-picker.tsx";
import { ScheduleDates } from "./components/date-picker.tsx";
import { TagInput } from "./components/tag-input.tsx";
import { ProjectLabelProvider } from "./components/project-label-provider.tsx";
import {
  CustomFieldProperties,
  EpicProperty,
  ProjectProperty,
  TagsProperty,
  TicketProperty,
  parseStatus,
  statusValue,
  useCustomFields,
  useWorkflow,
} from "./components/ticket-property.tsx";
import { submitOnModEnter } from "./forms.ts";
import { useInlineUpload } from "./ticket-resources.tsx";
import { cn } from "@/lib/utils";

type Fields = typeof ticketDefaults;
const pill =
  "h-7 max-w-64 min-w-0 border border-transparent px-2 font-normal hover:border-border aria-pressed:border-border aria-pressed:bg-muted";

export function TicketEditor({
  projectId,
  ticket,
  initial,
  onSaved,
}: {
  projectId: string;
  ticket?: Ticket;
  initial?: Partial<Fields>;
  onSaved: (ticket: Ticket) => void;
}) {
  const setModalBusy = useModalBusy();
  const identity = useIdentity(),
    draftKey = `kanvil:${identity.id}:draft:${projectId}:${ticket?.id ?? `new:${initial?.parentId ?? ""}`}`;
  const [base, setBase] = useState(() => {
    const draft = createTicketDraft(ticket);
    return initial ? { ...draft, fields: { ...draft.fields, ...initial } } : draft;
  });
  const [initialLoaded] = useState(() => {
    try {
      const saved = ticketDraftSchema.safeParse(
        JSON.parse(localStorage.getItem(draftKey) ?? "null"),
      );
      if (saved.success) return { draft: saved.data, stored: true };
    } catch {
      /* An unreadable local draft must not prevent editing. */
    }
    return { draft: base, stored: false };
  });
  const [draft, setDraftState] = useState<TicketDraft>(initialLoaded.draft);
  const [hasStoredDraft, setHasStoredDraft] = useState(initialLoaded.stored);
  const [resolutions, setResolutions] = useState<DraftResolutions>({});
  const prevConflicts = useRef<DraftConflict[]>([]);
  const [mergedNotice, setMergedNotice] = useState<{
    version: number;
    fields: DraftConflictKey[];
  }>();
  const [discardMode, setDiscardMode] = useState<"draft" | "reload">();

  // The latest draft for handlers that finish after an await, such as a project change.
  const latest = useRef(draft);
  function setDraft(next: TicketDraft) {
    latest.current = next;
    setDraftState(next);
  }
  const expandedKey = "kanvil:composer-expanded";
  const [expanded, setExpanded] = useState(() => {
    try {
      return localStorage.getItem(expandedKey) === "1";
    } catch {
      return false;
    }
  });
  function toggleExpanded() {
    setExpanded((value) => {
      try {
        localStorage.setItem(expandedKey, value ? "0" : "1");
      } catch {
        /* The preference is optional. */
      }
      return !value;
    });
  }
  const [criteriaOpen, setCriteriaOpen] = useState(() => !!draft.fields.acceptanceCriteria);
  const [validationError, setValidationError] = useState<unknown>(),
    [storageError, setStorageError] = useState<unknown>(),
    [savedLocally, setSavedLocally] = useState(initialLoaded.stored),
    [createMore, setCreateMore] = useState(false),
    [created, setCreated] = useState<string>();
  const create = useOperation("create_ticket"),
    update = useOperation("update_ticket"),
    discard = useOperation("discard_upload"),
    cache = useQueryClient(),
    projects = useAllProjects().data,
    titleField = useRef<HTMLTextAreaElement>(null),
    submitting = useRef(false),
    [busy, setBusy] = useState(false),
    switches = useRef(0),
    [switching, setSwitching] = useState(false);

  const target = draft.projectId ?? projectId;
  const access = useProjectAccess(target);
  const customFields = useCustomFields(target);
  const workflow = useWorkflow(target);

  function persistDraft(next: TicketDraft) {
    setDraft(next);
    setCreated(undefined);
    try {
      localStorage.setItem(draftKey, JSON.stringify(next));
      setHasStoredDraft(true);
      setStorageError(undefined);
      setSavedLocally(true);
    } catch {
      setStorageError(new Error(t("detail.editor.storageUnavailable")));
      setSavedLocally(false);
    }
  }
  function removeStoredDraft() {
    try {
      localStorage.removeItem(draftKey);
    } catch {
      /* Nothing to clear when storage is unavailable. */
    }
  }
  function changeDraft(next: TicketDraft) {
    persistDraft(next);
  }
  function discardDraft() {
    removeStoredDraft();
    if (!ticket) discardUploads(latest.current.uploads);
    const fresh = ticket ? createTicketDraft(ticket) : base;
    setBase(fresh);
    setDraft(fresh);
    setHasStoredDraft(false);
    setSavedLocally(false);
    setResolutions({});
    setMergedNotice(undefined);
    setValidationError(undefined);
    update.reset();
    create.reset();
  }
  // Staged files the ticket will not claim. Unclaimed uploads also expire on the server, so a
  // failed discard needs no retry.
  function discardUploads(ids: string[]) {
    for (const uploadId of ids)
      discard.mutateAsync({ projectId: target, uploadId }).catch(() => {});
  }

  const merge = ticket
    ? mergeTicketDraft(draft, ticket, { customFields: customFields.data })
    : undefined;
  const resolved = merge ? resolveTicketDraft(merge, resolutions) : undefined;

  useEffect(() => {
    if (!ticket || !merge) return;
    if (merge.conflicts.length > 0) {
      const nextResolutions = pruneResolutions(prevConflicts.current, merge.conflicts, resolutions);
      prevConflicts.current = merge.conflicts;
      if (JSON.stringify(nextResolutions) !== JSON.stringify(resolutions))
        setResolutions(nextResolutions);
      setMergedNotice(undefined);
      return;
    }
    prevConflicts.current = [];
    if (Object.keys(resolutions).length) setResolutions({});
    if (!merge.diverged && !merge.needsBaseUpgrade) return;
    const nextDraft: TicketDraft = {
      fields: merge.merged,
      base: merge.server,
      version: merge.serverVersion,
      uploads: [],
    };
    setBase(createTicketDraft(ticket));
    latest.current = nextDraft;
    setDraftState(nextDraft);
    if (merge.autoMergedLocal.length > 0) {
      setCreated(undefined);
      try {
        localStorage.setItem(draftKey, JSON.stringify(nextDraft));
        setHasStoredDraft(true);
        setStorageError(undefined);
        setSavedLocally(true);
      } catch {
        setStorageError(new Error(t("detail.editor.storageUnavailable")));
        setSavedLocally(false);
      }
    } else if (hasStoredDraft) {
      try {
        localStorage.removeItem(draftKey);
      } catch {
        /* Nothing to clear when storage is unavailable. */
      }
      setHasStoredDraft(false);
      setSavedLocally(false);
    }
    if (merge.merged.acceptanceCriteria) setCriteriaOpen(true);
    if (merge.diverged && merge.autoMergedServer.length > 0 && merge.autoMergedLocal.length > 0)
      setMergedNotice({ version: merge.serverVersion, fields: merge.autoMergedServer });
  }, [ticket, merge, resolutions, hasStoredDraft, draftKey]);

  const setFields = (change: Partial<Fields>, customFieldId?: string) => {
    if (Object.keys(resolutions).length) {
      const touched = draftConflictKeysForChange(change, customFieldId);
      if (touched.some((key) => resolutions[key] === "server")) {
        const nextResolutions = { ...resolutions };
        for (const key of touched)
          if (nextResolutions[key] === "server") delete nextResolutions[key];
        setResolutions(nextResolutions);
      }
    }
    changeDraft({ ...latest.current, fields: { ...latest.current.fields, ...change } });
  };
  const set = <K extends keyof Fields>(key: K, value: Fields[K]) => setFields({ [key]: value });
  const setCustomField = (fieldId: string, value: Fields["customFields"][string]) => {
    const nextCustomFields = { ...latest.current.fields.customFields };
    if (value === null) delete nextCustomFields[fieldId];
    else nextCustomFields[fieldId] = value;
    setFields({ customFields: nextCustomFields }, fieldId);
  };
  const chooseConflict = (key: DraftConflictKey, choice: DraftChoice) => {
    setValidationError(undefined);
    setResolutions((current) => ({ ...current, [key]: choice }));
  };
  const applyChoices = () => {
    if (!resolved || !resolved.ready || !ticket) return;
    setBase(createTicketDraft(ticket));
    persistDraft(resolved.draft);
    setResolutions({});
    setValidationError(undefined);
    update.reset();
  };

  const workspaceOf = (id: string) => projects?.find((row) => row.id === id)?.workspaceId;
  // A new ticket may target another writable project; its parent and assignee must belong there.
  // The target applies at once, and submitting waits until the assignee is checked against the
  // latest choice, so a ticket never goes to the previous project or with a stale assignee.
  async function changeProject(next: string) {
    const switchId = ++switches.current;
    changeDraft({
      ...latest.current,
      projectId: next === projectId ? undefined : next,
      // A state and custom fields belong to one project; the status category carries over and the
      // new project's field defaults apply. An Epic carries over within its workspace.
      fields: {
        ...latest.current.fields,
        parentId: null,
        stateId: null,
        customFields: {},
        epicId: workspaceOf(next) === workspaceOf(target) ? latest.current.fields.epicId : null,
      },
    });
    setSwitching(true);
    let members: { userId: string }[] = [];
    try {
      members = await cache.ensureQueryData(api.query("list_members", { projectId: next }));
    } finally {
      if (switchId === switches.current) {
        const current = latest.current,
          { assigneeId } = current.fields;
        if (assigneeId && !members.some((member) => member.userId === assigneeId))
          changeDraft({ ...current, fields: { ...current.fields, assigneeId: null } });
        setSwitching(false);
      }
    }
  }
  const fields = resolved ? resolved.fields : draft.fields,
    hasConflicts = (merge?.conflicts.length ?? 0) > 0,
    unresolvedConflicts = (resolved?.unresolved.length ?? 0) > 0,
    dirty = ticket
      ? hasStoredDraft || hasConflicts || (merge?.autoMergedLocal.length ?? 0) > 0
      : JSON.stringify(draft.fields) !== JSON.stringify(base.fields) ||
        draft.projectId !== base.projectId ||
        draft.uploads.length > 0,
    pending = busy || create.isPending || update.isPending,
    blocked = pending || unresolvedConflicts || switching || !access.canWrite,
    automation = fields.automationReady || fields.scopes.length > 0 || !!fields.holdReason;

  // Files embedded in a new ticket's text are staged in its project until it is created.
  const inlineUpload = useInlineUpload(
    target,
    ticket
      ? { ticketId: ticket.id }
      : {
          onStaged: (uploadId) =>
            changeDraft({ ...latest.current, uploads: [...latest.current.uploads, uploadId] }),
        },
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // The ref also stops a second ⌘↵ that lands before the pending state renders.
    if (blocked || submitting.current) return;
    const validated = validateTicketDraft(fields, {
      serverTicket: ticket,
      customFields: customFields.data,
      workflowStates: workflow.data,
    });
    if (!validated.ok) {
      throw new Error(validated.issues[0]?.message ?? t("common.error.fallback"));
    }
    const values = validated.values;
    // Only the staged files the text still embeds become attachments; removed ones are discarded.
    const claimed = claimedDraftUploads(draft);
    submitting.current = true;
    setBusy(true);
    setModalBusy?.(true);
    try {
      let result: Ticket;
      if (ticket) {
        const expectedVersion = merge?.serverVersion ?? ticket.version;
        const changes = ticketDraftChanges(ticket, values, customFields.data);
        if (Object.keys(changes).length === 0) {
          removeStoredDraft();
          setHasStoredDraft(false);
          setSavedLocally(false);
          toast.success(t("detail.editor.saved", { key: ticket.key }));
          return onSaved(ticket);
        }
        try {
          result = await update.mutateAsync({
            projectId,
            ticketId: ticket.id,
            expectedVersion,
            changes,
          });
        } catch (error: unknown) {
          if (error instanceof ApiError && error.code === "version_conflict") {
            const refreshed = await cache.fetchQuery({
              ...api.query("get_ticket", { projectId, ticketId: ticket.id }),
              staleTime: 0,
            });
            if (refreshed.ticket.version > expectedVersion) {
              update.reset();
              setValidationError(undefined);
              return;
            }
          }
          throw error;
        }
      } else {
        result = await create
          .mutateAsync({ projectId: target, ...values, uploads: claimed })
          .catch((error: unknown) => {
            forgetExpired(error);
            throw error;
          });
      }
      if (!ticket) discardUploads(draft.uploads.filter((id) => !claimed.includes(id)));
      removeStoredDraft();
      setHasStoredDraft(false);
      if (ticket || !createMore) {
        toast.success(
          ticket
            ? t("detail.editor.saved", { key: result.key })
            : t("detail.editor.created", { key: result.key }),
        );
        return onSaved(result);
      }
      // Keep the project and reusable properties; the next ticket starts with a clean text. Text
      // already typed for it while this one saved stays and is saved as its draft. The footer
      // status announces the key, so no toast covers the footer on narrow screens.
      const current = latest.current.fields,
        typed = (key: "title" | "description" | "acceptanceCriteria") =>
          current[key] === fields[key] ? "" : current[key],
        next = {
          ...latest.current,
          uploads: latest.current.uploads.filter((id) => !draft.uploads.includes(id)),
          fields: {
            ...current,
            title: typed("title"),
            description: typed("description"),
            acceptanceCriteria: typed("acceptanceCriteria"),
          },
        };
      setBase({
        ...next,
        fields: { ...next.fields, title: "", description: "", acceptanceCriteria: "" },
      });
      if (next.fields.title || next.fields.description || next.fields.acceptanceCriteria)
        changeDraft(next);
      else {
        setDraft(next);
        setSavedLocally(false);
      }
      setCriteriaOpen(!!next.fields.acceptanceCriteria);
      setCreated(result.key);
      titleField.current?.focus();
    } finally {
      submitting.current = false;
      setBusy(false);
      setModalBusy?.(false);
    }
  }
  // An upload that expired or was discarded elsewhere cannot be claimed; drop it from the draft so
  // the next attempt can create the ticket without it.
  function forgetExpired(error: unknown) {
    const missing =
      error instanceof ApiError &&
      z.object({ uploads: z.array(z.string()) }).safeParse(error.details).data?.uploads;
    if (missing) changeDraft(pruneDraftUploads(latest.current, missing));
  }
  // Staged files belong to the target project, so it stays while the draft has any.
  const projectLocked = pending || draft.uploads.length > 0;
  const pills = (
    <div
      className="-mt-3 flex flex-wrap items-center gap-1"
      aria-label={t("detail.editor.properties")}
    >
      {!ticket && (
        <ProjectProperty
          value={target}
          disabled={projectLocked}
          onChange={(next) => void changeProject(next).catch(reportError)}
        />
      )}
      <TicketProperty
        property="status"
        projectId={target}
        value={statusValue(fields)}
        onChange={(value) => setFields(parseStatus(value))}
      />
      <TicketProperty
        property="priority"
        projectId={target}
        value={fields.priority}
        onChange={(priority) => set("priority", priority)}
      />
      <TicketProperty
        property="assignee"
        projectId={target}
        value={fields.assigneeId}
        onChange={(assignee) => set("assigneeId", assignee)}
      />
      <TicketProperty
        property="kind"
        projectId={target}
        value={fields.kind}
        onChange={(kind) => set("kind", kind)}
      />
      <TicketProperty
        property="difficulty"
        projectId={target}
        value={fields.difficulty}
        onChange={(difficulty) => set("difficulty", difficulty)}
      />
      <EpicProperty
        projectId={target}
        value={fields.epicId}
        onChange={(epic) => set("epicId", epic)}
      />
      <TagsProperty value={fields.labels} onChange={(value) => set("labels", value)} />
      <ScheduleDates variant="pill" value={fields} onChange={setFields} />
      <CustomFieldProperties
        variant="pill"
        projectId={target}
        values={fields.customFields}
        isNew={!ticket}
        onChange={setCustomField}
      />
      <TicketPicker
        variant="pill"
        label={t("detail.field.parentTicket")}
        placeholder={t("detail.field.parent")}
        projectId={target}
        value={fields.parentId}
        onChange={(value) => set("parentId", value)}
        exclude={ticket ? [ticket.id] : []}
      />
      <Toggle
        size="sm"
        className={cn(pill, "gap-1.5")}
        pressed={fields.automationReady}
        onPressedChange={(pressed) => set("automationReady", pressed)}
        aria-label={t("detail.editor.readyForAgents")}
        title={t("detail.editor.readyForAgentsHelp")}
      >
        <Bot className="size-3.5 text-muted-foreground" aria-hidden="true" />
        {fields.automationReady ? t("detail.editor.readyForAgents") : t("detail.editor.agents")}
      </Toggle>
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn(
                "size-7 border border-transparent hover:border-border",
                automation && "text-primary",
              )}
              aria-label={t("detail.editor.moreProperties")}
            />
          }
        >
          <SlidersHorizontal className="size-3.5" />
        </PopoverTrigger>
        <PopoverContent align="start" className="w-[min(24rem,calc(100vw-2rem))] p-4">
          <TagInput
            label={t("detail.field.scopes")}
            kind="scope"
            value={fields.scopes}
            onChange={(value) => set("scopes", value)}
          />
          <Input
            label={t("detail.field.holdReason")}
            value={fields.holdReason ?? ""}
            maxLength={2000}
            placeholder={t("detail.editor.holdPlaceholder")}
            onChange={(event) => set("holdReason", event.target.value || null)}
          />
          <p className="mb-0 text-xs text-muted-foreground">{t("detail.editor.claimsNote")}</p>
        </PopoverContent>
      </Popover>
    </div>
  );
  const form = (
    <form
      onSubmit={(event) => {
        setValidationError(undefined);
        void submit(event).catch(setValidationError);
      }}
      onKeyDown={submitOnModEnter}
      className="ticket-composer flex min-h-0 flex-1 flex-col"
      data-expanded={expanded}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="absolute top-2 right-11 hidden sm:inline-flex"
        aria-label={expanded ? t("detail.editor.restoreSize") : t("detail.editor.expand")}
        aria-pressed={expanded}
        disabled={pending}
        onClick={toggleExpanded}
      >
        {expanded ? <Minimize2 /> : <Maximize2 />}
      </Button>
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain",
          expanded && "lg:grid lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start",
        )}
      >
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-5 py-5 sm:px-8">
          {ticket && merge && hasConflicts && (
            <DraftConflicts
              projectId={target}
              draftVersion={draft.version}
              merge={merge}
              resolutions={resolutions}
              ready={resolved?.ready ?? false}
              disabled={pending}
              customFields={customFields.data}
              onChoose={chooseConflict}
              onApply={applyChoices}
              onRequestDiscard={() => setDiscardMode("reload")}
            />
          )}
          {mergedNotice && !hasConflicts && (
            <div
              role="status"
              className="flex items-center justify-between gap-2 border-y border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            >
              <span>
                {t("detail.editor.autoMerged", {
                  version: mergedNotice.version,
                  fields: mergedNotice.fields
                    .map((key) => draftFieldLabel(key, customFields.data))
                    .join(", "),
                })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("common.action.close")}
                onClick={() => setMergedNotice(undefined)}
              >
                <X />
              </Button>
            </div>
          )}
          <ErrorNotice error={validationError ?? create.error ?? update.error ?? storageError} />
          <div className="[&_[data-slot=field-label]]:sr-only">
            <Textarea
              label={t("detail.field.title")}
              rows={1}
              value={fields.title}
              onChange={(event) => set("title", event.target.value)}
              required
              maxLength={500}
              autoFocus
              ref={titleField}
              placeholder={t("detail.editor.titlePlaceholder")}
              className="field-sizing-content min-h-10 resize-none border-0 bg-transparent px-0 py-1 text-xl! font-semibold leading-snug shadow-none caret-primary focus-visible:ring-0 dark:bg-transparent"
            />
          </div>
          {!expanded && pills}
          <MarkdownField
            label={t("detail.field.description")}
            value={fields.description}
            onChange={(value) => set("description", value)}
            rows={8}
            variant="document"
            placeholder={t("detail.editor.descriptionPlaceholder")}
            onUpload={inlineUpload}
          />
          {criteriaOpen ? (
            <div className="relative">
              <MarkdownField
                label={t("detail.field.acceptanceCriteria")}
                value={fields.acceptanceCriteria}
                onChange={(value) => set("acceptanceCriteria", value)}
                rows={4}
                variant="document"
                maxLength={50000}
                placeholder={t("detail.editor.criteriaPlaceholder")}
                onUpload={inlineUpload}
              />
              {!fields.acceptanceCriteria && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="absolute top-5 right-24 text-muted-foreground"
                  aria-label={t("detail.editor.removeCriteria")}
                  onClick={() => setCriteriaOpen(false)}
                >
                  <X />
                </Button>
              )}
            </div>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-fit text-muted-foreground"
              onClick={() => setCriteriaOpen(true)}
            >
              <ListChecks />
              {t("detail.editor.addCriteria")}
            </Button>
          )}
        </div>
        {expanded && (
          <aside
            className="border-t bg-muted/20 p-5 lg:sticky lg:top-0 lg:min-h-full lg:border-t-0 lg:border-l"
            aria-label={t("detail.editor.properties")}
          >
            <div className="space-y-1">
              {!ticket && (
                <ProjectProperty
                  variant="row"
                  value={target}
                  disabled={projectLocked}
                  onChange={(next) => void changeProject(next).catch(reportError)}
                />
              )}
              <TicketProperty
                variant="row"
                property="status"
                projectId={target}
                value={statusValue(fields)}
                onChange={(value) => setFields(parseStatus(value))}
              />
              <TicketProperty
                variant="row"
                property="priority"
                projectId={target}
                value={fields.priority}
                onChange={(priority) => set("priority", priority)}
              />
              <TicketProperty
                variant="row"
                property="assignee"
                projectId={target}
                value={fields.assigneeId}
                onChange={(assignee) => set("assigneeId", assignee)}
              />
              <TicketProperty
                variant="row"
                property="kind"
                projectId={target}
                value={fields.kind}
                onChange={(kind) => set("kind", kind)}
              />
              <TicketProperty
                variant="row"
                property="difficulty"
                projectId={target}
                value={fields.difficulty}
                onChange={(difficulty) => set("difficulty", difficulty)}
              />
              <EpicProperty
                variant="row"
                projectId={target}
                value={fields.epicId}
                onChange={(epic) => set("epicId", epic)}
              />
              <ScheduleDates variant="row" value={fields} onChange={setFields} />
              <CustomFieldProperties
                variant="row"
                projectId={target}
                values={fields.customFields}
                isNew={!ticket}
                onChange={setCustomField}
              />
              <div className="grid grid-cols-[80px_minmax(0,1fr)] items-center gap-2">
                <span className="text-xs text-muted-foreground">{t("detail.editor.agents")}</span>
                <Toggle
                  size="sm"
                  className={cn(pill, "h-7 justify-start gap-1.5")}
                  pressed={fields.automationReady}
                  onPressedChange={(pressed) => set("automationReady", pressed)}
                  aria-label={t("detail.editor.readyForAgents")}
                >
                  <Bot className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  {fields.automationReady
                    ? t("detail.editor.readyForAgents")
                    : t("detail.editor.notReady")}
                </Toggle>
              </div>
            </div>
            <div className="mt-6 border-t pt-5">
              <TagInput
                label={t("detail.field.labels")}
                value={fields.labels}
                onChange={(value) => set("labels", value)}
              />
              <TicketPicker
                label={t("detail.field.parentTicket")}
                projectId={target}
                value={fields.parentId}
                onChange={(value) => set("parentId", value)}
                exclude={ticket ? [ticket.id] : []}
              />
              <TagInput
                label={t("detail.field.scopes")}
                kind="scope"
                value={fields.scopes}
                onChange={(value) => set("scopes", value)}
              />
              <Input
                label={t("detail.field.holdReason")}
                value={fields.holdReason ?? ""}
                maxLength={2000}
                placeholder={t("detail.editor.holdPlaceholder")}
                onChange={(event) => set("holdReason", event.target.value || null)}
              />
            </div>
          </aside>
        )}
      </div>
      <footer className="z-10 flex shrink-0 flex-wrap items-center justify-between gap-3 border-t bg-muted/40 px-5 py-3">
        <span className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          {created
            ? t("detail.editor.created", { key: created })
            : savedLocally
              ? t("detail.editor.savedLocally")
              : storageError
                ? t("detail.editor.notSavedLocally")
                : ""}
          {dirty && !hasConflicts && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={pending}
              onClick={() => setDiscardMode("draft")}
            >
              <RotateCcw />
              {t("detail.editor.discardDraft")}
            </Button>
          )}
        </span>
        <div className="flex items-center gap-2">
          {!ticket && (
            <label className="mr-2 flex items-center gap-2 text-xs text-muted-foreground">
              <Switch
                size="sm"
                checked={createMore}
                disabled={pending}
                onCheckedChange={setCreateMore}
              />
              {t("detail.editor.createMore")}
            </label>
          )}
          <DialogClose render={<Button type="button" disabled={pending} />}>
            {t("common.action.cancel")}
          </DialogClose>
          <Button type="submit" variant="default" disabled={blocked}>
            {pending ? <Spinner /> : null}
            {pending
              ? t("common.state.saving")
              : ticket
                ? t("detail.editor.save")
                : t("detail.editor.create")}
            {!pending && (
              <Kbd
                aria-hidden="true"
                className="ml-1 hidden border-transparent bg-primary-foreground/20 text-primary-foreground shadow-none sm:inline-flex"
              >
                ⌘↵
              </Kbd>
            )}
          </Button>
        </div>
      </footer>
      <Confirm
        open={!!discardMode}
        onOpenChange={(open) => {
          if (!open) setDiscardMode(undefined);
        }}
        trigger={false}
        danger
        label={
          discardMode === "reload"
            ? t("detail.editor.discardAndReload")
            : t("detail.editor.discardDraft")
        }
        description={
          ticket ? t("detail.editor.discardConfirm") : t("detail.editor.discardNewConfirm")
        }
        onConfirm={async () => {
          discardDraft();
          setDiscardMode(undefined);
        }}
      />
    </form>
  );
  return <ProjectLabelProvider projectId={target}>{form}</ProjectLabelProvider>;
}
