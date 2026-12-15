import { ApiError, type CustomField, type Ticket, type WorkflowState } from "@kanvil/contracts";
import { t } from "@kanvil/contracts/i18n";
import {
  createTicketDraft,
  mergeTicketDraft,
  pruneResolutions,
  resolveTicketDraft,
  ticketDraftChanges,
  ticketDraftSchema,
  validateTicketDraft,
  type DraftConflict,
  type DraftConflictKey,
  type DraftMergeResult,
  type DraftResolutions,
  type DraftSubmitFields,
  type TicketDraft,
} from "@kanvil/contracts/drafts";
import type { AsyncStorageStatic } from "@react-native-async-storage/async-storage";

export type DraftStorage = Pick<
  AsyncStorageStatic,
  "getItem" | "setItem" | "removeItem" | "getAllKeys" | "multiRemove"
>;

export function draftStorageKey(
  prefix: string,
  userId: string,
  projectId: string,
  ticketId?: string,
) {
  return `${prefix}:${userId}:draft:${projectId}:${ticketId ?? "new"}`;
}

export async function loadNativeDraft(
  storage: DraftStorage,
  key: string,
  ticket?: Ticket,
): Promise<{ draft: TicketDraft; stored: boolean }> {
  const stored = await storage.getItem(key);
  if (stored) {
    try {
      const parsed = ticketDraftSchema.safeParse(JSON.parse(stored));
      if (parsed.success) return { draft: parsed.data, stored: true };
    } catch {
      /* An unreadable local draft must not prevent editing. */
    }
  }
  return { draft: createTicketDraft(ticket), stored: false };
}

export async function saveNativeDraft(storage: DraftStorage, key: string, draft: TicketDraft) {
  await storage.setItem(key, JSON.stringify(draft));
}

export async function clearNativeDraft(storage: DraftStorage, key: string) {
  await storage.removeItem(key);
}

export async function discardNativeDraft(
  storage: DraftStorage,
  key: string,
  ticket?: Ticket,
): Promise<TicketDraft> {
  await clearNativeDraft(storage, key);
  return createTicketDraft(ticket);
}

export async function clearAccountDrafts(storage: DraftStorage, prefix: string, userId: string) {
  const keys = await storage.getAllKeys();
  const owned = keys.filter((id) => id.startsWith(`${prefix}:${userId}:draft:`));
  if (owned.length) await storage.multiRemove(owned);
}

export interface ReconcileNativeResult {
  draft: TicketDraft;
  stored: boolean;
  merge: DraftMergeResult;
  resolutions: DraftResolutions;
  mergedServerFields: DraftConflictKey[];
  changed: boolean;
}

export async function reconcileNativeDraft(
  storage: DraftStorage,
  key: string,
  input: {
    draft: TicketDraft;
    stored: boolean;
    ticket: Ticket;
    previousConflicts: readonly DraftConflict[];
    resolutions: DraftResolutions;
    customFields?: readonly CustomField[] | undefined;
  },
): Promise<ReconcileNativeResult> {
  const merge = mergeTicketDraft(input.draft, input.ticket, {
    customFields: input.customFields,
  });
  if (merge.conflicts.length > 0) {
    const resolutions = pruneResolutions(
      input.previousConflicts,
      merge.conflicts,
      input.resolutions,
    );
    return {
      draft: input.draft,
      stored: input.stored,
      merge,
      resolutions,
      mergedServerFields: [],
      changed: false,
    };
  }
  if (!merge.diverged && !merge.needsBaseUpgrade) {
    return {
      draft: input.draft,
      stored: input.stored,
      merge,
      resolutions: {},
      mergedServerFields: [],
      changed: false,
    };
  }
  const nextDraft: TicketDraft = {
    fields: merge.merged,
    base: merge.server,
    version: merge.serverVersion,
    uploads: [],
  };
  let stored = input.stored;
  if (merge.autoMergedLocal.length > 0) {
    await saveNativeDraft(storage, key, nextDraft);
    stored = true;
  } else if (stored) {
    await clearNativeDraft(storage, key);
    stored = false;
  }
  return {
    draft: nextDraft,
    stored,
    merge,
    resolutions: {},
    mergedServerFields:
      merge.diverged && merge.autoMergedServer.length > 0 && merge.autoMergedLocal.length > 0
        ? merge.autoMergedServer
        : [],
    changed: true,
  };
}

export type SubmitNativeDraftResult =
  | { kind: "saved"; ticket: Ticket }
  | { kind: "conflict"; ticket: Ticket };

export async function submitNativeDraft(params: {
  storage: DraftStorage;
  key: string;
  projectId: string;
  draft: TicketDraft;
  resolutions: DraftResolutions;
  ticket?: Ticket | undefined;
  customFields?: readonly CustomField[] | undefined;
  workflowStates?: readonly WorkflowState[] | undefined;
  create: (input: { projectId: string } & DraftSubmitFields) => Promise<Ticket>;
  update: (input: {
    projectId: string;
    ticketId: string;
    expectedVersion: number;
    changes: ReturnType<typeof ticketDraftChanges>;
  }) => Promise<Ticket>;
  refetchTicket?: () => Promise<Ticket>;
}): Promise<SubmitNativeDraftResult> {
  const { storage, key, projectId, draft, resolutions, ticket, customFields, workflowStates } =
    params;
  const merge = ticket ? mergeTicketDraft(draft, ticket, { customFields }) : undefined;
  const resolved = merge ? resolveTicketDraft(merge, resolutions) : undefined;
  if (resolved && !resolved.ready) {
    throw new Error(t("detail.editor.validationResolveConflicts"));
  }
  const fields = resolved ? resolved.fields : draft.fields;
  const validated = validateTicketDraft(fields, {
    serverTicket: ticket,
    customFields,
    workflowStates,
  });
  if (!validated.ok) {
    throw new Error(validated.issues[0]?.message ?? t("common.error.fallback"));
  }

  if (ticket) {
    const expectedVersion = merge?.serverVersion ?? ticket.version;
    const changes = ticketDraftChanges(ticket, validated.values, customFields);
    if (Object.keys(changes).length === 0) {
      await clearNativeDraft(storage, key);
      return { kind: "saved", ticket };
    }
    try {
      const saved = await params.update({
        projectId,
        ticketId: ticket.id,
        expectedVersion,
        changes,
      });
      await clearNativeDraft(storage, key);
      return { kind: "saved", ticket: saved };
    } catch (error) {
      if (error instanceof ApiError && error.code === "version_conflict" && params.refetchTicket) {
        const latest = await params.refetchTicket();
        if (latest.version > expectedVersion) {
          return { kind: "conflict", ticket: latest };
        }
      }
      throw error;
    }
  }

  const saved = await params.create({ projectId, ...validated.values });
  await clearNativeDraft(storage, key);
  return { kind: "saved", ticket: saved };
}
