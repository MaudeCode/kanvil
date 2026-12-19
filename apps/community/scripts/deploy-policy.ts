import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

export type CommunityDeploymentTarget = "self-hosted" | "vercel-production" | "vercel-preview";

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export const COMMUNITY_OAUTH_GITHUB_CALLBACK_PATH = "/oauth/github/callback";
export const COMMUNITY_OAUTH_GOOGLE_CALLBACK_PATH = "/oauth/google/callback";

export const COMMUNITY_SERVER_SECRET_VARS = [
  "COMMUNITY_AUTH_SECRET",
  "COMMUNITY_GITHUB_CLIENT_SECRET",
  "COMMUNITY_GOOGLE_CLIENT_SECRET",
  "COMMUNITY_RESEND_API_KEY",
  "COMMUNITY_BOOTSTRAP_TOKEN",
  "COMMUNITY_INSTANCE_SECRET",
  "CONVEX_DEPLOY_KEY",
  "CONVEX_SELF_HOSTED_ADMIN_KEY",
  "INSTANCE_SECRET",
  "AWS_SECRET_ACCESS_KEY",
  "POSTGRES_URL",
  "MYSQL_URL",
] as const;

export const PRIVATE_KANVIL_ENV_VARS = [
  "DATABASE_URL",
  "TEST_DATABASE_URL",
  "KANVIL_URL",
  "KANVIL_API_URL",
  "KANVIL_SETUP_TOKEN",
  "BETTER_AUTH_SECRET",
  "POSTGRES_PASSWORD",
  "OIDC_DISCOVERY_URL",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "DISCORD_CLIENT_ID",
  "DISCORD_CLIENT_SECRET",
  "SMTP_URL",
  "SMTP_FROM",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "RABBITMQ_URL",
  "ELASTICSEARCH_URL",
  "ELASTICSEARCH_API_KEY",
  "EXPO_ACCESS_TOKEN",
] as const;

const privateKanvilForbiddenConfigVars = [
  "DATABASE_URL",
  "KANVIL_URL",
  "KANVIL_API_URL",
  "KANVIL_SETUP_TOKEN",
  "BETTER_AUTH_SECRET",
  "POSTGRES_PASSWORD",
] as const;

const sensitiveViteVarPattern =
  /^VITE_.*(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|DEPLOY_KEY|ADMIN_KEY|API_KEY|CLIENT_SECRET|PRIVATE|DATABASE_URL|POSTGRES|MYSQL|SMTP|RESEND|BETTER_AUTH|KANVIL_URL|KANVIL_API|BOOTSTRAP)/i;

const placeholderPatterns = [
  /^change[-_ ]?me/i,
  /^replace[-_ ]?with/i,
  /^your[-_ ]/i,
  /^example[-_ ]/i,
  /^<[^>]+>$/,
  /^todo$/i,
  /^(.)\1{7,}$/,
];

const scannableExtensions = new Set([
  ".html",
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".json",
  ".map",
  ".txt",
  ".svg",
]);

function nonEmpty(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  return placeholderPatterns.some((pattern) => pattern.test(trimmed));
}

export function parseExactOrigin(
  value: string | undefined | null,
  options: { requireHttps?: boolean } = {},
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("*") || trimmed.includes("?")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (options.requireHttps && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.origin === "null") return null;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
  if (parsed.search || parsed.hash) return null;
  return parsed.origin;
}

