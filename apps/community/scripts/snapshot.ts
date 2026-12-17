import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, openSync, readSync, closeSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { stripPrivateKanvilEnv, type EnvRecord } from "./deploy-policy.ts";

export interface SnapshotCommandRunner {
  (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ): void;
}

const defaultRunner: SnapshotCommandRunner = (command, args, options) => {
  execFileSync(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: "inherit",
  });
};

const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function isZipFile(filePath: string): boolean {
  const fd = openSync(filePath, "r");
  try {
    const header = Buffer.alloc(4);
    const bytesRead = readSync(fd, header, 0, 4, 0);
    return bytesRead === 4 && header.equals(zipHeader);
  } finally {
    closeSync(fd);
  }
}

function resolveTarget(env: EnvRecord, prod: boolean): { mode: "prod" | "self-hosted" } {
  const selfHostedUrl = env.CONVEX_SELF_HOSTED_URL?.trim() ?? "";
  const selfHostedKey = env.CONVEX_SELF_HOSTED_ADMIN_KEY?.trim() ?? "";
  const hasSelfHosted = selfHostedUrl.length > 0 || selfHostedKey.length > 0;

  if (prod && hasSelfHosted) {
    throw new Error(
      "Ambiguous target: pass --prod for Convex Cloud or set CONVEX_SELF_HOSTED_URL and CONVEX_SELF_HOSTED_ADMIN_KEY for self-hosted Convex, not both.",
    );
  }
  if (prod) {
    return { mode: "prod" };
  }
  if (!selfHostedUrl || !selfHostedKey) {
    throw new Error(
      "Missing deployment target: pass --prod for Convex Cloud or set both CONVEX_SELF_HOSTED_URL and CONVEX_SELF_HOSTED_ADMIN_KEY for self-hosted Convex.",
    );
  }
  return { mode: "self-hosted" };
}

export function runSnapshotBackup(options: {
  output: string;
  prod?: boolean;
  includeFileStorage?: boolean;
  env?: EnvRecord;
  appRoot?: string;
  runCommand?: SnapshotCommandRunner;
}) {
  const env = options.env ?? process.env;
  const appRoot = options.appRoot ?? resolve(import.meta.dirname, "..");
  const runCommand = options.runCommand ?? defaultRunner;
  const outputPath = resolve(options.output);
  if (!options.output.trim()) {
    throw new Error("Pass --output <new-snapshot.zip>. Existing files are never overwritten.");
  }
  if (existsSync(outputPath)) {
    throw new Error(`Refusing to overwrite existing backup file: ${outputPath}`);
  }

  const target = resolveTarget(env, Boolean(options.prod));
  const args = ["exec", "convex", "export", "--path", outputPath];
  if (options.includeFileStorage !== false) {
    args.push("--include-file-storage");
  }
  if (target.mode === "prod") {
    args.push("--prod");
  }

  try {
    runCommand("pnpm", args, { cwd: appRoot, env: stripPrivateKanvilEnv(env) });
    if (!existsSync(outputPath) || statSync(outputPath).size === 0 || !isZipFile(outputPath)) {
      throw new Error(`Backup archive ${outputPath} is missing or not a valid ZIP snapshot.`);
    }
    chmodSync(outputPath, 0o600);
  } catch (error) {
    if (existsSync(outputPath)) {
      rmSync(outputPath, { force: true });
    }
    throw error;
  }

  return { outputPath, target: target.mode };
}

export function runSnapshotRestore(options: {
  file: string;
  prod?: boolean;
  replaceAll?: boolean;
  yes?: boolean;
  env?: EnvRecord;
  appRoot?: string;
  runCommand?: SnapshotCommandRunner;
}) {
  const env = options.env ?? process.env;
  const appRoot = options.appRoot ?? resolve(import.meta.dirname, "..");
  const runCommand = options.runCommand ?? defaultRunner;
  const filePath = resolve(options.file);
  if (!options.file.trim()) {
    throw new Error("Pass --file <snapshot.zip> to restore a Convex Community backup.");
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new Error(`Backup archive not found: ${filePath}`);
  }
  if (!isZipFile(filePath)) {
    throw new Error(
      "Choose a valid Convex ZIP snapshot created by pnpm community:backup (missing ZIP header).",
    );
  }

  const target = resolveTarget(env, Boolean(options.prod));
  if (options.replaceAll && !options.yes) {
    throw new Error(
      "Restoring with --replace-all deletes existing tables and records in the target deployment; pass --yes to confirm.",
    );
  }

  const args = ["exec", "convex", "import", "--format", "zip"];
  if (options.replaceAll) {
    args.push("--replace-all", "--yes");
  } else {
    args.push("--replace", "--yes");
  }
  if (target.mode === "prod") {
    args.push("--prod");
  }
  args.push(filePath);

  runCommand("pnpm", args, { cwd: appRoot, env: stripPrivateKanvilEnv(env) });
  return { filePath, target: target.mode };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [subcommand, ...rest] = process.argv.slice(2);
    if (subcommand === "backup") {
      const { values } = parseArgs({
        args: rest,
        options: {
          output: { type: "string" },
          prod: { type: "boolean", default: false },
          "no-file-storage": { type: "boolean", default: false },
        },
      });
      const result = runSnapshotBackup({
        output: values.output ?? "",
        prod: values.prod,
        includeFileStorage: !values["no-file-storage"],
      });
      console.info(
        `Backed up Community (${result.target}) to ${result.outputPath} (mode 0600). Retain COMMUNITY_AUTH_SECRET and self-hosted .env separately.`,
      );
    } else if (subcommand === "restore") {
      const { values } = parseArgs({
        args: rest,
        options: {
          file: { type: "string" },
          prod: { type: "boolean", default: false },
          "replace-all": { type: "boolean", default: false },
          yes: { type: "boolean", default: false },
        },
      });
      const result = runSnapshotRestore({
        file: values.file ?? "",
        prod: values.prod,
        replaceAll: values["replace-all"],
        yes: values.yes,
      });
      console.info(
        `Restored Community snapshot (${result.target}) from ${result.filePath}. Verify settings with convex run access:deploymentCheck '{}'.`,
      );
    } else {
      throw new Error(
        "Usage: snapshot.ts <backup --output <file.zip> | restore --file <file.zip> [--replace-all --yes]> [--prod]",
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
