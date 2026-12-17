import { z } from "zod";

export interface PublicRuntimeConfig {
  convexUrl: string | null;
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

export function parseConvexUrl(value: unknown): string | null {
  const parsed = httpUrlSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function readWindowConfig(win: object | undefined): unknown {
  if (!win) return undefined;
  const config: unknown = Reflect.get(win, "kanvilCommunityConfig");
  if (typeof config !== "object" || config === null) return undefined;
  return Reflect.get(config, "convexUrl");
}

export function readPublicRuntimeConfig(
  env: { readonly VITE_CONVEX_URL?: string } = import.meta.env,
  win: object | undefined = typeof window === "undefined" ? undefined : window,
  doc: MetaDocumentLike | undefined = typeof document === "undefined" ? undefined : document,
): PublicRuntimeConfig {
  const fromWindow = parseConvexUrl(readWindowConfig(win));
  if (fromWindow) return { convexUrl: fromWindow };
  const fromMeta = parseConvexUrl(
    doc?.querySelector('meta[name="kanvil-community-convex-url"]')?.getAttribute("content"),
  );
  if (fromMeta) return { convexUrl: fromMeta };
  return { convexUrl: parseConvexUrl(env.VITE_CONVEX_URL) };
}
