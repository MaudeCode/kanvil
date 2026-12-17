import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectSensitiveEnvEntries,
  findLeakedViteEnvVars,
  loadDotenvFiles,
  planVercelBuild,
  scanBuildDirectoryForSecrets,
  type EnvRecord,
} from "./deploy-policy.ts";

export interface BuildCommandRunner {
  (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ): void;
}

const defaultRunner: BuildCommandRunner = (command, args, options) => {
  execFileSync(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: "inherit",
  });
};

export function executeVercelBuild(
  options: {
    env?: EnvRecord;
    appRoot?: string;
    distDir?: string;
    runCommand?: BuildCommandRunner;
  } = {},
) {
  const env = options.env ?? process.env;
  const appRoot = options.appRoot ?? resolve(import.meta.dirname, "..");
  const distDir = options.distDir ?? resolve(appRoot, "dist");
  const runCommand = options.runCommand ?? defaultRunner;

  const plan = planVercelBuild(env);
  if (!plan.ok) {
    throw new Error(`Community deployment build refused:\n- ${plan.errors.join("\n- ")}`);
  }

  const dotenvVars = loadDotenvFiles(
    appRoot,
    plan.mode === "development" ? "development" : "production",
  );
  const leakedDotenv = findLeakedViteEnvVars(dotenvVars);
  if (leakedDotenv.length > 0) {
    throw new Error(
      `Community deployment build refused:\n- Refusing to expose server or private secrets via dotenv VITE_* variables: ${leakedDotenv.join(", ")}.`,
    );
  }

  runCommand(plan.command, plan.args, { cwd: appRoot, env: plan.env });

  if (existsSync(distDir)) {
    const secrets = collectSensitiveEnvEntries({ ...dotenvVars, ...env });
    const findings = scanBuildDirectoryForSecrets(distDir, secrets);
    if (findings.length > 0) {
      rmSync(distDir, { recursive: true, force: true });
      const summary = findings.map((finding) => `${finding.varName} in ${finding.file}`).join(", ");
      throw new Error(
        `Refusing build output: server secret value leaked into browser bundle (${summary}).`,
      );
    }
  }

  return plan;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const plan = executeVercelBuild();
    console.info(
      `Community build verified (${plan.mode}${plan.previewName ? `, preview=${plan.previewName}` : ""}).`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
