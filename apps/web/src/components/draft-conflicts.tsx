import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Check, RotateCcw } from "lucide-react";
import {
  difficulties,
  formatCustomFieldValue,
  kinds,
  priorities,
  type CustomField,
} from "@kanvil/contracts";
import {
  draftConstraintMessage,
  draftFieldLabel,
  isDraftCustomFieldValue,
  isDraftScheduleValue,
  isDraftStatusValue,
  type DraftChoice,
  type DraftConflict,
  type DraftConflictKey,
  type DraftMergeResult,
  type DraftResolutions,
} from "@kanvil/contracts/drafts";
import { t } from "@kanvil/contracts/i18n";
import { api } from "../data.tsx";
import { Button } from "../ui.tsx";
import { dayFormat } from "./date-picker.tsx";
import { TicketLink } from "./ticket-link.tsx";
import { PropertyValue, statusValue } from "./ticket-property.tsx";
import { TicketTags } from "./ticket-tags.tsx";
import { cn } from "@/lib/utils";

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function ParentTicketLabel({
  projectId,
  ticketId,
}: {
  projectId: string;
  ticketId: string | null;
}) {
  const parent = useQuery({
    ...api.query("get_ticket", { projectId, ticketId: ticketId ?? "" }),
    enabled: !!ticketId,
  });
  if (!ticketId)
    return <span className="text-muted-foreground">{t("ticket.picker.noParent")}</span>;
  return (
    <TicketLink
      projectId={projectId}
      ticketId={ticketId}
      ticket={parent.data?.ticket}
      className="wrap-anywhere"
    >
      {parent.data ? undefined : (
        <span className="text-muted-foreground">{t("ticket.picker.loading")}</span>
      )}
    </TicketLink>
  );
}

function ConflictValue({
  projectId,
  conflict,
  value,
  customFields,
}: {
  projectId: string;
  conflict: DraftConflict;
  value: unknown;
  customFields?: readonly CustomField[] | undefined;
}) {
  if (conflict.customFieldId) {
    const def = customFields?.find((field) => field.id === conflict.customFieldId);
    const formatted =
      def && isDraftCustomFieldValue(value)
        ? formatCustomFieldValue(def, value)
        : !isDraftCustomFieldValue(value) || value === null
          ? ""
          : Array.isArray(value)
            ? value.join(", ")
            : String(value);
    return formatted ? (
      <span className="wrap-anywhere">{formatted}</span>
    ) : (
      <span className="text-muted-foreground">{t("ticket.field.noValue")}</span>
    );
  }
  switch (conflict.key) {
    case "status":
      return isDraftStatusValue(value) ? (
        <PropertyValue projectId={projectId} property="status" value={statusValue(value)} />
      ) : null;
    case "priority": {
      const priority = priorities.find((item) => item === value);
      return priority ? (
        <PropertyValue projectId={projectId} property="priority" value={priority} />
      ) : null;
    }
    case "kind": {
      const kind = kinds.find((item) => item === value);
      return kind ? <PropertyValue projectId={projectId} property="kind" value={kind} /> : null;
    }
    case "difficulty": {
      const difficulty =
        value === null ? null : (difficulties.find((item) => item === value) ?? null);
      return <PropertyValue projectId={projectId} property="difficulty" value={difficulty} />;
    }
    case "assigneeId":
      return value === null || typeof value === "string" ? (
        <PropertyValue projectId={projectId} property="assignee" value={value} />
      ) : null;
    case "epicId":
      return value === null || typeof value === "string" ? (
        <PropertyValue projectId={projectId} property="epic" value={value} />
      ) : null;
    case "parentId":
      return (
        <ParentTicketLabel
          projectId={projectId}
          ticketId={typeof value === "string" ? value : null}
        />
      );
    case "labels":
    case "scopes": {
      const tags = isStringList(value) ? value : [];
      return tags.length ? (
        <TicketTags
          tags={tags}
          label={conflict.key === "scopes" ? t("detail.field.scopes") : t("detail.field.labels")}
          variant={conflict.key === "scopes" ? "outline" : "secondary"}
        />
      ) : (
        <span className="text-muted-foreground">{t("common.state.none")}</span>
      );
    }
    case "automationReady":
      return <span>{value ? t("detail.editor.readyForAgents") : t("detail.editor.notReady")}</span>;
    case "archived":
      return <span>{value ? t("detail.page.archived") : t("ticket.field.unchecked")}</span>;
    case "schedule": {
      if (!isDraftScheduleValue(value)) return null;
      const start = value.startAt
        ? dayFormat.format(new Date(value.startAt))
        : t("common.state.none");
      const due = value.dueAt ? dayFormat.format(new Date(value.dueAt)) : t("common.state.none");
      return (
        <span className="wrap-anywhere">
          {t("ticket.date.start")}: {start} · {t("ticket.date.due")}: {due}
        </span>
      );
    }
    case "title":
    case "description":
    case "acceptanceCriteria":
    case "holdReason": {
      const text = typeof value === "string" ? value : "";
      return text ? (
        <div className="max-h-36 overflow-y-auto whitespace-pre-wrap wrap-anywhere">{text}</div>
      ) : (
        <span className="text-muted-foreground">{t("common.state.none")}</span>
      );
    }
    default:
      return null;
  }
}