export function deriveConvexSiteOrigin(convexOrigin: string | null): string | null {
  if (!convexOrigin) return null;
  try {
    const parsed = new URL(convexOrigin);
    if (parsed.hostname.endsWith(".convex.cloud")) {
      parsed.hostname = `${parsed.hostname.slice(0, -".convex.cloud".length)}.convex.site`;
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function findLeakedViteEnvVars(env: EnvRecord): string[] {
  const leaked: string[] = [];
  for (const [key, rawValue] of Object.entries(env)) {
    if (!key.startsWith("VITE_")) continue;
    if (!nonEmpty(rawValue)) continue;
    if (sensitiveViteVarPattern.test(key)) {
      leaked.push(key);
    }
  }
  return leaked.toSorted();
}

export function stripPrivateKanvilEnv(env: EnvRecord): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = { ...env };
  for (const key of PRIVATE_KANVIL_ENV_VARS) {
    delete cleaned[key];
  }
  return cleaned;
}

export function collectSensitiveEnvEntries(
  env: EnvRecord,
): readonly { readonly name: string; readonly value: string }[] {
  const entries: { name: string; value: string }[] = [];
  const seenNames = new Set<string>();
  for (const name of [...COMMUNITY_SERVER_SECRET_VARS, ...PRIVATE_KANVIL_ENV_VARS]) {
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    const value = nonEmpty(env[name]);
    if (value && value.length >= 8) {
      entries.push({ name, value });
    }
  }
  return entries;
}

export interface SecretScanFinding {
  readonly file: string;
  readonly varName: string;
}

export function scanBuildDirectoryForSecrets(
  distDir: string,
  secretEntries: readonly { readonly name: string; readonly value: string }[],
): SecretScanFinding[] {
  if (secretEntries.length === 0) return [];
  const findings: SecretScanFinding[] = [];
  const stack = [distDir];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of readdirSync(current)) {
      const fullPath = join(current, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!scannableExtensions.has(extname(entry).toLowerCase())) continue;
      const content = readFileSync(fullPath, "utf8");
      const relPath = relative(distDir, fullPath);
      for (const secret of secretEntries) {
        if (content.includes(secret.value)) {
          findings.push({ file: relPath, varName: secret.name });
        }
      }
    }
  }
  return findings;
}

export function sanitizePreviewName(raw: string | undefined): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || "preview";
}

export type VercelBuildPlan =
  | {
      readonly ok: true;
      readonly mode: "production" | "preview" | "development";
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Record<string, string | undefined>;
      readonly convexDeploy: boolean;
      readonly previewName?: string;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
    };

