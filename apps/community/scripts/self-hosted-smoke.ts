import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  collectSensitiveEnvEntries,
  scanBuildDirectoryForSecrets,
  stripPrivateKanvilEnv,
  validateDeploymentConfig,
} from "./deploy-policy.ts";
import { runSnapshotBackup, runSnapshotRestore } from "./snapshot.ts";

const appRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(appRoot, "../..");
const composeFile = resolve(appRoot, "deploy/self-hosted/compose.yml");

function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate an ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

function runText(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): string {
  return execFileSync(command, [...args], {
    cwd: options.cwd ?? appRoot,
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const deploymentCheckSchema = z.object({
  ok: z.boolean(),
  issues: z.array(z.string()),
  siteUrl: z.string().nullable(),
  convexSiteUrl: z.string().nullable(),
  trustedOrigins: z.array(z.string()),
  methods: z.object({
    providers: z.array(z.enum(["github", "google"])),
    emailLink: z.boolean(),
    passkey: z.boolean(),
  }),
  callbacks: z.object({
    github: z.string().nullable(),
    google: z.string().nullable(),
  }),
  hasOwner: z.boolean(),
  bootstrapArmed: z.boolean(),
  boardCount: z.number(),
});

const bootstrapStatusSchema = z.object({
  hasOwner: z.boolean(),
  ownerCount: z.number(),
  hasActiveToken: z.boolean(),
  tokenExpiresAt: z.number().optional(),
});

function parseConvexJson<T>(raw: string, schema: z.ZodType<T>): T {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error(`Expected JSON object from Convex CLI, received: ${raw}`);
  }
  return schema.parse(JSON.parse(raw.slice(start, end + 1)));
}

async function waitForHttpOk(url: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      // Retry until timeout.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "kanvil-community-self-hosted-"));
  const distDir = join(workDir, "dist");
  const snapshotPath = join(workDir, "backup.zip");
  const id = randomBytes(4).toString("hex");
  const primaryProject = `kanvil-community-smoke-${id}`;
  const restoreProject = `kanvil-community-restore-${id}`;

  const [webPort, convexPort, sitePort, restoreWebPort, restoreConvexPort, restoreSitePort] =
    await Promise.all([
      allocateFreePort(),
      allocateFreePort(),
      allocateFreePort(),
      allocateFreePort(),
      allocateFreePort(),
      allocateFreePort(),
    ]);

  const instanceSecret = randomBytes(32).toString("hex");
  const authSecret = randomBytes(32).toString("hex");
  const githubSecret = `ghs_synthetic_${randomBytes(12).toString("hex")}`;
  const webOrigin = `http://127.0.0.1:${webPort}`;
  const convexOrigin = `http://127.0.0.1:${convexPort}`;
  const convexSiteOrigin = `http://127.0.0.1:${sitePort}`;

  const baseEnv = stripPrivateKanvilEnv(process.env);
  const composeEnv: Record<string, string | undefined> = {
    ...baseEnv,
    COMPOSE_PROJECT_NAME: primaryProject,
    COMMUNITY_INSTANCE_NAME: `smoke_${id}`,
    COMMUNITY_INSTANCE_SECRET: instanceSecret,
    COMMUNITY_SITE_URL: webOrigin,
    COMMUNITY_CONVEX_URL: convexOrigin,
    COMMUNITY_CONVEX_SITE_URL: convexSiteOrigin,
    COMMUNITY_WEB_PORT: String(webPort),
    COMMUNITY_CONVEX_PORT: String(convexPort),
    COMMUNITY_CONVEX_SITE_PORT: String(sitePort),
    COMMUNITY_DIST_DIR: distDir,
    COMMUNITY_AUTH_SECRET: authSecret,
    COMMUNITY_GITHUB_CLIENT_ID: "synthetic-github-id",
    COMMUNITY_GITHUB_CLIENT_SECRET: githubSecret,
  };

  const restoreComposeEnv: Record<string, string | undefined> = {
    ...composeEnv,
    COMPOSE_PROJECT_NAME: restoreProject,
    COMMUNITY_INSTANCE_NAME: `restore_${id}`,
    COMMUNITY_CONVEX_URL: `http://127.0.0.1:${restoreConvexPort}`,
    COMMUNITY_CONVEX_SITE_URL: `http://127.0.0.1:${restoreSitePort}`,
    COMMUNITY_WEB_PORT: String(restoreWebPort),
    COMMUNITY_CONVEX_PORT: String(restoreConvexPort),
    COMMUNITY_CONVEX_SITE_PORT: String(restoreSitePort),
  };

  try {
    // 1. Validate self-hosted config with missing settings (fail closed) and valid synthetic settings.
    const missingCheck = validateDeploymentConfig(
      { COMMUNITY_INSTANCE_NAME: `smoke_${id}` },
      { target: "self-hosted", allowHttp: true },
    );
    if (missingCheck.ok) {
      throw new Error(
        "Expected self-hosted config check to fail when required settings are missing",
      );
    }
    const validCheck = validateDeploymentConfig(composeEnv, {
      target: "self-hosted",
      allowHttp: true,
    });
    if (!validCheck.ok) {
      throw new Error(`Valid self-hosted config failed: ${validCheck.errors.join("; ")}`);
    }

    // 2. Build static Community artifact with synthetic server secrets in env and verify zero leakage.
    runText("pnpm", ["--filter", "@kanvil/community", "exec", "vp", "build", "--outDir", distDir], {
      cwd: repoRoot,
      env: {
        ...composeEnv,
        VITE_CONVEX_URL: convexOrigin,
        VITE_CONVEX_SITE_URL: convexSiteOrigin,
      },
    });
    const leakedSecrets = scanBuildDirectoryForSecrets(
      distDir,
      collectSensitiveEnvEntries(composeEnv),
    );
    if (leakedSecrets.length > 0) {
      throw new Error(
        `Server secrets leaked into static Community bundle: ${JSON.stringify(leakedSecrets)}`,
      );
    }

    // 3. Start disposable self-hosted Convex + Caddy static host.
    runText("docker", ["compose", "-f", composeFile, "up", "-d", "--wait"], { env: composeEnv });
    await waitForHttpOk(`${convexOrigin}/version`);
    await waitForHttpOk(`${webOrigin}/healthz`);

    const adminKeyLine = runText(
      "docker",
      ["compose", "-f", composeFile, "exec", "-T", "convex-backend", "./generate_admin_key.sh"],
      { env: composeEnv },
    );
    const adminKey = adminKeyLine.split(/\r?\n/).at(-1)?.trim() ?? "";
    if (!adminKey) throw new Error("Failed to generate self-hosted Convex admin key");

    const convexCliEnv: Record<string, string | undefined> = {
      ...baseEnv,
      CONVEX_SELF_HOSTED_URL: convexOrigin,
      CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
    };

    // 4. Deploy Convex functions to disposable self-hosted backend without dirtying tracked _generated files.
    runText("pnpm", ["exec", "convex", "deploy", "--yes", "--codegen=disable"], {
      env: convexCliEnv,
    });

    // 5. Verify missing settings fail closed in live access:deploymentCheck.
    const missingLive = parseConvexJson(
      runText("pnpm", ["exec", "convex", "run", "access:deploymentCheck", "{}"], {
        env: convexCliEnv,
      }),
      deploymentCheckSchema,
    );
    if (missingLive.ok || missingLive.issues.length === 0) {
      throw new Error("Expected access:deploymentCheck to report missing settings before env set");
    }

    // 6. Configure synthetic Community auth settings on the disposable backend.
    // Note: CONVEX_SITE_URL is built-in and derived automatically from CONVEX_SITE_ORIGIN.
    for (const [key, value] of [
      ["COMMUNITY_SITE_URL", webOrigin],
      ["COMMUNITY_AUTH_SECRET", authSecret],
      ["COMMUNITY_GITHUB_CLIENT_ID", "synthetic-github-id"],
      ["COMMUNITY_GITHUB_CLIENT_SECRET", githubSecret],
    ] as const) {
      runText("pnpm", ["exec", "convex", "env", "set", key, value], { env: convexCliEnv });
    }

    const healthyLiveRaw = runText(
      "pnpm",
      ["exec", "convex", "run", "access:deploymentCheck", "{}"],
      { env: convexCliEnv },
    );
    if (healthyLiveRaw.includes(authSecret) || healthyLiveRaw.includes(githubSecret)) {
      throw new Error("access:deploymentCheck leaked a secret value");
    }
    const healthyLive = parseConvexJson(healthyLiveRaw, deploymentCheckSchema);
    if (
      !healthyLive.ok ||
      healthyLive.callbacks.github !== `${convexSiteOrigin}/oauth/github/callback`
    ) {
      throw new Error(`Unexpected live deploymentCheck result: ${healthyLiveRaw}`);
    }

    // 7. Persist a real record in Convex storage (armed bootstrap state in installationConfig).
    runText("pnpm", ["exec", "convex", "run", "access:issueBootstrapToken", "{}"], {
      env: convexCliEnv,
    });
    const beforeRestart = parseConvexJson(
      runText("pnpm", ["exec", "convex", "run", "access:bootstrapStatus", "{}"], {
        env: convexCliEnv,
      }),
      bootstrapStatusSchema,
    );
    if (!beforeRestart.hasActiveToken) {
      throw new Error("Expected bootstrap token record to be saved in Convex storage");
    }

    // 8. Export snapshot backup (mode 0600 ZIP with file storage).
    runSnapshotBackup({
      output: snapshotPath,
      env: convexCliEnv,
      appRoot,
    });

    // 9. Restart convex-backend container and verify saved record + auth config + SPA deep link.
    runText("docker", ["compose", "-f", composeFile, "restart", "convex-backend"], {
      env: composeEnv,
    });
    await waitForHttpOk(`${convexOrigin}/version`);

    const afterRestart = parseConvexJson(
      runText("pnpm", ["exec", "convex", "run", "access:bootstrapStatus", "{}"], {
        env: convexCliEnv,
      }),
      bootstrapStatusSchema,
    );
    if (
      !afterRestart.hasActiveToken ||
      afterRestart.tokenExpiresAt !== beforeRestart.tokenExpiresAt
    ) {
      throw new Error("Saved Convex record did not persist across container restart");
    }
    const authAfterRestart = parseConvexJson(
      runText("pnpm", ["exec", "convex", "run", "access:deploymentCheck", "{}"], {
        env: convexCliEnv,
      }),
      deploymentCheckSchema,
    );
    if (!authAfterRestart.ok) {
      throw new Error("Auth configuration did not persist across container restart");
    }

    // Verify SPA deep-link rewrite & asset 404 handling on Caddy static host.
    const deepLinkRes = await fetch(`${webOrigin}/xenon/p/vertical-tab-groups-sync`);
    const deepLinkBody = await deepLinkRes.text();
    if (
      deepLinkRes.status !== 200 ||
      !deepLinkBody.includes('<div id="root"></div>') ||
      deepLinkRes.headers.get("cache-control") !== "no-cache" ||
      deepLinkRes.headers.get("x-content-type-options") !== "nosniff"
    ) {
      throw new Error(
        `Unexpected deep-link response: status=${deepLinkRes.status} cache=${deepLinkRes.headers.get("cache-control")}`,
      );
    }
    const missingAssetRes = await fetch(`${webOrigin}/assets/nonexistent-chunk.js`);
    if (missingAssetRes.status !== 404) {
      throw new Error(`Expected missing static asset to return 404, got ${missingAssetRes.status}`);
    }

    // 10. Restore snapshot into a completely fresh second disposable Convex backend and verify record recovery.
    runText("docker", ["compose", "-f", composeFile, "up", "-d", "--wait", "convex-backend"], {
      env: restoreComposeEnv,
    });
    await waitForHttpOk(`http://127.0.0.1:${restoreConvexPort}/version`);
    const restoreAdminKeyLine = runText(
      "docker",
      ["compose", "-f", composeFile, "exec", "-T", "convex-backend", "./generate_admin_key.sh"],
      { env: restoreComposeEnv },
    );
    const restoreAdminKey = restoreAdminKeyLine.split(/\r?\n/).at(-1)?.trim() ?? "";
    const restoreCliEnv: Record<string, string | undefined> = {
      ...baseEnv,
      CONVEX_SELF_HOSTED_URL: `http://127.0.0.1:${restoreConvexPort}`,
      CONVEX_SELF_HOSTED_ADMIN_KEY: restoreAdminKey,
    };
    runText("pnpm", ["exec", "convex", "deploy", "--yes", "--codegen=disable"], {
      env: restoreCliEnv,
    });
    const beforeRestore = parseConvexJson(
      runText("pnpm", ["exec", "convex", "run", "access:bootstrapStatus", "{}"], {
        env: restoreCliEnv,
      }),
      bootstrapStatusSchema,
    );
    if (beforeRestore.hasActiveToken) {
      throw new Error("Expected fresh restore target backend to start empty");
    }

    runSnapshotRestore({
      file: snapshotPath,
      replaceAll: true,
      yes: true,
      env: restoreCliEnv,
      appRoot,
    });

    const afterRestore = parseConvexJson(
      runText("pnpm", ["exec", "convex", "run", "access:bootstrapStatus", "{}"], {
        env: restoreCliEnv,
      }),
      bootstrapStatusSchema,
    );
    if (
      !afterRestore.hasActiveToken ||
      afterRestore.tokenExpiresAt !== beforeRestart.tokenExpiresAt
    ) {
      throw new Error("Restored backend did not recover the saved record from snapshot");
    }

    console.info(
      "Self-hosted Community smoke passed: config checks, secret-free static build, SPA deep-link rewrites, restart persistence, and snapshot restore verified.",
    );
  } finally {
    try {
      runText("docker", ["compose", "-f", composeFile, "down", "-v", "--remove-orphans"], {
        env: composeEnv,
      });
    } catch {
      // Ignore teardown errors if primary stack never started.
    }
    try {
      runText("docker", ["compose", "-f", composeFile, "down", "-v", "--remove-orphans"], {
        env: restoreComposeEnv,
      });
    } catch {
      // Ignore teardown errors if restore stack never started.
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