export function DraftConflicts({
  projectId,
  draftVersion,
  merge,
  resolutions,
  ready,
  disabled,
  customFields,
  onChoose,
  onApply,
  onRequestDiscard,
}: {
  projectId: string;
  draftVersion?: number | undefined;
  merge: DraftMergeResult;
  resolutions: DraftResolutions;
  ready: boolean;
  disabled: boolean;
  customFields?: readonly CustomField[] | undefined;
  onChoose: (key: DraftConflictKey, choice: DraftChoice) => void;
  onApply: () => void;
  onRequestDiscard: () => void;
}) {
  const summary = merge.missingBase
    ? t("detail.editor.conflictMissingBase", {
        version: merge.serverVersion,
        count: merge.conflicts.length,
      })
    : t("detail.editor.conflictSummary", {
        from: draftVersion ?? 1,
        to: merge.serverVersion,
        count: merge.conflicts.length,
      });
  const autoMergedNote = merge.autoMergedServer.length
    ? t("detail.editor.conflictAutoMerged", { count: merge.autoMergedServer.length })
    : "";

  return (
    <section
      aria-label={t("detail.editor.conflictRegion")}
      className="border-y border-[var(--warning)]/40 bg-[var(--warning)]/5 px-4 py-3 animate-in fade-in-0"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle
          className="mt-0.5 size-4 shrink-0 text-[var(--warning)]"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="m-0 text-sm font-medium text-foreground">{t("detail.editor.staleTitle")}</p>
          <p className="m-0 text-xs text-muted-foreground">
            {summary}
            {autoMergedNote ? ` ${autoMergedNote}` : ""}
          </p>
        </div>
      </div>

      <div className="mt-3 divide-y divide-border">
        {merge.conflicts.map((conflict) => {
          const label = draftFieldLabel(conflict.key, customFields);
          const choice = resolutions[conflict.key];
          const constraint = draftConstraintMessage(conflict.constraint);
          return (
            <fieldset
              key={conflict.key}
              className="m-0 min-w-0 border-0 p-0 py-3 first:pt-2 last:pb-1"
            >
              <legend className="mb-2 flex flex-wrap items-baseline gap-2 p-0 text-xs font-medium text-foreground">
                <span>{label}</span>
                {constraint && <span className="font-normal text-destructive">{constraint}</span>}
              </legend>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div
                  className={cn(
                    "min-w-0 border-l-2 py-1.5 pl-3 transition-colors",
                    choice === "local" ? "border-primary bg-primary/5" : "border-border",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
                      {t("detail.editor.yourDraft")}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant={choice === "local" ? "default" : "outline"}
                      aria-pressed={choice === "local"}
                      disabled={disabled}
                      onClick={() => onChoose(conflict.key, "local")}
                    >
                      {choice === "local" && <Check className="size-3" aria-hidden="true" />}
                      {t("detail.editor.keepMine")}
                    </Button>
                  </div>
                  <div className="mt-1.5 min-w-0 text-xs text-foreground">
                    <ConflictValue
                      projectId={projectId}
                      conflict={conflict}
                      value={conflict.local}
                      customFields={customFields}
                    />
                  </div>
                </div>
                <div
                  className={cn(
                    "min-w-0 border-l-2 py-1.5 pl-3 transition-colors",
                    choice === "server" ? "border-primary bg-primary/5" : "border-border",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
                      {t("detail.editor.serverVersion", { version: merge.serverVersion })}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant={choice === "server" ? "default" : "outline"}
                      aria-pressed={choice === "server"}
                      disabled={disabled}
                      onClick={() => onChoose(conflict.key, "server")}
                    >
                      {choice === "server" && <Check className="size-3" aria-hidden="true" />}
                      {t("detail.editor.useCurrent")}
                    </Button>
                  </div>
                  <div className="mt-1.5 min-w-0 text-xs text-foreground">
                    <ConflictValue
                      projectId={projectId}
                      conflict={conflict}
                      value={conflict.server}
                      customFields={customFields}
                    />
                  </div>
                </div>
              </div>
            </fieldset>
          );
        })}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!ready || disabled}
          onClick={onApply}
        >
          {t("detail.editor.applyChoices")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={onRequestDiscard}
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          {t("detail.editor.discardAndReload")}
        </Button>
      </div>
    </section>
  );
}
