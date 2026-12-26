import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv, promisify } from "node:util";
import { z } from "zod";

const project = "kanvil-development";
const compose = ["compose", "-f", "compose.dev.yml"];
const port = 55462;
const modes = z.enum(["dev", "test", "docker", "up", "down"]);
const leases = z.object({
  pids: z.array(z.number()),
  database: z.boolean(),
  startedDocker: z.boolean(),
});

function start() {
  const [command, ...args] = process.argv.slice(3);
  if (!command) throw new Error("Expected a command to run");
  // Give the command its own process group so a signal also reaches pnpm's children.
  const group = process.platform !== "win32";
  const child = spawn(command, args, { stdio: "inherit", detached: group });
  return {
    finished: new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 143)));
    }),
    stop(signal: NodeJS.Signals) {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        // The group may have exited before Node dispatches close.
        if (!missingProcess(error)) throw error;
      }
    },
  };
}

function missingProcess(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ESRCH";
}

const system = {
  directory: join(homedir(), ".cache", project),
  pid: process.pid,
  async localDesktop() {
    if (process.platform !== "darwin" || process.env.DOCKER_HOST) return false;
    const context = await system.exec("docker", ["context", "show"]);
    return context === "desktop-linux" || context === "default";
  },
  signals: process,
  start,
  alive(pid: number) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return !missingProcess(error);
    }
  },
  reachable() {
    return new Promise<boolean>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      const finish = (connected: boolean) => {
        socket.destroy();
        resolve(connected);
      };
      socket.once("connect", () => finish(true));
      socket.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED") finish(false);
        else reject(error);
      });
      socket.setTimeout(1000, () => socket.destroy(new Error("Local PostgreSQL probe timed out")));
    });
  },
  async exec(command: string, args: string[]) {
    const { stdout } = await promisify(execFile)(command, args, {
      env: { ...process.env, COMPOSE_PROJECT_NAME: project },
      timeout: args[0] === "info" ? 5000 : 180000,
    });
    return stdout.trim();
  },
};

type Host = Omit<typeof system, "signals"> & { signals: NodeJS.EventEmitter };
type State = z.infer<typeof leases>;

// Serialize the probe, Compose and shutdown together across all worktrees. SQLite releases
// the write lock on process death. Never hold it while running the user's command.
async function locked(host: Host, change: (state: State) => Promise<void>) {
  mkdirSync(host.directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(host.directory, "leases.sqlite"), { timeout: 300000 });
  try {
    db.exec(
      "BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY, data TEXT)",
    );
    const data = db.prepare("SELECT data FROM lease WHERE id = 1").get()?.data;
    const state: State =
      typeof data === "string"
        ? leases.parse(JSON.parse(data))
        : { pids: [], database: false, startedDocker: false };
    state.pids = state.pids.filter(host.alive);
    await change(state);
    db.prepare("INSERT OR REPLACE INTO lease VALUES (1, ?)").run(JSON.stringify(state));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function dockerInfo(host: Host) {
  return host.exec("docker", ["info", "--format", "{{.OperatingSystem}}"]);
}

async function ensureDocker(host: Host, state: State) {
  try {
    await dockerInfo(host);
  } catch (error) {
    if (!(await host.localDesktop())) throw error;
    await host.exec("open", ["-gj", "-a", "Docker"]);
    state.startedDocker = true;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await dockerInfo(host).catch(() => "")) return;
      await delay(1000);
    }
    throw new Error("Docker Desktop did not become ready", { cause: error });
  }
}

async function cleanup(host: Host, state: State, manual = false) {
  if (state.pids.length) {
    if (manual) throw new Error("PostgreSQL is in use by another Kanvil command");
    return;
  }
  const teardown = manual || state.database;
  if (teardown) {
    await host.exec("docker", [...compose, "down"]);
    state.database = false;
  }
  const checkIdle = teardown || state.startedDocker;
  state.startedDocker = false;
  if (checkIdle && (await host.localDesktop())) {
    if ((await dockerInfo(host)) !== "Docker Desktop") return;
    if ((await host.exec("docker", ["ps", "-aq"])).trim()) return;
    await host
      .exec("osascript", ["-e", 'quit app "Docker Desktop"'])
      .catch(() => host.exec("osascript", ["-e", 'quit app "Docker"']));
  }
}

async function acquire(mode: z.infer<typeof modes>, host: Host) {
  await locked(host, async (state) => {
    if (mode === "down") return cleanup(host, state, true);
    const manual = mode === "up";
    try {
      if (mode === "docker") await ensureDocker(host, state);
      else if ((manual && !state.database) || !(await host.reachable())) {
        await ensureDocker(host, state);
        state.database = true;
        await host.exec("docker", [...compose, "up", "-d", "--wait"]);
      }
    } catch (error) {
      await cleanup(host, state);
      throw error;
    }
    // Manual up transfers ownership to the caller, even during an automatic run.
    if (manual) {
      state.database = false;
      state.startedDocker = false;
    } else {
      // A reachable listener may belong to another live lease. Join it under the same lock.
      state.pids.push(host.pid);
    }
  });
}

export async function runWithServices(
  mode: z.infer<typeof modes>,
  url: string | undefined,
  host: Host,
) {
  const target = url === undefined ? undefined : new URL(url);
  const local =
    !target ||
    ((target.searchParams.get("host") ?? target.hostname) === "127.0.0.1" &&
      (target.searchParams.get("port") ?? target.port) === String(port));
  let leased = false;
  let child: ReturnType<typeof start> | undefined;
  let interrupted = 0;
  const stop = (signal: NodeJS.Signals) => {
    interrupted = signal === "SIGINT" ? 130 : 143;
    child?.stop(signal);
  };
  const interrupt = () => stop("SIGINT");
  const terminate = () => stop("SIGTERM");
  host.signals.on("SIGINT", interrupt);
  host.signals.on("SIGTERM", terminate);
  try {
    if (local) {
      await acquire(mode, host);
      leased = mode !== "up" && mode !== "down";
    }
    if (mode === "up" || mode === "down" || interrupted) return interrupted;
    child = host.start();
    const code = await child.finished;
    return interrupted || code;
  } finally {
    child = undefined;
    try {
      if (leased)
        await locked(host, async (state) => {
          state.pids = state.pids.filter((pid) => pid !== host.pid);
          await cleanup(host, state);
        });
    } finally {
      host.signals.off("SIGINT", interrupt);
      host.signals.off("SIGTERM", terminate);
    }
  }
}

if (import.meta.main) {
  const mode = modes.parse(process.argv[2]);
  const url =
    mode === "dev"
      ? (process.env.DATABASE_URL ??
        (existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")).DATABASE_URL : undefined))
      : mode === "test"
        ? process.env.TEST_DATABASE_URL
        : undefined;
  process.exitCode = await runWithServices(mode, url, system);
}
