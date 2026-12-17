import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  formatConfigCheckReport,
  parseEnvFile,
  validateDeploymentConfig,
  type CommunityDeploymentTarget,
  type EnvRecord,
} from "./deploy-policy.ts";

function parseTarget(raw: string | undefined): CommunityDeploymentTarget {
  if (raw === "self-hosted" || raw === "vercel-production" || raw === "vercel-preview") {
    return raw;
  }
  throw new Error(
    "Pass --target self-hosted | vercel-production | vercel-preview [--env-file <path>] [--allow-http].",
  );
}

export function runConfigCheck(argv: readonly string[], defaultEnv: EnvRecord = process.env) {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      target: { type: "string" },
      "env-file": { type: "string" },
      "allow-http": { type: "boolean", default: false },
    },
  });
  const target = parseTarget(values.target);
  const env: EnvRecord = values["env-file"]
    ? parseEnvFile(readFileSync(values["env-file"], "utf8"))
    : defaultEnv;
  return validateDeploymentConfig(env, {
    target,
    allowHttp: values["allow-http"],
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = runConfigCheck(process.argv.slice(2));
    console.info(formatConfigCheckReport(result));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
