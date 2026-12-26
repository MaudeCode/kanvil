import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { runWithServices } from "./dev-db.ts";

const up = "docker compose -f compose.dev.yml up -d --wait";
const down = "docker compose -f compose.dev.yml down";
const quit = 'osascript -e quit app "Docker Desktop"';

function gate() {
  let release: (code: number) => void;
  const finished = new Promise<number>((resolve) => {
    release = resolve;
  });
  return { finished, release: () => release(0) };
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "kanvil-leases-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const calls: string[] = [];
  const dead = new Set<number>();
  const host = {
    directory,
    pid: 101,
    localDesktop: async () => true,
    signals: new EventEmitter(),
    alive: (pid: number) => !dead.has(pid),
    connected: false,
    docker: false,
    containers: "",
    reachable: async () => host.connected,
    async exec(command: string, args: string[]) {
      const line = [command, ...args].join(" ");
      calls.push(line);
      if (command === "open") host.docker = true;
      if (command === "docker" && !host.docker) throw new Error("offline");
      if (line === up) host.connected = true;
      if (line === down) host.connected = false;
      if (line === "docker ps -aq") return host.containers;
      return "Docker Desktop";
    },
    start: () => {
      calls.push("test");
      return { finished: Promise.resolve(0), stop: (_signal: string) => {} };
    },
  };
  return { host, calls, dead };
}

test.each(["postgres://db:5432/test", "postgres://127.0.0.1:55462/test"])(
  "leaves an external or already listening database alone (%s)",
  async (url) => {
    const { host, calls } = fixture();
    host.connected = url.includes("55462");
    await runWithServices("test", url, host);
    expect(calls).toEqual(["test"]);
  },
);

test.each([0, 7])("removes owned Postgres and quits idle Desktop after exit %i", async (code) => {
  const { host, calls } = fixture();
  const start = host.start;
  host.start = () => ({ ...start(), finished: Promise.resolve(code) });
  expect(await runWithServices("test", undefined, host)).toBe(code);
  expect(calls.filter((call) => !call.startsWith("docker info"))).toEqual([
    "open -gj -a Docker",
    up,
    "test",
    down,
    "docker ps -aq",
    quit,
  ]);
});

test.each(["SIGINT", "SIGTERM"])(
  "forwards %s and waits for exit before teardown",
  async (signal) => {
    const { host, calls } = fixture();
    host.start = () => {
      const { finished, release } = gate();
      queueMicrotask(() => host.signals.emit(signal));
      return {
        finished,
        stop(sent) {
          calls.push(sent);
          queueMicrotask(() => {
            calls.push("exited");
            release();
          });
        },
      };
    };
    expect(await runWithServices("test", undefined, host)).toBe(signal === "SIGINT" ? 130 : 143);
    expect(calls.slice(calls.indexOf(up), calls.indexOf(down) + 1)).toEqual([
      up,
      signal,
      "exited",
      down,
    ]);
    expect(calls.at(-1)).toBe(quit);
  },
);

test("a joiner keeps the reachable database and Desktop until the last live PID exits", async () => {
  const { host, calls } = fixture();
  const ready = gate(),
    first = gate(),
    second = gate();
  const initial = runWithServices("test", undefined, {
    ...host,
    start() {
      ready.release();
      return { ...host.start(), finished: first.finished };
    },
  });
  await ready.finished;
  const joined = runWithServices("dev", undefined, {
    ...host,
    pid: 102,
    start() {
      first.release();
      return { ...host.start(), finished: second.finished };
    },
  });
  try {
    await initial;
    expect(calls).not.toContain(down);
    expect(calls).not.toContain(quit);
    await expect(runWithServices("down", undefined, { ...host, pid: 103 })).rejects.toThrow(
      /in use/,
    );
  } finally {
    second.release();
    await joined;
  }
  expect(calls.filter((call) => [up, down, quit].includes(call))).toEqual([up, down, quit]);
});

test("reaps dead owners and inherits cleanup even when PostgreSQL is already listening", async () => {
  const { host, calls, dead } = fixture();
  const start = host.start;
  host.start = () => {
    dead.add(host.pid);
    return {
      ...start(),
      finished: runWithServices("test", undefined, {
        ...host,
        pid: 102,
        start,
      }).then((code) => {
        expect(calls.at(-1)).toBe(quit);
        return code;
      }),
    };
  };
  await runWithServices("test", undefined, host);
  expect(calls.filter((call) => call === down)).toHaveLength(1);
});

test("even an exited unrelated container prevents shutdown", async () => {
  const { host, calls } = fixture();
  host.containers = "123abc\n";
  await runWithServices("test", undefined, host);
  expect(calls.at(-1)).toBe("docker ps -aq");
});

test("manual up pins a service until explicit down, including an already running Desktop", async () => {
  const { host, calls } = fixture();
  host.docker = true;
  await runWithServices("up", undefined, host);
  await runWithServices("dev", undefined, host);
  expect(calls).not.toContain(down);
  await runWithServices("down", undefined, host);
  expect(calls.filter((call) => !call.startsWith("docker info")).slice(-3)).toEqual([
    down,
    "docker ps -aq",
    quit,
  ]);
});

test("a remote Docker context cannot shut down the local Desktop", async () => {
  const { host, calls } = fixture();
  host.docker = true;
  host.localDesktop = async () => false;
  await runWithServices("down", undefined, host);
  expect(calls).toEqual([down]);
});

test("a Docker-only fixture releases Desktop without starting Postgres", async () => {
  const { host, calls } = fixture();
  await runWithServices("docker", undefined, host);
  expect(calls.filter((call) => !call.startsWith("docker info"))).toEqual([
    "open -gj -a Docker",
    "test",
    "docker ps -aq",
    quit,
  ]);
});

test("cleans partial Compose startup without running the command", async () => {
  const { host, calls } = fixture();
  const exec = host.exec.bind(host);
  host.exec = async (command, args) => {
    const result = await exec(command, args);
    if (args.includes("up")) throw new Error("health check failed");
    return result;
  };
  await expect(runWithServices("test", undefined, host)).rejects.toThrow("health check failed");
  expect(calls).not.toContain("test");
  expect(calls).toContain(down);
  expect(calls.at(-1)).toBe(quit);
});
