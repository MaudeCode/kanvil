import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  contrastRatio,
  deriveConvexSiteUrl,
  parseAccentColor,
  parseBrandMarkUrl,
  parseConvexUrl,
  parsePortalName,
  readPublicRuntimeConfig,
  resolveReadableAccentTokens,
  type MetaDocumentLike,
} from "./config.ts";

const packageManifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

describe("community public runtime config", () => {
  it("resolves public Convex URL, site URL, and project branding with window > meta > env precedence", () => {
    expect(parseConvexUrl(" https://demo.convex.cloud/// ")).toBe("https://demo.convex.cloud");
    expect(parseConvexUrl("http://127.0.0.1:3210/")).toBe("http://127.0.0.1:3210");
    expect(parseConvexUrl("javascript:alert(1)")).toBeNull();
    expect(parseConvexUrl("ws://127.0.0.1:3210")).toBeNull();
    expect(parseConvexUrl("not a url")).toBeNull();
    expect(parseConvexUrl("")).toBeNull();
    expect(parseConvexUrl(undefined)).toBeNull();

    expect(deriveConvexSiteUrl("https://demo.convex.cloud")).toBe("https://demo.convex.site");
    expect(deriveConvexSiteUrl("http://127.0.0.1:3210")).toBe("http://127.0.0.1:3210");
    expect(deriveConvexSiteUrl(null)).toBeNull();

    expect(parsePortalName("  Xenon Browser  ")).toBe("Xenon Browser");
    expect(parsePortalName("   ")).toBeNull();
    expect(parseBrandMarkUrl("/brand/xenon.svg")).toBe("/brand/xenon.svg");
    expect(parseBrandMarkUrl("https://cdn.example.test/mark.svg?token=abc&v=2#logo")).toBe(
      "https://cdn.example.test/mark.svg?token=abc&v=2#logo",
    );
    expect(parseBrandMarkUrl("//evil.example/x.svg")).toBeNull();
    expect(parseBrandMarkUrl("javascript:alert(1)")).toBeNull();
    expect(parseBrandMarkUrl("http://insecure.example.test/x.svg")).toBeNull();
    expect(parseBrandMarkUrl("data:image/svg+xml,<svg/>")).toBeNull();
    expect(parseBrandMarkUrl("/brand/../secret.svg")).toBeNull();
    expect(parseAccentColor("#6366f1")).toBe("#6366f1");
    expect(parseAccentColor(" #0af ")).toBe("#0af");
    expect(parseAccentColor("red; background:url(javascript:alert(1))")).toBeNull();
    expect(parseAccentColor("rgb(0,0,0)")).toBeNull();

    // Accent contrast adaptation guarantees WCAG AA (>= 4.5:1) in both light and dark modes.
    for (const rawAccent of ["#fef08a", "#ffffff", "#0ea5e9", "#1e1b4b", "#000000", "#0af"]) {
      const light = resolveReadableAccentTokens(rawAccent, "light");
      const dark = resolveReadableAccentTokens(rawAccent, "dark");
      expect(light).not.toBeNull();
      expect(dark).not.toBeNull();
      expect(contrastRatio(light!.primary, "#ffffff")).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light!.primary, light!.primaryForeground)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(dark!.primary, "#181a1f")).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(dark!.primary, dark!.primaryForeground)).toBeGreaterThanOrEqual(4.5);
    }
    expect(resolveReadableAccentTokens("not-a-color", "light")).toBeNull();

    const metaValues: Record<string, string> = {
      "kanvil-community-convex-url": "https://meta.convex.cloud/",
      "kanvil-community-convex-site-url": "https://meta-site.example.test/",
      "community-portal-name": "Meta Portal",
      "community-brand-mark-url": "/meta-mark.svg",
    };
    const metaDoc: MetaDocumentLike = {
      querySelector: (selector) => {
        const match = /^meta\[name="([^"]+)"\]$/.exec(selector);
        const value = match?.[1] ? metaValues[match[1]] : undefined;
        return value ? { getAttribute: () => value } : null;
      },
    };

    expect(
      readPublicRuntimeConfig(
        { VITE_CONVEX_URL: "https://env.convex.cloud", VITE_PORTAL_NAME: "Env Portal" },
        {
          kanvilCommunityConfig: {
            convexUrl: "https://window.convex.cloud/",
            convexSiteUrl: "https://window-site.example.test/",
            portalName: "Xenon",
            brandMarkUrl: "https://xenon.example.test/logo.svg",
          },
        },
        metaDoc,
      ),
    ).toEqual({
      convexUrl: "https://window.convex.cloud",
      convexSiteUrl: "https://window-site.example.test",
      portalName: "Xenon",
      brandMarkUrl: "https://xenon.example.test/logo.svg",
    });

    expect(
      readPublicRuntimeConfig({ VITE_CONVEX_URL: "https://env.convex.cloud" }, undefined, metaDoc),
    ).toEqual({
      convexUrl: "https://meta.convex.cloud",
      convexSiteUrl: "https://meta-site.example.test",
      portalName: "Meta Portal",
      brandMarkUrl: "/meta-mark.svg",
    });

    expect(
      readPublicRuntimeConfig(
        { VITE_CONVEX_URL: "https://env.convex.cloud/", VITE_PORTAL_NAME: "Xenon" },
        undefined,
        undefined,
      ),
    ).toEqual({
      convexUrl: "https://env.convex.cloud",
      convexSiteUrl: "https://env.convex.site",
      portalName: "Xenon",
      brandMarkUrl: null,
    });

    expect(readPublicRuntimeConfig({}, undefined, undefined)).toEqual({
      convexUrl: null,
      convexSiteUrl: null,
      portalName: null,
      brandMarkUrl: null,
    });
  });

  it("keeps apps/community free of private Kanvil packages, PostgreSQL, and private server auth adapters", () => {
    const manifest = packageManifestSchema.parse(
      JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")),
    );
    const packages = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ];
    for (const forbidden of [
      "@kanvil/client",
      "@kanvil/server",
      "@kanvil/web",
      "pg",
      "drizzle-orm",
      "@better-auth/drizzle-adapter",
      "nodemailer",
    ]) {
      expect(packages).not.toContain(forbidden);
    }
  });
});
