import { describe, expect, it, vi } from "vite-plus/test";
import { ApiError, type CustomField, type Ticket } from "@kanvil/contracts";
import { createTicketDraft } from "@kanvil/contracts/drafts";
import {
  clearAccountDrafts,
  discardNativeDraft,
  draftStorageKey,
  loadNativeDraft,
  reconcileNativeDraft,
  saveNativeDraft,
  submitNativeDraft,
  type DraftStorage,
} from "./editor-draft.ts";

const projectId = "10000000-0000-4000-8000-000000000002";
const ticketId = "10000000-0000-4000-8000-000000000001";
const stateTodo = "10000000-0000-4000-8000-000000000010";
const fieldNoteId = "20000000-0000-4000-8000-000000000001";

const customFields: CustomField[] = [
  {
    id: fieldNoteId,
    projectId,
    name: "Release note",
    type: "text",
    required: false,
    options: [],
    defaultValue: null,
    version: 1,
  },
];

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: ticketId,
    projectId,
    key: "KAN-12",
    number: 12,
    title: "Original mobile title",
    description: "Original mobile body",
    acceptanceCriteria: "",
    status: "todo",
    stateId: stateTodo,
    priority: "medium",
    kind: "feature",
    difficulty: "med",
    labels: ["app"],
    scopes: ["app"],
    assigneeId: null,
    parentId: null,
    epicIds: [],
    epicId: null,
    automationReady: false,
    holdReason: null,
    startAt: "2026-06-01T00:00:00.000Z",
    dueAt: "2026-06-10T23:59:59.999Z",
    archived: false,
    claimRequired: false,
    customFields: { [fieldNoteId]: "Initial note" },
    version: 1,
    createdBy: "user-1",
    createdByAgent: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeStorage() {
  const values = new Map<string, string>();
  const storage: DraftStorage = {
    getItem: vi.fn(async (key: string) => values.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      values.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...values.keys()]),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) values.delete(key);
    }),
  };
  return { values, storage };
}