export function planVercelBuild(env: EnvRecord): VercelBuildPlan {
  const errors: string[] = [];
  const leaked = findLeakedViteEnvVars(env);
  if (leaked.length > 0) {
    errors.push(
      `Refusing to expose server or private secrets via client VITE_* variables: ${leaked.join(", ")}.`,
    );
  }

  const rawVercelEnv = nonEmpty(env.VERCEL_ENV)?.toLowerCase();
  const mode: "production" | "preview" | "development" =
    rawVercelEnv === "production"
      ? "production"
      : rawVercelEnv === "preview"
        ? "preview"
        : "development";

  const deployKey = nonEmpty(env.CONVEX_DEPLOY_KEY);
  const viteConvexUrl = nonEmpty(env.VITE_CONVEX_URL);
  const viteConvexSiteUrl = nonEmpty(env.VITE_CONVEX_SITE_URL);
  const siteUrl = nonEmpty(env.COMMUNITY_SITE_URL);
  const prodConvexUrl = nonEmpty(env.COMMUNITY_PRODUCTION_CONVEX_URL);
  const prodConvexSiteUrl = nonEmpty(env.COMMUNITY_PRODUCTION_SITE_URL);
  const prodSiteOrigin = nonEmpty(env.COMMUNITY_PRODUCTION_ORIGIN);

  const parsedViteConvexUrl = viteConvexUrl
    ? parseExactOrigin(viteConvexUrl, { requireHttps: mode !== "development" })
    : null;
  if (viteConvexUrl && !parsedViteConvexUrl) {
    errors.push(
      mode === "development"
        ? "VITE_CONVEX_URL must be an exact http or https origin."
        : "VITE_CONVEX_URL must be an exact https origin in production and preview builds.",
    );
  }

  const parsedViteConvexSiteUrl = viteConvexSiteUrl
    ? parseExactOrigin(viteConvexSiteUrl, { requireHttps: mode !== "development" })
    : null;
  if (viteConvexSiteUrl && !parsedViteConvexSiteUrl) {
    errors.push(
      mode === "development"
        ? "VITE_CONVEX_SITE_URL must be an exact http or https origin."
        : "VITE_CONVEX_SITE_URL must be an exact https origin in production and preview builds.",
    );
  }

  const parsedSiteUrl = siteUrl
    ? parseExactOrigin(siteUrl, { requireHttps: mode !== "development" })
    : null;
  if (siteUrl && !parsedSiteUrl) {
    errors.push(
      mode === "development"
        ? "COMMUNITY_SITE_URL must be an exact http or https origin."
        : "COMMUNITY_SITE_URL must be an exact https origin.",
    );
  }

  const parsedProdConvexUrl = prodConvexUrl
    ? parseExactOrigin(prodConvexUrl, { requireHttps: true })
    : null;
  if (prodConvexUrl && !parsedProdConvexUrl) {
    errors.push("COMMUNITY_PRODUCTION_CONVEX_URL must be an exact https origin.");
  }

  const parsedProdConvexSiteUrl = prodConvexSiteUrl
    ? parseExactOrigin(prodConvexSiteUrl, { requireHttps: true })
    : null;
  if (prodConvexSiteUrl && !parsedProdConvexSiteUrl) {
    errors.push("COMMUNITY_PRODUCTION_SITE_URL must be an exact https origin.");
  }

  const parsedProdSiteOrigin = prodSiteOrigin
    ? parseExactOrigin(prodSiteOrigin, { requireHttps: true })
    : null;
  if (prodSiteOrigin && !parsedProdSiteOrigin) {
    errors.push("COMMUNITY_PRODUCTION_ORIGIN must be an exact https origin.");
  }

  if (mode === "production") {
    if (deployKey) {
      if (!deployKey.startsWith("prod:")) {
        errors.push(
          "Production builds require a Convex production deploy key (`prod:...`); refusing non-production key.",
        );
      } else if (isPlaceholderValue(deployKey.slice("prod:".length))) {
        errors.push("CONVEX_DEPLOY_KEY contains a placeholder value.");
      }
    } else if (!parsedViteConvexUrl) {
      errors.push(
        "Production builds require a Convex production deploy key (`prod:...`) or an explicit HTTPS VITE_CONVEX_URL.",
      );
    }

    if (errors.length > 0) return { ok: false, errors };
    const cleanEnv = stripPrivateKanvilEnv(env);
    if (deployKey) {
      return {
        ok: true,
        mode,
        command: "pnpm",
        args: [
          "exec",
          "convex",
          "deploy",
          "--cmd",
          "pnpm build",
          "--cmd-url-env-var-name",
          "VITE_CONVEX_URL",
        ],
        env: cleanEnv,
        convexDeploy: true,
      };
    }
    return {
      ok: true,
      mode,
      command: "pnpm",
      args: ["build"],
      env: cleanEnv,
      convexDeploy: false,
    };
  }

  if (mode === "preview") {
    if (deployKey?.startsWith("prod:")) {
      errors.push("Preview builds must never use a production CONVEX_DEPLOY_KEY (`prod:...`).");
    }
    if (parsedViteConvexUrl && parsedProdConvexUrl && parsedViteConvexUrl === parsedProdConvexUrl) {
      errors.push("Preview VITE_CONVEX_URL must not point to COMMUNITY_PRODUCTION_CONVEX_URL.");
    }
    if (
      parsedViteConvexSiteUrl &&
      parsedProdConvexSiteUrl &&
      parsedViteConvexSiteUrl === parsedProdConvexSiteUrl
    ) {
      errors.push("Preview VITE_CONVEX_SITE_URL must not point to COMMUNITY_PRODUCTION_SITE_URL.");
    }
    const derivedProdSite = deriveConvexSiteOrigin(parsedProdConvexUrl);
    if (parsedViteConvexSiteUrl && derivedProdSite && parsedViteConvexSiteUrl === derivedProdSite) {
      errors.push(
        "Preview VITE_CONVEX_SITE_URL must not match the derived production Convex site origin.",
      );
    }
    if (parsedSiteUrl && parsedProdSiteOrigin && parsedSiteUrl === parsedProdSiteOrigin) {
      errors.push("Preview COMMUNITY_SITE_URL must not match COMMUNITY_PRODUCTION_ORIGIN.");
    }

    if (deployKey) {
      if (!deployKey.startsWith("preview:")) {
        errors.push(
          "Preview builds with CONVEX_DEPLOY_KEY require a Convex preview deploy key (`preview:...`).",
        );
      } else if (isPlaceholderValue(deployKey.slice("preview:".length))) {
        errors.push("CONVEX_DEPLOY_KEY contains a placeholder value.");
      }
      if (viteConvexUrl) {
        errors.push(
          "Unset manual VITE_CONVEX_URL when using a Convex preview deploy key so Convex injects the isolated preview deployment URL.",
        );
      }
    } else if (!parsedViteConvexUrl || !parsedProdConvexUrl) {
      errors.push(
        "Preview builds fail closed without isolation: configure a Convex preview deploy key (`preview:...`), or set both a dedicated HTTPS VITE_CONVEX_URL and COMMUNITY_PRODUCTION_CONVEX_URL to enforce non-production separation.",
      );
    }

    if (errors.length > 0) return { ok: false, errors };
    const cleanEnv = stripPrivateKanvilEnv(env);
    if (deployKey) {
      const previewName = sanitizePreviewName(
        nonEmpty(env.VERCEL_GIT_COMMIT_REF) ?? nonEmpty(env.VERCEL_BRANCH_URL) ?? undefined,
      );
      return {
        ok: true,
        mode,
        command: "pnpm",
        args: [
          "exec",
          "convex",
          "deploy",
          "--cmd",
          "pnpm build",
          "--cmd-url-env-var-name",
          "VITE_CONVEX_URL",
          "--preview-create",
          previewName,
        ],
        env: cleanEnv,
        convexDeploy: true,
        previewName,
      };
    }
    return {
      ok: true,
      mode,
      command: "pnpm",
      args: ["build"],
      env: cleanEnv,
      convexDeploy: false,
    };
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    mode: "development",
    command: "pnpm",
    args: ["build"],
    env: stripPrivateKanvilEnv(env),
    convexDeploy: false,
  };
}

