import { sharedTicketValue as shared } from "@kanvil/contracts/drafts";
import { useEffect, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Ellipsis,
  ListTodo,
  RefreshCw,
  Rows3,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Trans } from "react-i18next";
import { stateLabels, type TicketListRow } from "@kanvil/contracts";
import { t } from "@kanvil/contracts/i18n";
import { useQueryClient } from "@tanstack/react-query";
import { api, useOperation, useProjectAccess } from "../data.tsx";
import { IconButton, Confirm, reportError } from "../ui.tsx";
import {
  bulkBatchSize,
  planInitialBulkBatches,
  planRecoveryBulkBatches,
  runBulkTicketUpdate,
  type BulkBatch,
  type BulkEdit,
  type BulkProgress,
  type BulkRecovery,
} from "../lib/bulk-edit.ts";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  CustomFieldProperty,
  EpicProperty,
  editEpics,
  TagsProperty,
  TicketProperty,
  useCustomFields,
  propertyChange,
  propertyIcons,
  propertyLabels,
  propertyOf,
  propertyOrder,
  type TicketChange,
} from "./ticket-property.tsx";
import { DatePicker, endOfDay } from "./date-picker.tsx";

// Narrow screens keep only the icons; each control's accessible name still says what it edits.
const wideText = "max-sm:hidden";

