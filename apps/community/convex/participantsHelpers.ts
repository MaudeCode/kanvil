import { v } from "convex/values";

export const defaultParticipantDisplayName = "Community member";

const emailLikePattern = /\S+@\S+\.\S+/;

export const publicParticipantValidator = v.object({
  handle: v.string(),
  displayName: v.string(),
  avatarUrl: v.optional(v.string()),
});

export interface PublicParticipant {
  handle: string;
  displayName: string;
  avatarUrl?: string;
}

export function looksLikeEmail(value: string): boolean {
  return emailLikePattern.test(value.trim());
}

export function sanitizePublicDisplayName(
  rawName: string | null | undefined,
  fallback = defaultParticipantDisplayName,
): string {
  if (!rawName) return fallback;
  const collapsed = rawName.trim().replace(/\s+/g, " ");
  if (!collapsed || looksLikeEmail(collapsed)) return fallback;
  return collapsed.slice(0, 60);
}

export function sanitizeAvatarUrl(rawUrl: string | null | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  return parsed.toString();
}

export function generatePublicHandle(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `p_${hex}`;
}

export function convexId<T extends { readonly _id: unknown }>(doc: T): T["_id"] {
  const { _id: id } = doc;
  return id;
}

export function convexCreationTime(doc: { readonly _creationTime: number }): number {
  const { _creationTime: creationTime } = doc;
  return creationTime;
}

export function toPublicParticipant(doc: {
  handle: string;
  displayName: string;
  avatarUrl?: string;
}): PublicParticipant {
  return {
    handle: doc.handle,
    displayName: doc.displayName,
    ...(doc.avatarUrl ? { avatarUrl: doc.avatarUrl } : {}),
  };
}
