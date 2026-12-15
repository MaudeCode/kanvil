import {
  replyDraftKey,
  resolveReplyAfterSubmit,
  type ReplyDraftScope,
} from "@kanvil/contracts/drafts";

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): DraftStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function webReplyDraftKey(scope: Omit<ReplyDraftScope, "instance">, instance?: string) {
  const origin =
    instance ?? (typeof window !== "undefined" ? window.location.origin : "http://localhost");
  return replyDraftKey({ ...scope, instance: origin });
}

export function readReplyDraft(key: string | null, storage = defaultStorage()): string {
  if (!key || !storage) return "";
  try {
    return storage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeReplyDraft(key: string | null, value: string, storage = defaultStorage()) {
  if (!key || !storage) return;
  try {
    if (value.length === 0) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    /* Unavailable browser storage must not block commenting. */
  }
}

// Clears the stored draft only when nothing changed while the reply was submitting.
export function clearReplyDraftIfSubmitted(
  key: string | null,
  submitted: string,
  storage = defaultStorage(),
): string {
  const current = readReplyDraft(key, storage);
  const next = resolveReplyAfterSubmit(current, submitted);
  if (next === "") writeReplyDraft(key, "", storage);
  return next;
}

export function subscribeReplyDraft(key: string | null, onChange: (next: string) => void) {
  if (!key || typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null) onChange("");
    else if (event.key === key) onChange(event.newValue ?? "");
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