describe("native draft lifecycle", () => {
  it("merges disjoint edits across reload and submits minimal changes on the latest version", async () => {
    const { values, storage } = makeStorage();
    const key = draftStorageKey("srv", "user-1", projectId, ticketId);
    const v1 = makeTicket();

    // Opening without edits writes nothing to storage.
    const opened = await loadNativeDraft(storage, key, v1);
    expect(opened.stored).toBe(false);
    expect(values.size).toBe(0);

    // User edits description locally and closes (cancels) the editor.
    const edited = {
      ...opened.draft,
      fields: { ...opened.draft.fields, description: "Offline mobile rewrite" },
    };
    await saveNativeDraft(storage, key, edited);
    expect(values.has(key)).toBe(true);

    // Collaborator updates priority on server (v2); user reloads and reopens.
    const v2 = makeTicket({ version: 2, priority: "urgent" });
    const reloaded = await loadNativeDraft(storage, key, v2);
    expect(reloaded.stored).toBe(true);
    const reconciled = await reconcileNativeDraft(storage, key, {
      draft: reloaded.draft,
      stored: reloaded.stored,
      ticket: v2,
      previousConflicts: [],
      resolutions: {},
      customFields,
    });
    expect(reconciled.merge.conflicts).toEqual([]);
    expect(reconciled.mergedServerFields).toEqual(["priority"]);
    expect(reconciled.draft.version).toBe(2);
    expect(reconciled.draft.fields.priority).toBe("urgent");
    expect(reconciled.draft.fields.description).toBe("Offline mobile rewrite");

    // Submit uses expectedVersion: 2, sends only description, and clears storage.
    const update = vi.fn(async () =>
      makeTicket({ version: 3, priority: "urgent", description: "Offline mobile rewrite" }),
    );
    const result = await submitNativeDraft({
      storage,
      key,
      projectId,
      draft: reconciled.draft,
      resolutions: {},
      ticket: v2,
      customFields,
      create: vi.fn(),
      update,
    });
    expect(result.kind).toBe("saved");
    expect(update).toHaveBeenCalledWith({
      projectId,
      ticketId,
      expectedVersion: 2,
      changes: { description: "Offline mobile rewrite" },
    });
    expect(values.has(key)).toBe(false);
  });

  it("preserves conflicting drafts across cancel/reload, reopens on version_conflict, and clears only on confirmed discard or account cleanup", async () => {
    const { values, storage } = makeStorage();
    const key = draftStorageKey("srv", "user-1", projectId, ticketId);
    const otherKey = draftStorageKey("srv", "user-2", projectId, ticketId);
    values.set(
      otherKey,
      JSON.stringify({ fields: createTicketDraft(makeTicket()).fields, version: 1, uploads: [] }),
    );

    const v1 = makeTicket();
    const opened = await loadNativeDraft(storage, key, v1);
    await saveNativeDraft(storage, key, {
      ...opened.draft,
      fields: { ...opened.draft.fields, title: "Local mobile title" },
    });

    // Server updates title to v2.
    const v2 = makeTicket({ version: 2, title: "Remote v2 title" });
    const reloaded = await loadNativeDraft(storage, key, v2);
    const first = await reconcileNativeDraft(storage, key, {
      draft: reloaded.draft,
      stored: reloaded.stored,
      ticket: v2,
      previousConflicts: [],
      resolutions: {},
      customFields,
    });
    expect(first.merge.conflicts).toHaveLength(1);
    expect(first.merge.conflicts[0]?.key).toBe("title");

    // Submitting without resolving fails and preserves storage.
    await expect(
      submitNativeDraft({
        storage,
        key,
        projectId,
        draft: first.draft,
        resolutions: {},
        ticket: v2,
        customFields,
        create: vi.fn(),
        update: vi.fn(),
      }),
    ).rejects.toThrow();
    expect(values.has(key)).toBe(true);

    // Resolving against v2, then hitting 409 version_conflict because v3 landed on server.
    const v3 = makeTicket({ version: 3, title: "Remote v3 title" });
    const conflictResult = await submitNativeDraft({
      storage,
      key,
      projectId,
      draft: first.draft,
      resolutions: { title: "local" },
      ticket: v2,
      customFields,
      create: vi.fn(),
      update: vi.fn(async () => {
        throw new ApiError(409, "version_conflict", "The ticket changed; reload before saving");
      }),
      refetchTicket: async () => v3,
    });
    expect(conflictResult).toEqual({ kind: "conflict", ticket: v3 });
    expect(values.has(key)).toBe(true);

    // Reconciling against v3 prunes the stale v2 choice and reopens the conflict.
    const reopened = await reconcileNativeDraft(storage, key, {
      draft: first.draft,
      stored: true,
      ticket: v3,
      previousConflicts: first.merge.conflicts,
      resolutions: { title: "local" },
      customFields,
    });
    expect(reopened.resolutions).toEqual({});
    expect(reopened.merge.conflicts[0]).toMatchObject({
      key: "title",
      local: "Local mobile title",
      server: "Remote v3 title",
    });

    // Authorization/claim failures also preserve the draft in storage.
    await expect(
      submitNativeDraft({
        storage,
        key,
        projectId,
        draft: reopened.draft,
        resolutions: { title: "local" },
        ticket: v3,
        customFields,
        create: vi.fn(),
        update: vi.fn(async () => {
          throw new ApiError(409, "claim_conflict", "Another worker holds this ticket.");
        }),
      }),
    ).rejects.toThrow("Another worker holds this ticket.");
    expect(values.has(key)).toBe(true);

    // Confirmed discard removes the draft from storage (never writes it back).
    const discarded = await discardNativeDraft(storage, key, v3);
    expect(values.has(key)).toBe(false);
    expect(discarded.version).toBe(3);
    expect(discarded.fields.title).toBe("Remote v3 title");

    // Legacy draft without base preserves input and requires review on diverged fields.
    await storage.setItem(
      key,
      JSON.stringify({
        version: 1,
        fields: { ...createTicketDraft(v1).fields, title: "Legacy unsaved title" },
        uploads: [],
      }),
    );
    const legacyLoaded = await loadNativeDraft(storage, key, v3);
    const legacyReconciled = await reconcileNativeDraft(storage, key, {
      draft: legacyLoaded.draft,
      stored: legacyLoaded.stored,
      ticket: v3,
      previousConflicts: [],
      resolutions: {},
      customFields,
    });
    expect(legacyReconciled.merge.missingBase).toBe(true);
    expect(legacyReconciled.merge.conflicts.map((item) => item.key)).toEqual(["title"]);

    // Account cleanup removes user-1 drafts while leaving user-2 drafts intact.
    await clearAccountDrafts(storage, "srv", "user-1");
    expect(values.has(key)).toBe(false);
    expect(values.has(otherKey)).toBe(true);
  });
});
