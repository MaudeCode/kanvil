import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { parseConvexUrl, readPublicRuntimeConfig, type MetaDocumentLike } from "./config.ts";

const packageManifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

describe("community public runtime config", () => {
  it("resolves only public HTTP(S) Convex URLs with window > meta > env precedence", () => {
    expect(parseConvexUrl(" https://demo.convex.cloud/// ")).toBe("https://demo.convex.cloud");
    expect(parseConvexUrl("http://127.0.0.1:3210/")).toBe("http://127.0.0.1:3210");
    expect(parseConvexUrl("javascript:alert(1)")).toBeNull();
    expect(parseConvexUrl("ws://127.0.0.1:3210")).toBeNull();
    expect(parseConvexUrl("not a url")).toBeNull();
    expect(parseConvexUrl("")).toBeNull();
    expect(parseConvexUrl(undefined)).toBeNull();

    const metaDoc: MetaDocumentLike = {
      querySelector: (selector) =>
        selector === 'meta[name="kanvil-community-convex-url"]'
          ? { getAttribute: () => "https://meta.convex.cloud/" }
          : null,
    };

    expect(
      readPublicRuntimeConfig(
        { VITE_CONVEX_URL: "https://env.convex.cloud" },
        { kanvilCommunityConfig: { convexUrl: "https://window.convex.cloud/" } },
        metaDoc,
      ),
    ).toEqual({ convexUrl: "https://window.convex.cloud" });

    expect(
      readPublicRuntimeConfig({ VITE_CONVEX_URL: "https://env.convex.cloud" }, undefined, metaDoc),
    ).toEqual({ convexUrl: "https://meta.convex.cloud" });

    expect(
      readPublicRuntimeConfig(
        { VITE_CONVEX_URL: "https://env.convex.cloud/" },
        undefined,
        undefined,
      ),
    ).toEqual({ convexUrl: "https://env.convex.cloud" });

    expect(readPublicRuntimeConfig({}, undefined, undefined)).toEqual({ convexUrl: null });
  });

  it("keeps apps/community free of private Kanvil packages and database dependencies", () => {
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
      "better-auth",
    ]) {
      expect(packages).not.toContain(forbidden);
    }
  });
});