export interface DeploymentConfigSummary {
  readonly target: CommunityDeploymentTarget;
  readonly siteUrl: string | null;
  readonly convexUrl: string | null;
  readonly convexSiteUrl: string | null;
  readonly trustedOrigins: readonly string[];
  readonly methods: {
    readonly providers: readonly ("github" | "google")[];
    readonly emailLink: boolean;
    readonly passkey: boolean;
  };
  readonly callbacks: {
    readonly github: string | null;
    readonly google: string | null;
  };
}

export interface DeploymentConfigCheckResult {
  readonly ok: boolean;
  readonly target: CommunityDeploymentTarget;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly summary: DeploymentConfigSummary;
}

const instanceNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,62}$/;
const instanceSecretPattern = /^[0-9a-fA-F]{64}$/;

export function validateDeploymentConfig(
  env: EnvRecord,
  options: {
    target: CommunityDeploymentTarget;
    allowHttp?: boolean;
  },
): DeploymentConfigCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const requireHttps = !options.allowHttp;

  const leaked = findLeakedViteEnvVars(env);
  if (leaked.length > 0) {
    errors.push(
      `Client-exposed VITE_* variables must not hold secrets or private settings: ${leaked.join(", ")}.`,
    );
  }

  for (const forbidden of privateKanvilForbiddenConfigVars) {
    if (nonEmpty(env[forbidden])) {
      errors.push(
        `Private Kanvil variable ${forbidden} must not be configured in Community deployment settings.`,
      );
    }
  }

  const rawSiteUrl = nonEmpty(env.COMMUNITY_SITE_URL);
  const siteUrl = parseExactOrigin(rawSiteUrl, { requireHttps });
  if (!siteUrl) {
    errors.push(
      requireHttps
        ? "COMMUNITY_SITE_URL must be set to an exact https origin (for example https://feedback.example.com)."
        : "COMMUNITY_SITE_URL must be set to an exact http or https origin.",
    );
  }

  const trustedOrigins = new Set<string>(siteUrl ? [siteUrl] : []);
  for (const rawEntry of (env.COMMUNITY_TRUSTED_ORIGINS ?? "").split(",")) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const parsed = parseExactOrigin(trimmed, { requireHttps });
    if (!parsed) {
      errors.push(
        `COMMUNITY_TRUSTED_ORIGINS contains an invalid origin (exact ${requireHttps ? "https" : "http/https"} origins only, no wildcards).`,
      );
    } else {
      trustedOrigins.add(parsed);
    }
  }

  const authSecret = nonEmpty(env.COMMUNITY_AUTH_SECRET);
  if (!authSecret || authSecret.length < 32) {
    errors.push("COMMUNITY_AUTH_SECRET must be set to at least 32 random characters.");
  } else if (isPlaceholderValue(authSecret)) {
    errors.push("COMMUNITY_AUTH_SECRET must not use an example or placeholder value.");
  }

  const prodAuthSecret = nonEmpty(env.COMMUNITY_PRODUCTION_AUTH_SECRET);
  if (options.target === "vercel-preview" && authSecret && prodAuthSecret) {
    if (authSecret === prodAuthSecret) {
      errors.push("Preview COMMUNITY_AUTH_SECRET must be isolated from production secrets.");
    }
  }

  const githubId = nonEmpty(env.COMMUNITY_GITHUB_CLIENT_ID);
  const githubSecret = nonEmpty(env.COMMUNITY_GITHUB_CLIENT_SECRET);
  if ((githubId !== null) !== (githubSecret !== null)) {
    errors.push(
      "COMMUNITY_GITHUB_CLIENT_ID and COMMUNITY_GITHUB_CLIENT_SECRET must be set together.",
    );
  } else if (githubId && githubSecret) {
    if (isPlaceholderValue(githubId) || isPlaceholderValue(githubSecret)) {
      errors.push("GitHub OAuth credentials must not use placeholder values.");
    }
  }

  const googleId = nonEmpty(env.COMMUNITY_GOOGLE_CLIENT_ID);
  const googleSecret = nonEmpty(env.COMMUNITY_GOOGLE_CLIENT_SECRET);
  if ((googleId !== null) !== (googleSecret !== null)) {
    errors.push(
      "COMMUNITY_GOOGLE_CLIENT_ID and COMMUNITY_GOOGLE_CLIENT_SECRET must be set together.",
    );
  } else if (googleId && googleSecret) {
    if (isPlaceholderValue(googleId) || isPlaceholderValue(googleSecret)) {
      errors.push("Google OAuth credentials must not use placeholder values.");
    }
  }

  const resendKey = nonEmpty(env.COMMUNITY_RESEND_API_KEY);
  const emailFrom = nonEmpty(env.COMMUNITY_EMAIL_FROM);
  if ((resendKey !== null) !== (emailFrom !== null)) {
    errors.push("COMMUNITY_RESEND_API_KEY and COMMUNITY_EMAIL_FROM must be set together.");
  } else if (resendKey && emailFrom) {
    if (isPlaceholderValue(resendKey)) {
      errors.push("COMMUNITY_RESEND_API_KEY must not use a placeholder value.");
    }
  }

  const bootstrapToken = nonEmpty(env.COMMUNITY_BOOTSTRAP_TOKEN);
  if (bootstrapToken) {
    if (bootstrapToken.length < 32) {
      errors.push("COMMUNITY_BOOTSTRAP_TOKEN must be at least 32 characters when set.");
    } else if (isPlaceholderValue(bootstrapToken)) {
      errors.push("COMMUNITY_BOOTSTRAP_TOKEN must not use a placeholder value.");
    }
  }

  const providers: ("github" | "google")[] = [];
  if (githubId && githubSecret) providers.push("github");
  if (googleId && googleSecret) providers.push("google");
  const emailLink = Boolean(resendKey && emailFrom);
  if (providers.length === 0 && !emailLink) {
    warnings.push(
      "No Community sign-in method (GitHub, Google, or email link) is configured; portal runs read-only until at least one method is enabled.",
    );
  }

  let convexUrl: string | null = null;
  let convexSiteUrl: string | null = null;

  if (options.target === "self-hosted") {
    const instanceName = nonEmpty(env.COMMUNITY_INSTANCE_NAME) ?? nonEmpty(env.INSTANCE_NAME);
    if (!instanceName || !instanceNamePattern.test(instanceName)) {
      errors.push(
        "COMMUNITY_INSTANCE_NAME must be 2-63 alphanumeric, hyphen, or underscore characters.",
      );
    }

    const instanceSecret = nonEmpty(env.COMMUNITY_INSTANCE_SECRET) ?? nonEmpty(env.INSTANCE_SECRET);
    if (
      !instanceSecret ||
      !instanceSecretPattern.test(instanceSecret) ||
      isPlaceholderValue(instanceSecret)
    ) {
      errors.push(
        "COMMUNITY_INSTANCE_SECRET must be a random 64-character hexadecimal string (32 bytes).",
      );
    }

    const rawConvexUrl = nonEmpty(env.COMMUNITY_CONVEX_URL) ?? nonEmpty(env.VITE_CONVEX_URL);
    convexUrl = parseExactOrigin(rawConvexUrl, { requireHttps });
    if (!convexUrl) {
      errors.push(
        requireHttps
          ? "COMMUNITY_CONVEX_URL (or VITE_CONVEX_URL) must be an exact https origin."
          : "COMMUNITY_CONVEX_URL (or VITE_CONVEX_URL) must be an exact http or https origin.",
      );
    }

    const rawConvexSiteUrl =
      nonEmpty(env.COMMUNITY_CONVEX_SITE_URL) ??
      nonEmpty(env.VITE_CONVEX_SITE_URL) ??
      nonEmpty(env.CONVEX_SITE_URL);
    convexSiteUrl = parseExactOrigin(rawConvexSiteUrl, { requireHttps });
    if (!convexSiteUrl) {
      errors.push(
        requireHttps
          ? "COMMUNITY_CONVEX_SITE_URL (or VITE_CONVEX_SITE_URL / CONVEX_SITE_URL) must be an exact https origin."
          : "COMMUNITY_CONVEX_SITE_URL (or VITE_CONVEX_SITE_URL / CONVEX_SITE_URL) must be an exact http or https origin.",
      );
    }
  } else {
    const vercelEnv = options.target === "vercel-production" ? "production" : "preview";
    const plan = planVercelBuild({ ...env, VERCEL_ENV: vercelEnv });
    if (!plan.ok) {
      errors.push(...plan.errors);
    }

    const rawConvexUrl = nonEmpty(env.VITE_CONVEX_URL);
    convexUrl = rawConvexUrl ? parseExactOrigin(rawConvexUrl, { requireHttps }) : null;
    const rawConvexSiteUrl = nonEmpty(env.VITE_CONVEX_SITE_URL) ?? nonEmpty(env.CONVEX_SITE_URL);
    convexSiteUrl =
      (rawConvexSiteUrl ? parseExactOrigin(rawConvexSiteUrl, { requireHttps }) : null) ??
      deriveConvexSiteOrigin(convexUrl);
  }

  return {
    ok: errors.length === 0,
    target: options.target,
    errors,
    warnings,
    summary: {
      target: options.target,
      siteUrl,
      convexUrl,
      convexSiteUrl,
      trustedOrigins: [...trustedOrigins],
      methods: {
        providers,
        emailLink,
        passkey:
          Boolean(siteUrl) &&
          Boolean(authSecret && authSecret.length >= 32 && !isPlaceholderValue(authSecret)) &&
          (providers.length > 0 || emailLink),
      },
      callbacks: {
        github: convexSiteUrl ? `${convexSiteUrl}${COMMUNITY_OAUTH_GITHUB_CALLBACK_PATH}` : null,
        google: convexSiteUrl ? `${convexSiteUrl}${COMMUNITY_OAUTH_GOOGLE_CALLBACK_PATH}` : null,
      },
    },
  };
}

