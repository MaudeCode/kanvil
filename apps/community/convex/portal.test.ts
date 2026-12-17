import { convexTest } from "convex-test";
import { describe, expect, it } from "vite-plus/test";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

describe("community portal query", () => {
  it("reports ready with no sample users or seeded board on an empty database", async () => {
    const t = convexTest(schema, modules);
    const result = await t.query(api.portal.status, {});
    expect(result).toEqual({
      state: "ready",
      installationName: null,
      configured: false,
    });
  });

  it("isolates test-owned portal data per Convex test instance", async () => {
    const first = convexTest(schema, modules);
    const second = convexTest(schema, modules);
    await first.run(async (ctx) => {
      await ctx.db.insert("portal", { name: "Synthetic test portal" });
    });

    expect(await first.query(api.portal.status, {})).toEqual({
      state: "ready",
      installationName: "Synthetic test portal",
      configured: true,
    });
    expect(await second.query(api.portal.status, {})).toEqual({
      state: "ready",
      installationName: null,
      configured: false,
    });
  });

  it("validates arguments and rejects unexpected fields", async () => {
    const t = convexTest(schema, modules);
    // @ts-expect-error portal.status accepts an empty argument object only.
    await expect(t.query(api.portal.status, { extra: "nope" })).rejects.toThrow(/extra/i);
  });
});
