import { createResendMailAdapter, type CommunityMailAdapter } from "./mail";

export type CommunitySocialProviderId = "github" | "google";

// Must match `@convex-dev/auth`'s `OAUTH_CODE_PARAM` / `OAUTH_ERROR_PARAM` (`lib/oauthParams.ts`).
export const COMMUNITY_OAUTH_CODE_PARAM = "convexAuthCode";
export const COMMUNITY_OAUTH_ERROR_PARAM = "convexAuthError";

export interface CommunityAuthEnvInput {
  readonly COMMUNITY_SITE_URL?: string | undefined;
  readonly COMMUNITY_TRUSTED_ORIGINS?: string | undefined;
  readonly COMMUNITY_AUTH_SECRET?: string | undefined;
  readonly CONVEX_SITE_URL?: string | undefined;
  readonly COMMUNITY_GITHUB_CLIENT_ID?: string | undefined;
  readonly COMMUNITY_GITHUB_CLIENT_SECRET?: string | undefined;
  readonly COMMUNITY_GOOGLE_CLIENT_ID?: string | undefined;
  readonly COMMUNITY_GOOGLE_CLIENT_SECRET?: string | undefined;
  readonly COMMUNITY_RESEND_API_KEY?: string | undefined;
  readonly COMMUNITY_EMAIL_FROM?: string | undefined;
  readonly COMMUNITY_RESEND_API_URL?: string | undefined;
  readonly COMMUNITY_BOOTSTRAP_TOKEN?: string | undefined;
}

export interface CommunityAuthMethods {
  readonly providers: readonly { readonly id: CommunitySocialProviderId }[];
  readonly emailLink: boolean;
  readonly passkey: boolean;
}

export interface ResolvedCommunityAuthConfig {
  readonly siteUrl: string;
  readonly siteUrlConfigured: boolean;
  readonly convexSiteUrl: string;
  readonly convexSiteUrlConfigured: boolean;
  readonly trustedOrigins: readonly string[];
  readonly secret: string;
  readonly secretConfigured: boolean;
  readonly github: { readonly clientId: string; readonly clientSecret: string } | null;
  readonly google: { readonly clientId: string; readonly clientSecret: string } | null;
  readonly mailAdapter: CommunityMailAdapter | null;
  readonly resendApiKey: string | null;
  readonly emailFrom: string | null;
  readonly bootstrapToken: string | null;
  readonly methods: CommunityAuthMethods;
  readonly callbacks: {
    readonly github: string | null;
    readonly google: string | null;
  };
  readonly issues: readonly string[];
}

export function parseExactHttpOrigin(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("*") || trimmed.includes("?")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.origin === "null") return null;
  return parsed.origin;
}

function hasUnsafeUrlChars(value: string, disallowBackslash: boolean): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (disallowBackslash && code === 0x5c)) {
      return true;
    }
  }
  return false;
}

export function parseSafeLocalReturnPath(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return null;
  }
  if (hasUnsafeUrlChars(trimmed, true)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://community.invalid");
  } catch {
    return null;
  }
  if (parsed.origin !== "https://community.invalid") return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function validateCommunityRedirectUrl(
  raw: string,
  siteUrl: string,
  trustedOrigins: readonly string[],
): string | null {
  const local = parseSafeLocalReturnPath(raw);
  if (local) {
    return new URL(local, siteUrl).toString();
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || hasUnsafeUrlChars(trimmed, false)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!trustedOrigins.includes(parsed.origin)) return null;
  return parsed.toString();
}