export function formatConfigCheckReport(result: DeploymentConfigCheckResult): string {
  const lines: string[] = [
    `Community deployment check (${result.target}): ${result.ok ? "OK" : "FAILED"}`,
    `  Site origin:        ${result.summary.siteUrl ?? "(missing)"}`,
    `  Convex URL:         ${result.summary.convexUrl ?? "(injected by convex deploy)"}`,
    `  Convex site origin: ${result.summary.convexSiteUrl ?? "(derived by Convex deployment)"}`,
    `  Trusted origins:    ${result.summary.trustedOrigins.length > 0 ? result.summary.trustedOrigins.join(", ") : "(none)"}`,
    `  Sign-in methods:    ${[...result.summary.methods.providers, ...(result.summary.methods.emailLink ? ["email-link"] : []), ...(result.summary.methods.passkey ? ["passkey"] : [])].join(", ") || "(read-only)"}`,
  ];
  if (result.summary.callbacks.github) {
    lines.push(`  GitHub callback:    ${result.summary.callbacks.github}`);
  }
  if (result.summary.callbacks.google) {
    lines.push(`  Google callback:    ${result.summary.callbacks.google}`);
  }
  for (const warning of result.warnings) {
    lines.push(`  Warning: ${warning}`);
  }
  for (const error of result.errors) {
    lines.push(`  Error: ${error}`);
  }
  return lines.join("\n");
}

export function parseEnvFile(contents: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

// Loads Vite-compatible dotenv files (.env, .env.local, .env.<mode>, .env.<mode>.local) in order.
export function loadDotenvFiles(dir: string, mode = "production"): Record<string, string> {
  const merged: Record<string, string> = {};
  const names = [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`];
  for (const name of names) {
    const filePath = join(dir, name);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) continue;
    Object.assign(merged, parseEnvFile(readFileSync(filePath, "utf8")));
  }
  return merged;
}
