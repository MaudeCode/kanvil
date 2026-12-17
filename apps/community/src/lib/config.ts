import { z } from "zod";

export interface PublicRuntimeConfig {
  convexUrl: string | null;
  convexSiteUrl: string | null;
  portalName: string | null;
  brandMarkUrl: string | null;
}

export interface MetaDocumentLike {
  querySelector(selector: string): { getAttribute(name: string): string | null } | null;
}

const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .transform((value, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid Convex URL" });
      return z.NEVER;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      ctx.addIssue({ code: "custom", message: "Convex URL must use http or https" });
      return z.NEVER;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  });

const portalNameSchema = z.string().trim().min(1).max(80);
const hexColorPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function parseConvexUrl(value: unknown): string | null {
  const parsed = httpUrlSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function deriveConvexSiteUrl(convexUrl: string | null): string | null {
  if (!convexUrl) return null;
  try {
    const parsed = new URL(convexUrl);
    if (parsed.hostname.endsWith(".convex.cloud")) {
      parsed.hostname = `${parsed.hostname.slice(0, -".convex.cloud".length)}.convex.site`;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function parsePortalName(value: unknown): string | null {
  const parsed = portalNameSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseBrandMarkUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.href;
}

export function parseAccentColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return hexColorPattern.test(trimmed) ? trimmed : null;
}

function readWindowField(win: object | undefined, field: string): unknown {
  if (!win) return undefined;
  const config: unknown = Reflect.get(win, "kanvilCommunityConfig");
  if (typeof config !== "object" || config === null) return undefined;
  return Reflect.get(config, field);
}

function readMeta(doc: MetaDocumentLike | undefined, name: string): string | null {
  return doc?.querySelector(`meta[name="${name}"]`)?.getAttribute("content") ?? null;
}

export function readPublicRuntimeConfig(
  env: {
    readonly VITE_CONVEX_URL?: string | undefined;
    readonly VITE_CONVEX_SITE_URL?: string | undefined;
    readonly VITE_PORTAL_NAME?: string | undefined;
    readonly VITE_PORTAL_BRAND_MARK_URL?: string | undefined;
  } = {
    VITE_CONVEX_URL: import.meta.env.VITE_CONVEX_URL,
    VITE_CONVEX_SITE_URL: import.meta.env.VITE_CONVEX_SITE_URL,
    VITE_PORTAL_NAME: import.meta.env.VITE_PORTAL_NAME,
    VITE_PORTAL_BRAND_MARK_URL: import.meta.env.VITE_PORTAL_BRAND_MARK_URL,
  },
  win: object | undefined = typeof window === "undefined" ? undefined : window,
  doc: MetaDocumentLike | undefined = typeof document === "undefined" ? undefined : document,
): PublicRuntimeConfig {
  const convexUrl =
    parseConvexUrl(readWindowField(win, "convexUrl")) ??
    parseConvexUrl(readMeta(doc, "kanvil-community-convex-url")) ??
    parseConvexUrl(env.VITE_CONVEX_URL);
  const convexSiteUrl =
    parseConvexUrl(readWindowField(win, "convexSiteUrl")) ??
    parseConvexUrl(readMeta(doc, "kanvil-community-convex-site-url")) ??
    parseConvexUrl(env.VITE_CONVEX_SITE_URL) ??
    deriveConvexSiteUrl(convexUrl);
  const portalName =
    parsePortalName(readWindowField(win, "portalName")) ??
    parsePortalName(readMeta(doc, "community-portal-name")) ??
    parsePortalName(env.VITE_PORTAL_NAME);
  const brandMarkUrl =
    parseBrandMarkUrl(readWindowField(win, "brandMarkUrl")) ??
    parseBrandMarkUrl(readMeta(doc, "community-brand-mark-url")) ??
    parseBrandMarkUrl(env.VITE_PORTAL_BRAND_MARK_URL);

  return { convexUrl, convexSiteUrl, portalName, brandMarkUrl };
}
