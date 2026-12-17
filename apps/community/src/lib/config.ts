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

export const COMMUNITY_ACCENT_PRESETS = [
  "#6366f1",
  "#0ea5e9",
  "#0d9488",
  "#16a34a",
  "#d97706",
  "#e11d48",
  "#9333ea",
  "#475569",
] as const;

export interface ReadableAccentTokens {
  readonly primary: string;
  readonly primaryForeground: string;
  readonly ring: string;
  readonly monogramForeground: string;
}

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

function hasUnsafeLogoChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

export function parseBrandMarkUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (hasUnsafeLogoChars(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || /\s/.test(trimmed)) return null;
    const segments = trimmed.split("?")[0]?.split("#")[0]?.split("/") ?? [];
    if (segments.some((segment) => segment === "..")) return null;
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return null;
  return parsed.href;
}

export function parseAccentColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return hexColorPattern.test(trimmed) ? trimmed : null;
}

function expandHex(hex: string): [number, number, number] {
  const raw = hex.slice(1);
  const full = raw.length === 3 ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}` : raw;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function clampHexChannel(channel: number): string {
  return Math.max(0, Math.min(255, Math.round(channel)))
    .toString(16)
    .padStart(2, "0");
}

function formatRgbHex(r: number, g: number, b: number): string {
  return `#${clampHexChannel(r)}${clampHexChannel(g)}${clampHexChannel(b)}`;
}

function linearizeChannel(channel: number): number {
  const srgb = channel / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(rgb: readonly [number, number, number]): number {
  return (
    0.2126 * linearizeChannel(rgb[0]) +
    0.7152 * linearizeChannel(rgb[1]) +
    0.0722 * linearizeChannel(rgb[2])
  );
}

export function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(expandHex(hexA));
  const lumB = relativeLuminance(expandHex(hexB));
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function mixRgb(
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  amount: number,
): [number, number, number] {
  return [
    from[0] + (to[0] - from[0]) * amount,
    from[1] + (to[1] - from[1]) * amount,
    from[2] + (to[2] - from[2]) * amount,
  ];
}

function pickReadableForeground(bgHex: string): string {
  const onWhite = contrastRatio(bgHex, "#ffffff");
  const onDark = contrastRatio(bgHex, "#111318");
  return onWhite >= onDark ? "#ffffff" : "#111318";
}

// Adapts an arbitrary hex accent color so --primary and --primary-foreground maintain >= 4.5:1
// WCAG AA contrast against both light (#ffffff) and dark (#181a1f) portal surfaces.
export function resolveReadableAccentTokens(
  accentColor: string | null | undefined,
  resolvedMode: "light" | "dark",
): ReadableAccentTokens | null {
  const safe = parseAccentColor(accentColor);
  if (!safe) return null;
  const baseRgb = expandHex(safe);
  const normalizedHex = formatRgbHex(baseRgb[0], baseRgb[1], baseRgb[2]);
  const surfaceHex = resolvedMode === "dark" ? "#181a1f" : "#ffffff";
  const targetRgb: readonly [number, number, number] =
    resolvedMode === "dark" ? [255, 255, 255] : [0, 0, 0];

  let resolvedPrimary = normalizedHex;
  if (contrastRatio(normalizedHex, surfaceHex) < 4.5) {
    let low = 0;
    let high = 1;
    let best = formatRgbHex(targetRgb[0], targetRgb[1], targetRgb[2]);
    for (let step = 0; step < 18; step += 1) {
      const mid = (low + high) / 2;
      const candidate = mixRgb(baseRgb, targetRgb, mid);
      const candidateHex = formatRgbHex(candidate[0], candidate[1], candidate[2]);
      if (contrastRatio(candidateHex, surfaceHex) >= 4.5) {
        best = candidateHex;
        high = mid;
      } else {
        low = mid;
      }
    }
    resolvedPrimary = best;
  }

  return {
    primary: resolvedPrimary,
    primaryForeground: pickReadableForeground(resolvedPrimary),
    ring: resolvedPrimary,
    monogramForeground: pickReadableForeground(normalizedHex),
  };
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
