import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  collectSensitiveEnvEntries,
  findLeakedViteEnvVars,
  formatConfigCheckReport,
  loadDotenvFiles,
  parseEnvFile,
  planVercelBuild,
  scanBuildDirectoryForSecrets,
  validateDeploymentConfig,
} from "./deploy-policy.ts";
import { runConfigCheck } from "./check-config.ts";
import { runSnapshotBackup, runSnapshotRestore } from "./snapshot.ts";
import { executeVercelBuild } from "./vercel-build.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const validAuthSecret = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const validInstanceSecret = "4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce";
const validZipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

describe("community deployment policy and packaging", () => {
  it("plans isolated Vercel production and preview builds, fails closed on crossover, and strips private Kanvil env", () => {
    const prodPlan = planVercelBuild({
      VERCEL_ENV: "production",
      CONVEX_DEPLOY_KEY: "prod:demo-prod|0123456789abcdef0123456789abcdef",
      COMMUNITY_SITE_URL: "https://feedback.example.test",
      DATABASE_URL: "postgres://private-kanvil",
      BETTER_AUTH_SECRET: "private-kanvil-secret-do-not-pass",
      KANVIL_URL: "https://kanvil.internal.test",
    });
    expect(prodPlan.ok).toBe(true);
    if (prodPlan.ok) {
      expect(prodPlan.mode).toBe("production");
      expect(prodPlan.args).toEqual([
        "exec",
        "convex",
        "deploy",
        "--cmd",
        "pnpm build",
        "--cmd-url-env-var-name",
        "VITE_CONVEX_URL",
      ]);
      expect(prodPlan.env.DATABASE_URL).toBeUndefined();
      expect(prodPlan.env.BETTER_AUTH_SECRET).toBeUndefined();
      expect(prodPlan.env.KANVIL_URL).toBeUndefined();
    }

    const previewPlan = planVercelBuild({
      VERCEL_ENV: "preview",
      VERCEL_GIT_COMMIT_REF: "feat/KAN-137 preview#branch",
      CONVEX_DEPLOY_KEY: "preview:demo-team:community|0123456789abcdef",
      COMMUNITY_PRODUCTION_CONVEX_URL: "https://prod-community.convex.cloud",
      COMMUNITY_PRODUCTION_ORIGIN: "https://feedback.example.test",
      COMMUNITY_SITE_URL: "https://preview-137.vercel.app",
      BETTER_AUTH_SECRET: "private-kanvil-secret",
    });
    expect(previewPlan.ok).toBe(true);
    if (previewPlan.ok) {
      expect(previewPlan.mode).toBe("preview");
      expect(previewPlan.previewName).toBe("feat/KAN-137-preview-branch");
      expect(previewPlan.args).toEqual([
        "exec",
        "convex",
        "deploy",
        "--cmd",
        "pnpm build",
        "--cmd-url-env-var-name",
        "VITE_CONVEX_URL",
        "--preview-create",
        "feat/KAN-137-preview-branch",
      ]);
      expect(previewPlan.env.BETTER_AUTH_SECRET).toBeUndefined();
    }

    // Preview with production deploy key fails closed.
    const previewWithProdKey = planVercelBuild({
      VERCEL_ENV: "preview",
      CONVEX_DEPLOY_KEY: "prod:demo-prod|0123456789abcdef",
    });
    expect(previewWithProdKey.ok).toBe(false);
    if (!previewWithProdKey.ok) {
      expect(previewWithProdKey.errors.join("\n")).toContain("never use a production");
    }

    // Preview without preview deploy key or production isolation guard fails closed.
    const unisolatedPreview = planVercelBuild({
      VERCEL_ENV: "preview",
      VITE_CONVEX_URL: "https://someone.convex.cloud",
    });
    expect(unisolatedPreview.ok).toBe(false);
    if (!unisolatedPreview.ok) {
      expect(unisolatedPreview.errors.join("\n")).toContain("fail closed without isolation");
    }

    // Preview pointing at production Convex URL, derived Convex site URL, or production site origin fails closed.
    const crossoverPreview = planVercelBuild({
      VERCEL_ENV: "preview",
      VITE_CONVEX_URL: "https://prod-community.convex.cloud",
      VITE_CONVEX_SITE_URL: "https://prod-community.convex.site",
      COMMUNITY_PRODUCTION_CONVEX_URL: "https://prod-community.convex.cloud",
      COMMUNITY_PRODUCTION_ORIGIN: "https://feedback.example.test",
      COMMUNITY_SITE_URL: "https://feedback.example.test",
    });
    expect(crossoverPreview.ok).toBe(false);
    if (!crossoverPreview.ok) {
      expect(crossoverPreview.errors.join("\n")).toContain("COMMUNITY_PRODUCTION_CONVEX_URL");
      expect(crossoverPreview.errors.join("\n")).toContain("derived production Convex site origin");
      expect(crossoverPreview.errors.join("\n")).toContain("COMMUNITY_PRODUCTION_ORIGIN");
    }

    // Preview with a dedicated non-production Convex URL and distinct production guard passes.
    const isolatedStaticPreview = planVercelBuild({
      VERCEL_ENV: "preview",
      VITE_CONVEX_URL: "https://preview-community.convex.cloud",
      COMMUNITY_PRODUCTION_CONVEX_URL: "https://prod-community.convex.cloud",
    });
    expect(isolatedStaticPreview.ok).toBe(true);

    // Production with a preview deploy key fails closed.
    const prodWithPreviewKey = planVercelBuild({
      VERCEL_ENV: "production",
      CONVEX_DEPLOY_KEY: "preview:demo:app|0123456789abcdef",
    });
    expect(prodWithPreviewKey.ok).toBe(false);
  });

  it("blocks secret-like VITE_* variables and refuses browser bundles containing server secrets", () => {
    expect(
      findLeakedViteEnvVars({
        VITE_CONVEX_URL: "https://community.convex.cloud",
        VITE_PORTAL_NAME: "Xenon",
        VITE_COMMUNITY_AUTH_SECRET: validAuthSecret,
        VITE_CONVEX_DEPLOY_KEY: "prod:secret",
        VITE_DATABASE_URL: "postgres://bad",
      }),
    ).toEqual(["VITE_COMMUNITY_AUTH_SECRET", "VITE_CONVEX_DEPLOY_KEY", "VITE_DATABASE_URL"]);

    const distDir = createTempDir("kanvil-community-scan-");
    mkdirSync(join(distDir, "assets"), { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<html><body>ok</body></html>");
    writeFileSync(join(distDir, "assets/app.js"), `console.log("safe");`);

    const secretEnv = {
      COMMUNITY_AUTH_SECRET: validAuthSecret,
      COMMUNITY_RESEND_API_KEY: "re_synthetic_secret_987654321",
    };
    const entries = collectSensitiveEnvEntries(secretEnv);
    expect(scanBuildDirectoryForSecrets(distDir, entries)).toEqual([]);

    // Injecting a raw server secret into a built asset causes executeVercelBuild to refuse and wipe dist.
    const leakyDist = createTempDir("kanvil-community-leaky-");
    expect(() =>
      executeVercelBuild({
        env: {
          VERCEL_ENV: "production",
          VITE_CONVEX_URL: "https://prod.convex.cloud",
          COMMUNITY_AUTH_SECRET: validAuthSecret,
        },
        appRoot: leakyDist,
        distDir: join(leakyDist, "dist"),
        runCommand: () => {
          mkdirSync(join(leakyDist, "dist/assets"), { recursive: true });
          writeFileSync(
            join(leakyDist, "dist/assets/chunk.js"),
            `const leaked = "${validAuthSecret}";`,
          );
        },
      }),
    ).toThrow("COMMUNITY_AUTH_SECRET in assets/chunk.js");
    // Error must never echo the raw secret value.
    try {
      executeVercelBuild({
        env: {
          VERCEL_ENV: "production",
          VITE_CONVEX_URL: "https://prod.convex.cloud",
          COMMUNITY_AUTH_SECRET: validAuthSecret,
        },
        appRoot: leakyDist,
        distDir: join(leakyDist, "dist"),
        runCommand: () => {
          mkdirSync(join(leakyDist, "dist"), { recursive: true });
          writeFileSync(join(leakyDist, "dist/index.html"), validAuthSecret);
        },
      });
    } catch (error) {
      expect(String(error)).not.toContain(validAuthSecret);
    }

    // Dotenv files (.env.local / .env.production) are checked before build and during post-build scanning.
    const dotenvApp = createTempDir("kanvil-community-dotenv-");
    writeFileSync(join(dotenvApp, ".env.local"), `VITE_COMMUNITY_AUTH_SECRET=${validAuthSecret}\n`);
    expect(loadDotenvFiles(dotenvApp, "production").VITE_COMMUNITY_AUTH_SECRET).toBe(
      validAuthSecret,
    );
    expect(() =>
      executeVercelBuild({
        env: { VERCEL_ENV: "production", VITE_CONVEX_URL: "https://prod.convex.cloud" },
        appRoot: dotenvApp,
        distDir: join(dotenvApp, "dist"),
        runCommand: () => undefined,
      }),
    ).toThrow("VITE_COMMUNITY_AUTH_SECRET");

    const dotenvSecretApp = createTempDir("kanvil-community-dotenv-secret-");
    writeFileSync(
      join(dotenvSecretApp, ".env.production"),
      `COMMUNITY_AUTH_SECRET=${validAuthSecret}\n`,
    );
    expect(() =>
      executeVercelBuild({
        env: { VERCEL_ENV: "production", VITE_CONVEX_URL: "https://prod.convex.cloud" },
        appRoot: dotenvSecretApp,
        distDir: join(dotenvSecretApp, "dist"),
        runCommand: () => {
          mkdirSync(join(dotenvSecretApp, "dist"), { recursive: true });
          writeFileSync(join(dotenvSecretApp, "dist/index.html"), validAuthSecret);
        },
      }),
    ).toThrow("COMMUNITY_AUTH_SECRET in index.html");
  });

  it("validates self-hosted and Vercel configs, rejects missing/placeholder/private values, and never logs secrets", () => {
    const validSelfHostedEnv = {
      COMMUNITY_SITE_URL: "https://feedback.example.test",
      COMMUNITY_CONVEX_URL: "https://convex.feedback.example.test",
      COMMUNITY_CONVEX_SITE_URL: "https://auth.feedback.example.test",
      COMMUNITY_INSTANCE_NAME: "xenon-community",
      COMMUNITY_INSTANCE_SECRET: validInstanceSecret,
      COMMUNITY_AUTH_SECRET: validAuthSecret,
      COMMUNITY_GITHUB_CLIENT_ID: "gh-client-123",
      COMMUNITY_GITHUB_CLIENT_SECRET: "gh-secret-super-private-value",
      COMMUNITY_RESEND_API_KEY: "re_super_private_api_key_1234",
      COMMUNITY_EMAIL_FROM: "Xenon Community <no-reply@feedback.example.test>",
    };
    const ok = validateDeploymentConfig(validSelfHostedEnv, { target: "self-hosted" });
    expect(ok.ok).toBe(true);
    expect(ok.summary.callbacks).toEqual({
      github: "https://auth.feedback.example.test/oauth/github/callback",
      google: "https://auth.feedback.example.test/oauth/google/callback",
    });
    const report = formatConfigCheckReport(ok);
    expect(report).toContain("OK");
    expect(report).toContain("https://auth.feedback.example.test/oauth/github/callback");
    expect(report).not.toContain(validAuthSecret);
    expect(report).not.toContain(validInstanceSecret);
    expect(report).not.toContain("gh-secret-super-private-value");
    expect(report).not.toContain("re_super_private_api_key_1234");

    // Missing settings, placeholder secrets, private Kanvil vars, and shared preview secrets fail closed.
    const badSelfHosted = validateDeploymentConfig(
      {
        COMMUNITY_SITE_URL: "http://feedback.example.test",
        COMMUNITY_INSTANCE_NAME: "bad name!",
        COMMUNITY_INSTANCE_SECRET:
          "0000000000000000000000000000000000000000000000000000000000000000",
        COMMUNITY_AUTH_SECRET: "change-me-to-a-32-character-secret-value",
        COMMUNITY_GITHUB_CLIENT_ID: "gh-only",
        BETTER_AUTH_SECRET: "private-kanvil-secret",
      },
      { target: "self-hosted" },
    );
    expect(badSelfHosted.ok).toBe(false);
    expect(badSelfHosted.errors.join("\n")).toContain("BETTER_AUTH_SECRET");
    expect(badSelfHosted.errors.join("\n")).toContain("COMMUNITY_SITE_URL");
    expect(badSelfHosted.errors.join("\n")).toContain("COMMUNITY_AUTH_SECRET");
    expect(badSelfHosted.errors.join("\n")).toContain("COMMUNITY_INSTANCE_SECRET");
    expect(badSelfHosted.errors.join("\n")).toContain("COMMUNITY_GITHUB_CLIENT_ID");

    const sharedPreviewSecret = validateDeploymentConfig(
      {
        COMMUNITY_SITE_URL: "https://preview-137.vercel.app",
        CONVEX_DEPLOY_KEY: "preview:team:community|0123456789abcdef",
        COMMUNITY_AUTH_SECRET: validAuthSecret,
        COMMUNITY_PRODUCTION_AUTH_SECRET: validAuthSecret,
      },
      { target: "vercel-preview" },
    );
    expect(sharedPreviewSecret.ok).toBe(false);
    expect(sharedPreviewSecret.errors.join("\n")).toContain("isolated from production secrets");

    // parseEnvFile + runConfigCheck read from an isolated env file without ambient env bleed.
    const envDir = createTempDir("kanvil-community-env-");
    const envFile = join(envDir, ".env");
    writeFileSync(
      envFile,
      [
        "# Comment line",
        'export COMMUNITY_SITE_URL="https://feedback.example.test"',
        "COMMUNITY_CONVEX_URL=https://convex.feedback.example.test",
        "COMMUNITY_CONVEX_SITE_URL=https://auth.feedback.example.test",
        "COMMUNITY_INSTANCE_NAME=xenon-community",
        `COMMUNITY_INSTANCE_SECRET=${validInstanceSecret}`,
        `COMMUNITY_AUTH_SECRET=${validAuthSecret}`,
      ].join("\n"),
    );
    expect(parseEnvFile(readFileSync(envFile, "utf8")).COMMUNITY_SITE_URL).toBe(
      "https://feedback.example.test",
    );
    const cliResult = runConfigCheck(["--target", "self-hosted", "--env-file", envFile]);
    expect(cliResult.ok).toBe(true);
  });

  it("enforces snapshot backup and restore guardrails without overwriting existing archives", () => {
    const workDir = createTempDir("kanvil-community-snapshot-");
    const backupFile = join(workDir, "community.zip");
    const selfHostedEnv = {
      CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210",
      CONVEX_SELF_HOSTED_ADMIN_KEY: "self-hosted-admin-key-0123456789",
      DATABASE_URL: "postgres://private-kanvil-should-be-stripped",
    };

    const recordedCalls: { command: string; args: readonly string[]; hasDbUrl: boolean }[] = [];
    const result = runSnapshotBackup({
      output: backupFile,
      env: selfHostedEnv,
      appRoot: workDir,
      runCommand: (command, args, options) => {
        recordedCalls.push({ command, args, hasDbUrl: options.env.DATABASE_URL !== undefined });
        writeFileSync(backupFile, validZipBytes);
      },
    });
    expect(result.target).toBe("self-hosted");
    expect(recordedCalls).toEqual([
      {
        command: "pnpm",
        args: ["exec", "convex", "export", "--path", backupFile, "--include-file-storage"],
        hasDbUrl: false,
      },
    ]);
    expect(statSync(backupFile).mode & 0o777).toBe(0o600);

    // Refuses overwriting an existing backup file.
    expect(() =>
      runSnapshotBackup({
        output: backupFile,
        env: selfHostedEnv,
        appRoot: workDir,
        runCommand: () => undefined,
      }),
    ).toThrow("Refusing to overwrite");

    // Refuses ambiguous target (--prod with self-hosted vars) and missing target.
    expect(() =>
      runSnapshotBackup({
        output: join(workDir, "ambiguous.zip"),
        prod: true,
        env: selfHostedEnv,
        appRoot: workDir,
        runCommand: () => undefined,
      }),
    ).toThrow("Ambiguous target");
    expect(() =>
      runSnapshotBackup({
        output: join(workDir, "missing-target.zip"),
        env: {},
        appRoot: workDir,
        runCommand: () => undefined,
      }),
    ).toThrow("Missing deployment target");

    // Cleans up invalid/non-ZIP backup output.
    const invalidBackup = join(workDir, "bad.zip");
    expect(() =>
      runSnapshotBackup({
        output: invalidBackup,
        prod: true,
        env: {},
        appRoot: workDir,
        runCommand: () => {
          writeFileSync(invalidBackup, "not-a-zip");
        },
      }),
    ).toThrow("not a valid ZIP snapshot");

    // Restore validates ZIP header, requires --yes for --replace-all, and runs convex import cleanly.
    const notZip = join(workDir, "plain.txt");
    writeFileSync(notZip, "hello");
    expect(() =>
      runSnapshotRestore({
        file: notZip,
        env: selfHostedEnv,
        appRoot: workDir,
        runCommand: () => undefined,
      }),
    ).toThrow("missing ZIP header");

    expect(() =>
      runSnapshotRestore({
        file: backupFile,
        replaceAll: true,
        yes: false,
        env: selfHostedEnv,
        appRoot: workDir,
        runCommand: () => undefined,
      }),
    ).toThrow("pass --yes");

    const restoreCalls: string[][] = [];
    runSnapshotRestore({
      file: backupFile,
      replaceAll: true,
      yes: true,
      env: selfHostedEnv,
      appRoot: workDir,
      runCommand: (_command, args) => {
        restoreCalls.push([...args]);
      },
    });
    expect(restoreCalls).toEqual([
      ["exec", "convex", "import", "--format", "zip", "--replace-all", "--yes", backupFile],
    ]);
  });

  it("keeps Vercel config, self-hosted Compose, Caddyfile, and .env.example pinned and free of secrets or private Kanvil deps", () => {
    const vercelJson = z
      .object({
        installCommand: z.string(),
        buildCommand: z.string(),
        outputDirectory: z.string(),
        rewrites: z.array(z.object({ source: z.string(), destination: z.string() })),
        headers: z.array(
          z.object({
            source: z.string(),
            headers: z.array(z.object({ key: z.string(), value: z.string() })),
          }),
        ),
      })
      .parse(JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")));
    expect(vercelJson.installCommand).toContain("pnpm install --frozen-lockfile");
    expect(vercelJson.buildCommand).toBe("node scripts/vercel-build.ts");
    expect(vercelJson.outputDirectory).toBe("dist");
    expect(vercelJson.rewrites[0]?.destination).toBe("/index.html");
    const rewritePattern = new RegExp(`^${vercelJson.rewrites[0]?.source ?? ""}$`);
    expect(rewritePattern.test("/favicon.svg")).toBe(false);
    expect(rewritePattern.test("/favicon.ico")).toBe(false);
    expect(rewritePattern.test("/apple-touch-icon.png")).toBe(false);
    expect(rewritePattern.test("/xenon/roadmap")).toBe(true);
    const vercelCsp = vercelJson.headers
      .flatMap((rule) => rule.headers)
      .find((header) => header.key === "Content-Security-Policy")?.value;
    expect(vercelCsp).toContain("script-src 'self'");
    expect(vercelCsp).toContain("frame-ancestors 'none'");

    const composeYml = readFileSync(
      new URL("../deploy/self-hosted/compose.yml", import.meta.url),
      "utf8",
    );
    expect(composeYml).toContain("@sha256:");
    expect(composeYml).not.toContain(":latest");
    expect(composeYml).toContain("convex-data:/convex/data");
    expect(composeYml).not.toContain("BETTER_AUTH_SECRET");
    expect(composeYml).not.toContain("KANVIL_URL");
    expect(composeYml).not.toContain("postgres:18");

    const caddyfile = readFileSync(
      new URL("../deploy/self-hosted/Caddyfile", import.meta.url),
      "utf8",
    );
    expect(caddyfile).toContain("try_files {path} /index.html");
    expect(caddyfile).toContain("/healthz");
    expect(caddyfile).toContain("Content-Security-Policy");
    expect(caddyfile).toContain("script-src 'self'");

    const envExample = parseEnvFile(
      readFileSync(new URL("../deploy/self-hosted/.env.example", import.meta.url), "utf8"),
    );
    for (const secretKey of [
      "COMMUNITY_INSTANCE_SECRET",
      "COMMUNITY_AUTH_SECRET",
      "COMMUNITY_GITHUB_CLIENT_SECRET",
      "COMMUNITY_GOOGLE_CLIENT_SECRET",
      "COMMUNITY_RESEND_API_KEY",
      "COMMUNITY_BOOTSTRAP_TOKEN",
    ]) {
      expect(envExample[secretKey]).toBe("");
    }
  });
});