function nonEmpty(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readRuntimeEnv(): CommunityAuthEnvInput {
  const proc: unknown = Reflect.get(globalThis, "process");
  if (typeof proc !== "object" || proc === null) return {};
  const env: unknown = Reflect.get(proc, "env");
  if (typeof env !== "object" || env === null) return {};
  const read = (key: string): string | undefined => {
    const value: unknown = Reflect.get(env, key);
    return typeof value === "string" ? value : undefined;
  };
  return {
    COMMUNITY_SITE_URL: read("COMMUNITY_SITE_URL"),
    COMMUNITY_TRUSTED_ORIGINS: read("COMMUNITY_TRUSTED_ORIGINS"),
    COMMUNITY_AUTH_SECRET: read("COMMUNITY_AUTH_SECRET"),
    CONVEX_SITE_URL: read("CONVEX_SITE_URL"),
    COMMUNITY_GITHUB_CLIENT_ID: read("COMMUNITY_GITHUB_CLIENT_ID"),
    COMMUNITY_GITHUB_CLIENT_SECRET: read("COMMUNITY_GITHUB_CLIENT_SECRET"),
    COMMUNITY_GOOGLE_CLIENT_ID: read("COMMUNITY_GOOGLE_CLIENT_ID"),
    COMMUNITY_GOOGLE_CLIENT_SECRET: read("COMMUNITY_GOOGLE_CLIENT_SECRET"),
    COMMUNITY_RESEND_API_KEY: read("COMMUNITY_RESEND_API_KEY"),
    COMMUNITY_EMAIL_FROM: read("COMMUNITY_EMAIL_FROM"),
    COMMUNITY_RESEND_API_URL: read("COMMUNITY_RESEND_API_URL"),
    COMMUNITY_BOOTSTRAP_TOKEN: read("COMMUNITY_BOOTSTRAP_TOKEN"),
  };
}

export function readCommunityAuthConfig(
  env: CommunityAuthEnvInput = readRuntimeEnv(),
  overrides: { mailAdapter?: CommunityMailAdapter | null } = {},
): ResolvedCommunityAuthConfig {
  const issues: string[] = [];
  const parsedSiteUrl = parseExactHttpOrigin(env.COMMUNITY_SITE_URL);
  const siteUrlConfigured = parsedSiteUrl !== null;
  if (!siteUrlConfigured) {
    issues.push("COMMUNITY_SITE_URL must be configured as an exact http or https origin.");
  }
  const siteUrl = parsedSiteUrl ?? "http://localhost:5174";

  const parsedConvexSiteUrl = parseExactHttpOrigin(env.CONVEX_SITE_URL);
  const convexSiteUrlConfigured = parsedConvexSiteUrl !== null;
  if (!convexSiteUrlConfigured) {
    issues.push("CONVEX_SITE_URL must be configured as an exact http or https origin.");
  }
  const convexSiteUrl = parsedConvexSiteUrl ?? siteUrl;

  const origins = new Set<string>(siteUrlConfigured ? [siteUrl] : []);
  for (const rawEntry of (env.COMMUNITY_TRUSTED_ORIGINS ?? "").split(",")) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const parsed = parseExactHttpOrigin(trimmed);
    if (parsed) origins.add(parsed);
    else {
      issues.push("COMMUNITY_TRUSTED_ORIGINS contains an invalid or wildcard origin entry.");
    }
  }

  const secret = nonEmpty(env.COMMUNITY_AUTH_SECRET) ?? "";
  const secretConfigured = secret.length >= 32;
  if (!secretConfigured) {
    issues.push("COMMUNITY_AUTH_SECRET must be set to at least 32 characters.");
  }

  const githubClientId = nonEmpty(env.COMMUNITY_GITHUB_CLIENT_ID);
  const githubClientSecret = nonEmpty(env.COMMUNITY_GITHUB_CLIENT_SECRET);
  if ((githubClientId !== null) !== (githubClientSecret !== null)) {
    issues.push(
      "COMMUNITY_GITHUB_CLIENT_ID and COMMUNITY_GITHUB_CLIENT_SECRET must be set together.",
    );
  }
  const github =
    githubClientId && githubClientSecret
      ? { clientId: githubClientId, clientSecret: githubClientSecret }
      : null;

  const googleClientId = nonEmpty(env.COMMUNITY_GOOGLE_CLIENT_ID);
  const googleClientSecret = nonEmpty(env.COMMUNITY_GOOGLE_CLIENT_SECRET);
  if ((googleClientId !== null) !== (googleClientSecret !== null)) {
    issues.push(
      "COMMUNITY_GOOGLE_CLIENT_ID and COMMUNITY_GOOGLE_CLIENT_SECRET must be set together.",
    );
  }
  const google =
    googleClientId && googleClientSecret
      ? { clientId: googleClientId, clientSecret: googleClientSecret }
      : null;

  const resendApiKey = nonEmpty(env.COMMUNITY_RESEND_API_KEY);
  const emailFrom = nonEmpty(env.COMMUNITY_EMAIL_FROM);
  const resendApiUrl = nonEmpty(env.COMMUNITY_RESEND_API_URL);

  let mailAdapter: CommunityMailAdapter | null;
  if (overrides.mailAdapter !== undefined) {
    mailAdapter = overrides.mailAdapter;
  } else {
    if ((resendApiKey !== null) !== (emailFrom !== null)) {
      issues.push("COMMUNITY_RESEND_API_KEY and COMMUNITY_EMAIL_FROM must be set together.");
    }
    mailAdapter =
      resendApiKey && emailFrom
        ? createResendMailAdapter({
            apiKey: resendApiKey,
            from: emailFrom,
            ...(resendApiUrl ? { apiUrl: resendApiUrl } : {}),
          })
        : null;
  }

  const providers: { id: CommunitySocialProviderId }[] = [];
  if (github) providers.push({ id: "github" });
  if (google) providers.push({ id: "google" });

  const rawBootstrapToken = nonEmpty(env.COMMUNITY_BOOTSTRAP_TOKEN);
  if (rawBootstrapToken && rawBootstrapToken.length < 32) {
    issues.push("COMMUNITY_BOOTSTRAP_TOKEN must be at least 32 characters when set.");
  }
  const bootstrapToken =
    rawBootstrapToken && rawBootstrapToken.length >= 32 ? rawBootstrapToken : null;

  return {
    siteUrl,
    siteUrlConfigured,
    convexSiteUrl,
    convexSiteUrlConfigured,
    trustedOrigins: [...origins],
    secret,
    secretConfigured,
    github,
    google,
    mailAdapter,
    resendApiKey,
    emailFrom,
    bootstrapToken,
    methods: {
      providers,
      emailLink: mailAdapter !== null,
      passkey:
        siteUrlConfigured && secretConfigured && (providers.length > 0 || mailAdapter !== null),
    },
    callbacks: {
      github: convexSiteUrlConfigured ? `${convexSiteUrl}/oauth/github/callback` : null,
      google: convexSiteUrlConfigured ? `${convexSiteUrl}/oauth/google/callback` : null,
    },
    issues,
  };
}
