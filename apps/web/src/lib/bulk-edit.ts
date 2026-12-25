import { ApiError, type Input, type Ticket, type TicketListRow } from "@kanvil/contracts";
import type { ApiClient } from "@kanvil/client";
import { coalesceRefresh, mutationChanges } from "@kanvil/client/refresh";
import type { QueryClient } from "@tanstack/react-query";

// The server's per-request limit for bulk edits and deletion.
export const bulkBatchSize = 100;

export type BulkTicketRef = { ticketId: string; expectedVersion: number };
export type BulkChanges = Input<"bulk_update_tickets">["changes"];

type BulkTicket = Pick<TicketListRow, "id" | "version" | "epicIds">;
// What to write to one ticket. Most edits write the same to all; joining an Epic depends on the
// Epics a ticket already has.
export type BulkEdit = (ticket: BulkTicket) => BulkChanges;

export type BulkBatch = {
  requestId: string;
  tickets: BulkTicketRef[];
  changes: BulkChanges;
};

export type BulkProgress = {
  done: number;
  count: number;
  batch: number;
  batches: number;
};

export type BulkRecovery = {
  projectId: string;
  edit: BulkEdit;
  label: string;
  completedIds: string[];
  remainingIds: string[];
  totalCount: number;
  // Kept verbatim when a batch fails with an uncertain outcome (network/5xx) so the next
  // retry replays the exact requestId and expectedVersion payload against the server receipt.
  uncertain?: BulkBatch;
};

// 4xx ApiErrors are definite server rollbacks with no stored receipt. Network errors and 5xx
// responses may have committed on the server before the response was lost.
export function isUncertainBulkFailure(error: unknown) {
  return !(error instanceof ApiError) || error.status >= 500;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

// One request writes the same values to all its tickets, so those with equal changes share batches.
export function planInitialBulkBatches(
  selected: readonly BulkTicket[],
  edit: BulkEdit,
  nextId: () => string = () => crypto.randomUUID(),
): BulkBatch[] {
  const groups = new Map<string, { changes: BulkChanges; tickets: BulkTicketRef[] }>();
  for (const ticket of selected) {
    const changes = edit(ticket),
      key = JSON.stringify(changes),
      group = groups.get(key) ?? { changes, tickets: [] };
    group.tickets.push({ ticketId: ticket.id, expectedVersion: ticket.version });
    groups.set(key, group);
  }
  return [...groups.values()].flatMap(({ changes, tickets }) =>
    chunk(tickets, bulkBatchSize).map((part) => ({ requestId: nextId(), tickets: part, changes })),
  );
}

// Reconciles versions for remaining tickets from the latest loaded rows while keeping any
// uncertain failed batch's exact requestId and expectedVersion payload intact for receipt replay.
export function planRecoveryBulkBatches(
  recovery: BulkRecovery,
  latest: ReadonlyMap<string, BulkTicket>,
  nextId: () => string = () => crypto.randomUUID(),
): BulkBatch[] {
  const covered = new Set(recovery.uncertain?.tickets.map((item) => item.ticketId));
  const unstarted = recovery.remainingIds.flatMap((id) => {
    const current = covered.has(id) ? undefined : latest.get(id);
    return current ? [current] : [];
  });
  return [
    ...(recovery.uncertain ? [recovery.uncertain] : []),
    ...planInitialBulkBatches(unstarted, recovery.edit, nextId),
  ];
}

export type BulkRunOutcome =
  | { status: "complete"; completedIds: string[]; totalCount: number; saved: Ticket[] }
  | {
      status: "failed";
      error: unknown;
      newlyCompletedIds: string[];
      recovery: BulkRecovery;
    };

export async function runBulkTicketUpdate({
  api,
  cache,
  projectId,
  edit,
  label,
  batches,
  priorCompletedIds = [],
  totalCount,
  onProgress,
}: {
  api: Pick<ApiClient, "call">;
  cache: QueryClient;
  projectId: string;
  // Replanned for the tickets left over when a batch fails.
  edit: BulkEdit;
  label: string;
  batches: readonly BulkBatch[];
  priorCompletedIds?: readonly string[];
  totalCount: number;
  onProgress?: (progress: BulkProgress) => void;
}): Promise<BulkRunOutcome> {
  const completedIds = [...priorCompletedIds];
  const newlyCompletedIds: string[] = [];
  const savedAll: Ticket[] = [];
  let failed: { error: unknown; batchIndex: number } | undefined;

  await coalesceRefresh(cache, async (record) => {
    for (const [index, batch] of batches.entries()) {
      onProgress?.({
        done: completedIds.length,
        count: totalCount,
        batch: index + 1,
        batches: batches.length,
      });
      const input = {
        projectId,
        requestId: batch.requestId,
        tickets: batch.tickets,
        changes: batch.changes,
      };
      try {
        const saved = await api.call("bulk_update_tickets", input);
        savedAll.push(...saved);
        for (const ticket of saved) {
          completedIds.push(ticket.id);
          newlyCompletedIds.push(ticket.id);
        }
        record(mutationChanges("bulk_update_tickets", input, saved));
      } catch (error) {
        failed = { error, batchIndex: index };
        // One project-wide invalidation coalesces with any already-completed batches so
        // remaining ticket versions reconcile in a single refresh before retry.
        record([{ projectId, ticketId: null, type: "ticket.updated", data: {} }]);
        break;
      }
    }
  });

  if (failed) {
    const failedBatch = batches[failed.batchIndex]!;
    const remainingIds = batches
      .slice(failed.batchIndex)
      .flatMap((batch) => batch.tickets.map((item) => item.ticketId));
    const recovery: BulkRecovery = {
      projectId,
      edit,
      label,
      completedIds,
      remainingIds,
      totalCount,
      ...(isUncertainBulkFailure(failed.error) ? { uncertain: failedBatch } : {}),
    };
    return {
      status: "failed",
      error: failed.error,
      newlyCompletedIds,
      recovery,
    };
  }

  return {
    status: "complete",
    completedIds,
    totalCount,
    saved: savedAll,
  };
}
