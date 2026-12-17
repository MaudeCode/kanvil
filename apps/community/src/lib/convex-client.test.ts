import { describe, expect, it } from "vite-plus/test";
import { createManagedClient } from "./convex-client.ts";

describe("managed Convex client lifecycle", () => {
  it("keeps the client open across StrictMode cleanup/remount replay and closes on real unmount", () => {
    let closeCount = 0;
    const tasks = new Set<() => void>();

    const managed = createManagedClient(
      () => ({
        async close() {
          closeCount += 1;
        },
      }),
      (callback) => {
        tasks.add(callback);
        return () => {
          tasks.delete(callback);
        };
      },
    );

    // StrictMode mount -> cleanup -> synchronous remount cancels disposal.
    const firstDetach = managed.attach();
    firstDetach();
    const secondDetach = managed.attach();
    for (const run of tasks) run();
    tasks.clear();
    expect(closeCount).toBe(0);

    // Real unmount without remount closes the client once.
    secondDetach();
    for (const run of tasks) run();
    tasks.clear();
    expect(closeCount).toBe(1);
  });
});