// Floats above the list so selecting never shifts rows; every action applies immediately.
export function TicketSelectionToolbar({
  projectId,
  selected,
  total,
  collection,
  incomplete = false,
  onClear,
  onDeselect,
  onActiveChange,
}: {
  projectId: string;
  selected: TicketListRow[];
  // How many tickets the list shows, so a partial selection reads as such.
  total: number;
  // Names where the selection comes from in confirmations, such as "Kanvil (2 Done)".
  collection: string;
  incomplete?: boolean;
  onClear: () => void;
  onDeselect: (ids: readonly string[]) => void;
  onActiveChange?: (active: boolean) => void;
}) {
  const cache = useQueryClient(),
    remove = useOperation("bulk_delete_tickets"),
    [busy, setBusy] = useState(false),
    [progress, setProgress] = useState<BulkProgress | null>(null),
    [recovery, setRecovery] = useState<BulkRecovery | null>(null),
    [confirming, setConfirming] = useState<"archive" | "delete" | null>(null);
  const access = useProjectAccess(projectId, !!projectId);
  const fields = useCustomFields(projectId);
  const activeRecovery =
    recovery &&
    recovery.projectId === projectId &&
    (busy ||
      incomplete ||
      ((!!recovery.uncertain || selected.length > 0) &&
        selected.every((ticket) => recovery.remainingIds.includes(ticket.id))))
      ? recovery
      : null;
  const keepMounted = busy || !!activeRecovery;
  useEffect(() => {
    onActiveChange?.(keepMounted);
  }, [keepMounted, onActiveChange]);
  useEffect(() => () => onActiveChange?.(false), [onActiveChange]);
  if (!selected.length && !keepMounted) return null;

  const selectedById = new Map(selected.map((ticket) => [ticket.id, ticket]));
  const uncertainCount = activeRecovery?.uncertain?.tickets.length ?? 0;
  const uncertainIds = new Set(
    activeRecovery?.uncertain?.tickets.map((item) => item.ticketId) ?? [],
  );
  const unstartedSelectedCount = activeRecovery
    ? activeRecovery.remainingIds.filter((id) => !uncertainIds.has(id) && selectedById.has(id))
        .length
    : 0;
  const remainingCount = uncertainCount + unstartedSelectedCount;

  const tickets = selected.map((ticket) => ({
    ticketId: ticket.id,
    expectedVersion: ticket.version,
  }));
  async function run(task: () => Promise<void>) {
    setBusy(true);
    try {
      await task();
    } finally {
      setBusy(false);
    }
  }
  function executeBatches({
    edit,
    label,
    batches,
    priorCompletedIds = [],
    totalCount,
  }: {
    edit: BulkEdit;
    label: string;
    batches: BulkBatch[];
    priorCompletedIds?: readonly string[];
    totalCount: number;
  }) {
    if (busy || !batches.length) return;
    void run(async () => {
      try {
        const outcome = await runBulkTicketUpdate({
          api,
          cache,
          projectId,
          edit,
          label,
          batches,
          priorCompletedIds,
          totalCount,
          onProgress: setProgress,
        });
        if (outcome.status === "complete") {
          setRecovery(null);
          toast.success(t("ticket.selection.applied", { label, count: outcome.totalCount }));
          onClear();
        } else {
          if (outcome.newlyCompletedIds.length) onDeselect(outcome.newlyCompletedIds);
          setRecovery(outcome.recovery);
          reportError(outcome.error);
        }
      } finally {
        setProgress(null);
      }
    });
  }
  function apply(changes: TicketChange | BulkEdit, label: string) {
    if (busy || incomplete || !selected.length) return;
    const edit = typeof changes === "function" ? changes : () => changes;
    setRecovery(null);
    executeBatches({
      edit,
      label,
      batches: planInitialBulkBatches(selected, edit),
      totalCount: selected.length,
    });
  }
  function retry() {
    if (busy || incomplete || !activeRecovery) return;
    const batches = planRecoveryBulkBatches(activeRecovery, selectedById);
    if (!batches.length) {
      setRecovery(null);
      return;
    }
    const nextTotal =
      activeRecovery.completedIds.length +
      batches.reduce((sum, batch) => sum + batch.tickets.length, 0);
    executeBatches({
      edit: activeRecovery.edit,
      label: activeRecovery.label,
      batches,
      priorCompletedIds: activeRecovery.completedIds,
      totalCount: nextTotal,
    });
  }
  function handleClear() {
    setRecovery(null);
    onClear();
  }
  const controlsDisabled = busy || incomplete;
  // Archived backlog tickets would stay out of active work, so only open planned ones promote.
  const planned =
      selected.length > 0 &&
      selected.every((ticket) => ticket.status === "backlog" && !ticket.archived),
    archived = selected.length > 0 && selected.every((ticket) => ticket.archived);
  const EpicIcon = propertyIcons.epic,
    joined = [...new Set(selected.flatMap((ticket) => ticket.epicIds))],
    commonEpics = joined.filter((id) => selected.every((ticket) => ticket.epicIds.includes(id)));
  const labels = selected.length
      ? shared(selected, (ticket) => ticket.labels.toSorted())
      : { value: [] as string[], mixed: false },
    due = selected.length
      ? shared(selected, (ticket) => ticket.dueAt)
      : { value: null as string | null, mixed: false };
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-40 w-[100cqw] max-w-none md:right-10">
      <div
        className="pointer-events-auto mx-auto flex w-fit max-w-full flex-wrap items-center justify-center gap-1 max-sm:gap-x-0 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-lg animate-in fade-in-0 slide-in-from-bottom-4 duration-200"
        role="region"
        aria-label={t("ticket.selection.region")}
      >
        <div className="flex items-center gap-1 pr-1">
          <IconButton
            label={t("ticket.selection.clear")}
            size="icon-sm"
            disabled={busy}
            onClick={handleClear}
          >
            <X />
          </IconButton>
          <span className="text-xs font-medium whitespace-nowrap tabular-nums" role="status">
            {progress ? (
              progress.batches > 1 ? (
                t("ticket.selection.progress", progress)
              ) : (
                t("ticket.selection.updating", { count: progress.count })
              )
            ) : activeRecovery && activeRecovery.completedIds.length > 0 ? (
              t("ticket.selection.remaining", {
                done: activeRecovery.completedIds.length,
                count: activeRecovery.totalCount,
                remaining: remainingCount,
              })
            ) : selected.length === total ? (
              t("ticket.selection.selected", { count: selected.length })
            ) : (
              <Trans
                i18nKey="ticket.selection.selectedOf"
                count={selected.length}
                values={{ total }}
                components={{ wide: <span className={wideText} /> }}
              />
            )}
          </span>
          {busy && <Spinner className="size-3.5" />}
          {!busy && activeRecovery && remainingCount > 0 && (
            <IconButton
              label={t("ticket.selection.retryRemaining", { count: remainingCount })}
              size="icon-sm"
              variant="secondary"
              disabled={incomplete}
              onClick={retry}
            >
              <RefreshCw />
            </IconButton>
          )}
        </div>
        {selected.length > 0 && (
          <>
            <Separator orientation="vertical" className="hidden h-5! sm:block" />
            {propertyOrder.map((name) => {
              const Icon = propertyIcons[name],
                { value, mixed } = shared(selected, (ticket) => propertyOf(ticket, name));
              return (
                <TicketProperty
                  key={name}
                  property={name}
                  projectId={projectId}
                  value={value}
                  mixed={mixed}
                  disabled={controlsDisabled}
                  align="end"
                  onChange={(next) => apply(propertyChange(name, next), propertyLabels[name])}
                >
                  <Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span className={wideText}>{propertyLabels[name]}</span>
                </TicketProperty>
              );
            })}
            <EpicProperty
              projectId={projectId}
              value={commonEpics}
              some={joined.filter((id) => !commonEpics.includes(id))}
              disabled={controlsDisabled}
              align="end"
              onChange={(edit) =>
                apply(
                  (ticket) => ({ epicIds: editEpics(ticket.epicIds, edit) }),
                  propertyLabels.epic,
                )
              }
            >
              <EpicIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span className={wideText}>{propertyLabels.epic}</span>
            </EpicProperty>
            <TagsProperty
              replace
              value={labels.value}
              mixed={labels.mixed}
              disabled={controlsDisabled}
              textClassName={wideText}
              onChange={(next) => apply({ labels: next }, t("ticket.tags.labels"))}
            />
            <DatePicker
              variant="pill"
              label={t("ticket.date.due")}
              placeholder={due.mixed ? t("ticket.selection.mixedDue") : t("ticket.date.due")}
              value={!due.mixed && due.value ? new Date(due.value) : null}
              mixed={due.mixed}
              disabled={controlsDisabled}
              textClassName={wideText}
              onChange={(date) =>
                apply({ dueAt: date ? endOfDay(date) : null }, t("ticket.date.due"))
              }
            />
            {!!fields.data?.length && (
              <Popover>
                <PopoverTrigger
                  disabled={controlsDisabled}
                  render={
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2"
                      aria-label={t("ticket.selection.fields")}
                    />
                  }
                >
                  <Rows3 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span className={wideText}>{t("ticket.selection.fields")}</span>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-[min(22rem,calc(100vw-2rem))] gap-1 p-2">
                  {fields.data.map((field) => {
                    const { value, mixed } = shared(
                      selected,
                      (ticket) => ticket.customFields[field.id] ?? null,
                    );
                    return (
                      <CustomFieldProperty
                        key={field.id}
                        variant="row"
                        field={field}
                        value={value}
                        mixed={mixed}
                        disabled={controlsDisabled}
                        align="end"
                        onChange={(next) =>
                          apply({ customFields: { [field.id]: next } }, field.name)
                        }
                      />
                    );
                  })}
                </PopoverContent>
              </Popover>
            )}
            <Separator orientation="vertical" className="hidden h-5! sm:block" />
            {/* One slot for collection actions keeps the dock at two rows on a phone. */}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <IconButton label={t("ticket.selection.more")} disabled={controlsDisabled} />
                }
              >
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {planned && (
                  <DropdownMenuItem onClick={() => apply({ status: "todo" }, stateLabels.todo)}>
                    <ListTodo />
                    {t("ticket.selection.moveTo", { status: stateLabels.todo })}
                  </DropdownMenuItem>
                )}
                {archived ? (
                  <DropdownMenuItem
                    onClick={() => apply({ archived: false }, t("ticket.selection.restoreChange"))}
                  >
                    <ArchiveRestore />
                    {t("ticket.selection.restore")}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onClick={() => setConfirming("archive")}>
                    <Archive />
                    {t("ticket.selection.archive")}
                  </DropdownMenuItem>
                )}
                {access.canDelete && (
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={selected.length > bulkBatchSize}
                    onClick={() => setConfirming("delete")}
                  >
                    <Trash2 />
                    {selected.length > bulkBatchSize
                      ? t("ticket.selection.deleteLimit", { limit: bulkBatchSize })
                      : t("ticket.selection.delete")}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
        <Confirm
          label={t("ticket.selection.archive")}
          trigger={false}
          open={confirming === "archive"}
          onOpenChange={(open) => setConfirming(open ? "archive" : null)}
          description={t("ticket.selection.archiveConfirm", {
            count: selected.length,
            collection,
          })}
          onConfirm={async () => {
            setConfirming(null);
            apply({ archived: true }, t("ticket.selection.archiveChange"));
          }}
        />
        <Confirm
          danger
          label={t("ticket.selection.delete")}
          trigger={false}
          open={confirming === "delete"}
          onOpenChange={(open) => setConfirming(open ? "delete" : null)}
          description={t("ticket.selection.deleteConfirm", {
            count: selected.length,
            collection,
          })}
          onConfirm={() =>
            run(async () => {
              await remove.mutateAsync({ projectId, tickets });
              setRecovery(null);
              toast.success(t("ticket.selection.deleted", { count: selected.length }));
              onClear();
            })
          }
        />
      </div>
    </div>
  );
}
