import { z } from "zod";
import { credentialProjectsSchema, hasAdminRole, credentialScopes } from "@kanvil/contracts";
import { requestAgent } from "@kanvil/contracts/agents";
import { fail, type Actor, type Domain } from "./domain.ts";
import type { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Database } from "./database.ts";
import { apikey, user } from "./auth-schema.ts";
import { eq } from "drizzle-orm";

const credentialPermissions = z.object({ kanvil: z.array(z.enum(credentialScopes)) });
// ponytail: per-process sliding window; move to PostgreSQL or the broker if Kanvil runs on several instances.
// Keys stay in the order they were last used, so pruning reads from the front: expired keys go,
// and past `capacity` the least recently used key goes too. Callers may key it by input from the
// public, so neither memory nor the cost of a request grows with how many keys it has seen.
export function createWriteLimiter(max: number, windowMs = 60_000, capacity = 10_000) {
  const recent = new Map<string, number[]>();
  return {
    consume(key: string, now = Date.now()) {
      const hits = (recent.get(key) ?? []).filter((at) => at > now - windowMs);
      recent.delete(key);
      recent.set(key, hits);
      if (hits.length >= max) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil(((hits[0] ?? now) + windowMs - now) / 1000),
        );
        fail(429, "rate_limited", "Too many changes in a short time; wait and retry", {
          retryAfterSeconds,
        });
      }
      hits.push(now);
      for (const [id, stamps] of recent) {
        if (recent.size <= capacity && (stamps.at(-1) ?? 0) > now - windowMs) break;
        recent.delete(id);
      }
    },
    // Returns the latest hit, for work that failed before it counted.
    release(key: string) {
      recent.get(key)?.pop();
    },
  };
}
export function requireSession(actor: Actor) {
  if (actor.machine) fail(403, "session_required", "Use a signed-in account for this action");
  return actor;
}
export function requireInstanceAdmin(actor: Actor) {
  requireSession(actor);
  if (!actor.admin) fail(403, "forbidden", "Instance administrator access is required");
  return actor;
}
function storedJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
function parseCredentialAccess(key: { permissions?: unknown; metadata?: unknown }) {
  const permissions = credentialPermissions.safeParse(storedJson(key.permissions));
  const metadata = credentialProjectsSchema.safeParse(storedJson(key.metadata));
  if (!permissions.success || !metadata.success)
    fail(403, "invalid_credential_scope", "This credential has no valid project permissions");
  return {
    scopes: permissions.data.kanvil,
    ...(metadata.data.projectIds === null ? {} : { projectIds: metadata.data.projectIds }),
  };
}
export function createAccess(auth: Auth, domain: Domain, config: Config, database: Database) {
  async function credentialActor(
    key: {
      id: string;
      referenceId: string;
      permissions?: unknown;
      metadata?: unknown;
    },
    agent: string,
  ) {
    const parsed = parseCredentialAccess(key);
    return domain.actor(key.referenceId, {
      ownerId: key.id,
      apiKey: true,
      agent,
      ...parsed,
    });
  }
  async function authenticate(request: Request): Promise<Actor> {
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (token) {
      if (!token.startsWith("kv_")) fail(401, "unauthorized", "Use a Kanvil API credential");
      const result = await auth.api.verifyApiKey({ body: { key: token } });
      if (!result.valid || !result.key)
        fail(401, "unauthorized", "The API credential is invalid or expired");
      return credentialActor(result.key, requestAgent(request.headers));
    }
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) fail(401, "unauthorized", "Sign in to continue");
    // An impersonated session never counts as the person's own sign-in, so it cannot pass the
    // recent sign-in check that account and workspace deletion require.
    return domain.actor(
      session.user.id,
      undefined,
      session.session.impersonatedBy ? undefined : session.session.createdAt,
    );
  }
  async function revalidate(request: Request, identity: Actor): Promise<Actor> {
    if (!identity.machine) return authenticate(request);
    // A stream frame is not a new API request. Join key and account in one read without consuming rate allowance.
    const row = (
      await database.db
        .select({
          id: apikey.id,
          referenceId: apikey.referenceId,
          enabled: apikey.enabled,
          expiresAt: apikey.expiresAt,
          permissions: apikey.permissions,
          metadata: apikey.metadata,
          userId: user.id,
          userRole: user.role,
          userBanned: user.banned,
        })
        .from(apikey)
        .leftJoin(user, eq(user.id, apikey.referenceId))
        .where(eq(apikey.id, identity.ownerId))
        .limit(1)
    )[0];
    if (
      !row?.enabled ||
      row.referenceId !== identity.id ||
      (row.expiresAt && row.expiresAt <= new Date())
    )
      fail(401, "unauthorized", "The API credential is invalid or expired");
    if (!row.userId) fail(404, "not_found", "The requested record was not found");
    if (row.userBanned) fail(403, "account_disabled", "This account is disabled");
    return {
      id: row.referenceId,
      admin: hasAdminRole(row.userRole),
      machine: true,
      ownerId: row.id,
      apiKey: true,
      ...parseCredentialAccess(row),
    };
  }
  function checkOrigin(request: Request) {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const origin = request.headers.get("origin");
    if (origin && !config.trustedOrigins.includes(origin))
      fail(403, "invalid_origin", "This origin is not allowed");
    if (request.headers.get("sec-fetch-site") === "cross-site" && !origin)
      fail(403, "invalid_origin", "Cross-site writes are not allowed");
  }
  return { authenticate, revalidate, checkOrigin };
}
export type AccessControl = ReturnType<typeof createAccess>;
