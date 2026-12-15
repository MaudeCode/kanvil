import { expect, it } from "vite-plus/test";
import {
  clearReplyDraftIfSubmitted,
  readReplyDraft,
  webReplyDraftKey,
  writeReplyDraft,
} from "./reply-draft.ts";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

it("persists separate drafts per account, instance, ticket, and Epic, preserves in-flight edits, and matches sign-out cleanup", () => {
  const storage = memoryStorage();
  const ticketKey = webReplyDraftKey(
    { accountId: "acct-a", kind: "ticket", targetId: "t-1" },
    "https://a.example",
  );
  const epicKey = webReplyDraftKey(
    { accountId: "acct-a", kind: "epic", targetId: "t-1" },
    "https://a.example",
  );
  const otherInstanceKey = webReplyDraftKey(
    { accountId: "acct-a", kind: "ticket", targetId: "t-1" },
    "https://b.example",
  );
  const otherAccountKey = webReplyDraftKey(
    { accountId: "acct-b", kind: "ticket", targetId: "t-1" },
    "https://a.example",
  );

  writeReplyDraft(ticketKey, "First draft", storage);
  writeReplyDraft(epicKey, "Epic draft", storage);
  writeReplyDraft(otherInstanceKey, "Instance B draft", storage);
  writeReplyDraft(otherAccountKey, "Account B draft", storage);

  expect(readReplyDraft(ticketKey, storage)).toBe("First draft");
  expect(readReplyDraft(epicKey, storage)).toBe("Epic draft");
  expect(readReplyDraft(otherInstanceKey, storage)).toBe("Instance B draft");
  expect(readReplyDraft(otherAccountKey, storage)).toBe("Account B draft");

  // Edits made while submitting survive success.
  writeReplyDraft(ticketKey, "First draft\nAdded during submit", storage);
  expect(clearReplyDraftIfSubmitted(ticketKey, "First draft", storage)).toBe(
    "First draft\nAdded during submit",
  );
  expect(readReplyDraft(ticketKey, storage)).toBe("First draft\nAdded during submit");

  // Clean submit clears the stored draft.
  expect(clearReplyDraftIfSubmitted(ticketKey, "First draft\nAdded during submit", storage)).toBe(
    "",
  );
  expect(storage.map.has(ticketKey)).toBe(false);

  // Sign-out prefix cleanup removes every draft for acct-a without touching acct-b.
  for (const key of storage.map.keys())
    if (key.startsWith("kanvil:acct-a:")) storage.removeItem(key);
  expect(readReplyDraft(epicKey, storage)).toBe("");
  expect(readReplyDraft(otherInstanceKey, storage)).toBe("");
  expect(readReplyDraft(otherAccountKey, storage)).toBe("Account B draft");
});
