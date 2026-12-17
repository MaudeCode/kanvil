import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { exampleBoards, exampleFeedbackItems } from "../apps/community/convex/exampleContent.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const wsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

function u64Base64(value: number): string {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer.toString("base64");
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  if (length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, length]), payload]);
  }
  if (length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([header, payload]);
}

function sendWsText(socket: Duplex, message: unknown) {
  if (socket.destroyed) return;
  socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(message), "utf8")));
}

function closeWs(socket: Duplex, code = 1011, reason = "InternalServerError: Controlled outage") {
  if (socket.destroyed) return;
  const reasonBytes = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  socket.write(encodeWsFrame(0x8, payload));
  socket.end();
}

function attachWsDecoder(socket: Duplex, onMessage: (text: string) => void, onClose: () => void) {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const first = buffer[0] ?? 0;
      const second = buffer[1] ?? 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const frameLength = offset + (masked ? 4 : 0) + length;
      if (buffer.length < frameLength) return;
      const payload = Buffer.alloc(length);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const data = buffer.subarray(offset + 4, frameLength);
        for (let i = 0; i < length; i++) {
          payload[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0);
        }
      } else {
        buffer.copy(payload, 0, offset, frameLength);
      }
      buffer = buffer.subarray(frameLength);
      if (opcode === 0x8) {
        socket.end();
        onClose();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0x1) {
        onMessage(payload.toString("utf8"));
      }
    }
  });
  socket.on("close", onClose);
  socket.on("error", onClose);
}

const queryModificationSchema = z.object({
  type: z.enum(["Add", "Remove"]),
  queryId: z.number(),
  udfPath: z.string().optional(),
  args: z.array(z.unknown()).optional(),
});

const clientMessageSchema = z.object({
  type: z.string(),
  baseVersion: z.number().optional(),
  newVersion: z.number().optional(),
  modifications: z.array(queryModificationSchema).optional(),
  tokenType: z.string().optional(),
  value: z.string().optional(),
  requestId: z.number().optional(),
  udfPath: z.string().optional(),
  args: z.array(z.unknown()).optional(),
});

interface SessionState {
  socket: Duplex;
  querySetVersion: number;
  ts: number;
  identity: number;
  sessionToken: string | null;
  queries: Map<number, { udfPath: string; args: unknown[] }>;
  pendingResponses: (() => void)[];
}

interface FixtureUser {
  id: string;
  handle: string;
  email: string;
  displayName: string;
  emailCodeEnabled: boolean;
  linkedProviders: { providerId: "github" | "google"; accountId: string; linkedAt: number }[];
}

interface FixtureSession {
  id: string;
  token: string;
  userId: string;
  expiresAt: string;
}

interface PendingOAuthFlow {
  provider: "github" | "google";
  linkUserId: string | null;
  callbackURL: string;
  errorCallbackURL: string;
}

export interface ScriptedOAuthOutcome {
  error?: string;
  accountId?: string;
  email?: string;
  name?: string;
}

export interface CommunityBuildArtifact {
  distDir: string;
  cleanup: () => void;
}

// Builds the standalone static Community artifact with all private Kanvil, database, Vercel,
// and Convex credentials stripped from the environment.
export function buildCommunityStatic(): CommunityBuildArtifact {
  const distDir = mkdtempSync(join(tmpdir(), "kanvil-community-dist-"));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "DATABASE_URL",
    "TEST_DATABASE_URL",
    "KANVIL_URL",
    "KANVIL_API_URL",
    "BETTER_AUTH_SECRET",
    "CONVEX_DEPLOYMENT",
    "CONVEX_DEPLOY_KEY",
    "VITE_CONVEX_URL",
    "VITE_CONVEX_SITE_URL",
    "VERCEL",
    "VERCEL_URL",
  ]) {
    delete env[key];
  }
  execFileSync(
    "pnpm",
    ["--filter", "@kanvil/community", "exec", "vp", "build", "--outDir", distDir],
    { cwd: repoRoot, env, stdio: "pipe" },
  );
  return {
    distDir,
    cleanup: () => rmSync(distDir, { recursive: true, force: true }),
  };
}

export interface CommunityFixture {
  url: string;
  unconfiguredUrl: string;
  convexUrl: string;
  hold: () => void;
  release: () => void;
  setOutage: (down: boolean) => void;
  setBoardName: (slug: string, name: string) => void;
  setNextOAuthOutcome: (outcome: ScriptedOAuthOutcome) => void;
  getEmailCodes: () => readonly { email: string; purpose: string; code: string }[];
  close: () => Promise<void>;
}

function listenLoopback(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected an ephemeral TCP port"));
        return;
      }
      resolvePort(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.closeAllConnections();
    server.close(() => resolveClose());
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

function makeFakeJwt(userId: string, sessionId: string, sessionToken: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: userId, sessionId, sessionToken })).toString(
    "base64url",
  );
  return `${header}.${payload}.fixture-sig`;
}

function parseFakeJwtSessionToken(token: string | undefined): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const parsed = z
      .object({ sessionToken: z.string() })
      .safeParse(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
    return parsed.success ? parsed.data.sessionToken : null;
  } catch {
    return null;
  }
}

function extractSessionTokenFromHeaders(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice("Bearer ".length).trim();
  }
  const cookieHeader =
    (typeof req.headers["better-auth-cookie"] === "string"
      ? req.headers["better-auth-cookie"]
      : undefined) ??
    (typeof req.headers.cookie === "string" ? req.headers.cookie : undefined) ??
    "";
  for (const part of cookieHeader.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key?.includes("session_token")) {
      const val = rest.join("=").trim();
      return val || null;
    }
  }
  return null;
}

export async function startCommunityFixture(
  distDir: string,
  options: {
    holdInitialQuery?: boolean;
    authMethods?: { providers: readonly ("github" | "google")[]; emailCode: boolean };
  } = {},
): Promise<CommunityFixture> {
  let held = options.holdInitialQuery ?? false;
  let outage = false;
  let boards = exampleBoards.map((board) => ({ ...board }));
  const authMethods = options.authMethods ?? {
    providers: ["github", "google"] as const,
    emailCode: true,
  };
  const sessions = new Set<SessionState>();
  const usersById = new Map<string, FixtureUser>();
  const authSessionsByToken = new Map<string, FixtureSession>();
  const pendingOAuth = new Map<string, PendingOAuthFlow>();
  const ottMap = new Map<string, string>();
  const otpStore = new Map<string, { code: string; email: string; purpose: string }>();
  const emailCodes: { email: string; purpose: string; code: string }[] = [];
  let nextOAuthOutcome: ScriptedOAuthOutcome = {
    accountId: "gh-default-1",
    email: "member@example.test",
    name: "Synthetic Member",
  };
  let userSeq = 0;

  function findUserByEmail(email: string): FixtureUser | undefined {
    const normalized = email.trim().toLowerCase();
    for (const user of usersById.values()) {
      if (user.email === normalized) return user;
    }
    return undefined;
  }

  function findUserByProvider(
    providerId: "github" | "google",
    accountId: string,
  ): FixtureUser | undefined {
    for (const user of usersById.values()) {
      if (
        user.linkedProviders.some(
          (entry) => entry.providerId === providerId && entry.accountId === accountId,
        )
      ) {
        return user;
      }
    }
    return undefined;
  }

  function createSessionFor(user: FixtureUser): FixtureSession {
    const token = `tok_${randomBytes(12).toString("hex")}`;
    const session: FixtureSession = {
      id: `sess_${randomBytes(6).toString("hex")}`,
      token,
      userId: user.id,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    authSessionsByToken.set(token, session);
    return session;
  }

  function resolveSessionByToken(token: string | null): {
    session: FixtureSession;
    user: FixtureUser;
  } | null {
    if (!token) return null;
    const session = authSessionsByToken.get(token);
    if (!session) return null;
    const user = usersById.get(session.userId);
    if (!user) return null;
    return { session, user };
  }

  function evaluateQuery(udfPath: string, args: unknown[], wsSession: SessionState) {
    if (udfPath === "portal:status") {
      const first = args[0];
      if (
        args.length !== 1 ||
        typeof first !== "object" ||
        first === null ||
        Array.isArray(first) ||
        Object.keys(first).length > 0
      ) {
        return {
          ok: false as const,
          errorMessage: "Arguments failed validation for portal:status",
        };
      }
      return {
        ok: true as const,
        value: {
          state: "ready",
          configured: true,
          boards,
          items: [...exampleFeedbackItems],
        },
      };
    }

    if (udfPath === "auth:methods") {
      return {
        ok: true as const,
        value: {
          providers: authMethods.providers.map((id) => ({ id })),
          emailCode: authMethods.emailCode,
        },
      };
    }

    if (udfPath === "auth:viewer") {
      const resolved = resolveSessionByToken(wsSession.sessionToken);
      if (!resolved) {
        return {
          ok: true as const,
          value: { authenticated: false, participant: null },
        };
      }
      return {
        ok: true as const,
        value: {
          authenticated: true,
          participant: {
            handle: resolved.user.handle,
            displayName: resolved.user.displayName,
          },
          email: resolved.user.email,
          emailCodeEnabled: resolved.user.emailCodeEnabled,
          linkedProviders: resolved.user.linkedProviders.map(({ providerId, linkedAt }) => ({
            providerId,
            linkedAt,
          })),
        },
      };
    }

    return { ok: false as const, errorMessage: `Unknown query ${udfPath}` };
  }

  function pushSession(session: SessionState, startIdentity = session.identity) {
    if (session.queries.size === 0 && startIdentity === session.identity) return;
    const startTs = session.ts;
    session.ts += 1;
    const modifications = [...session.queries.entries()].map(([queryId, query]) => {
      const result = evaluateQuery(query.udfPath, query.args, session);
      return result.ok
        ? { type: "QueryUpdated", queryId, value: result.value, logLines: [] }
        : { type: "QueryFailed", queryId, errorMessage: result.errorMessage, logLines: [] };
    });
    sendWsText(session.socket, {
      type: "Transition",
      startVersion: {
        querySet: session.querySetVersion,
        ts: u64Base64(startTs),
        identity: startIdentity,
      },
      endVersion: {
        querySet: session.querySetVersion,
        ts: u64Base64(session.ts),
        identity: session.identity,
      },
      modifications,
    });
  }

  function pushAllSessions() {
    for (const session of sessions) {
      pushSession(session);
    }
  }

  let staticOrigin = "";

  function sendJson(
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ) {
    const reqOrigin = req.headers.origin ?? staticOrigin;
    res.writeHead(status, {
      "Content-Type": "application/json",
      ...(reqOrigin
        ? {
            "Access-Control-Allow-Origin": reqOrigin,
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Headers": "Content-Type, Better-Auth-Cookie, Authorization",
            "Access-Control-Expose-Headers": "Set-Better-Auth-Cookie",
          }
        : {}),
      ...extraHeaders,
    });
    res.end(JSON.stringify(body));
  }

  const convexServer = createServer(async (req, res) => {
    const reqOrigin = req.headers.origin ?? staticOrigin;
    if (req.method === "OPTIONS") {
      res.writeHead(
        204,
        reqOrigin
          ? {
              "Access-Control-Allow-Origin": reqOrigin,
              "Access-Control-Allow-Credentials": "true",
              "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
              "Access-Control-Allow-Headers": "Content-Type, Better-Auth-Cookie, Authorization",
              "Access-Control-Expose-Headers": "Set-Better-Auth-Cookie",
            }
          : {},
      );
      res.end();
      return;
    }

    if (outage) {
      sendJson(req, res, 503, { status: "unavailable" });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/api/community-auth/get-session") {
      const resolved = resolveSessionByToken(extractSessionTokenFromHeaders(req));
      if (!resolved) {
        sendJson(req, res, 200, null);
        return;
      }
      sendJson(req, res, 200, {
        session: resolved.session,
        user: {
          id: resolved.user.id,
          email: resolved.user.email,
          name: resolved.user.displayName,
          emailVerified: true,
        },
      });
      return;
    }

    if (pathname === "/api/community-auth/convex/token") {
      const resolved = resolveSessionByToken(extractSessionTokenFromHeaders(req));
      if (!resolved) {
        sendJson(req, res, 401, { code: "UNAUTHORIZED" });
        return;
      }
      sendJson(req, res, 200, {
        token: makeFakeJwt(resolved.user.id, resolved.session.id, resolved.session.token),
      });
      return;
    }

    if (pathname === "/api/community-auth/sign-out" && req.method === "POST") {
      const token = extractSessionTokenFromHeaders(req);
      if (token) {
        authSessionsByToken.delete(token);
      }
      for (const ws of sessions) {
        if (ws.sessionToken === token) ws.sessionToken = null;
      }
      pushAllSessions();
      sendJson(
        req,
        res,
        200,
        { success: true },
        { "Set-Better-Auth-Cookie": "kanvil-community.session_token=; Max-Age=0; Path=/" },
      );
      return;
    }

    if (
      (pathname === "/api/community-auth/sign-in/social" ||
        pathname === "/api/community-auth/link-social") &&
      req.method === "POST"
    ) {
      const body = z
        .object({
          provider: z.enum(["github", "google"]),
          callbackURL: z.string().optional(),
          errorCallbackURL: z.string().optional(),
          disableRedirect: z.boolean().optional(),
        })
        .safeParse(await readJsonBody(req));
      if (!body.success || !authMethods.providers.includes(body.data.provider)) {
        sendJson(req, res, 403, { code: "PROVIDER_NOT_CONFIGURED" });
        return;
      }
      let linkUserId: string | null = null;
      if (pathname.endsWith("/link-social")) {
        const resolved = resolveSessionByToken(extractSessionTokenFromHeaders(req));
        if (!resolved) {
          sendJson(req, res, 401, { code: "UNAUTHORIZED" });
          return;
        }
        linkUserId = resolved.user.id;
      }
      const state = randomBytes(8).toString("hex");
      pendingOAuth.set(state, {
        provider: body.data.provider,
        linkUserId,
        callbackURL: new URL(body.data.callbackURL ?? "/", staticOrigin).toString(),
        errorCallbackURL: new URL(body.data.errorCallbackURL ?? "/", staticOrigin).toString(),
      });
      sendJson(req, res, 200, {
        url: `${convexUrl}/fake-oauth/${body.data.provider}?state=${state}`,
        redirect: !body.data.disableRedirect,
      });
      return;
    }

    if (pathname.startsWith("/fake-oauth/")) {
      const state = url.searchParams.get("state") ?? "";
      const flow = pendingOAuth.get(state);
      pendingOAuth.delete(state);
      if (!flow) {
        res.writeHead(302, { Location: `${staticOrigin}/?error=state_mismatch` });
        res.end();
        return;
      }
      const outcome = nextOAuthOutcome;
      if (outcome.error) {
        const errUrl = new URL(flow.errorCallbackURL);
        errUrl.searchParams.set("error", outcome.error);
        res.writeHead(302, { Location: errUrl.toString() });
        res.end();
        return;
      }
      const accountId = outcome.accountId ?? `${flow.provider}-1`;
      const email = (outcome.email ?? "member@example.test").trim().toLowerCase();
      const displayName = outcome.name ?? "Synthetic Member";

      if (flow.linkUserId) {
        const target = usersById.get(flow.linkUserId);
        const existingOwner = findUserByProvider(flow.provider, accountId);
        if (!target || (existingOwner && existingOwner.id !== target.id)) {
          const errUrl = new URL(flow.errorCallbackURL);
          errUrl.searchParams.set("error", "account_already_linked_to_different_user");
          res.writeHead(302, { Location: errUrl.toString() });
          res.end();
          return;
        }
        if (!target.linkedProviders.some((entry) => entry.providerId === flow.provider)) {
          target.linkedProviders.push({
            providerId: flow.provider,
            accountId,
            linkedAt: Date.now(),
          });
        }
        pushAllSessions();
        const redirectUrl = new URL(flow.callbackURL);
        res.writeHead(302, { Location: redirectUrl.toString() });
        res.end();
        return;
      }

      let user = findUserByProvider(flow.provider, accountId);
      if (!user) {
        const emailOwner = findUserByEmail(email);
        if (emailOwner) {
          const errUrl = new URL(flow.errorCallbackURL);
          errUrl.searchParams.set("error", "account_not_linked");
          res.writeHead(302, { Location: errUrl.toString() });
          res.end();
          return;
        }
        userSeq += 1;
        user = {
          id: `user_${userSeq}`,
          handle: `p_${userSeq.toString(16).padStart(8, "0")}`,
          email,
          displayName,
          emailCodeEnabled: false,
          linkedProviders: [{ providerId: flow.provider, accountId, linkedAt: Date.now() }],
        };
        usersById.set(user.id, user);
      }
      const session = createSessionFor(user);
      const ott = `ott_${randomBytes(12).toString("hex")}`;
      ottMap.set(ott, session.token);
      const redirectUrl = new URL(flow.callbackURL);
      redirectUrl.searchParams.set("ott", ott);
      res.writeHead(302, { Location: redirectUrl.toString() });
      res.end();
      return;
    }

    if (
      pathname === "/api/community-auth/cross-domain/one-time-token/verify" &&
      req.method === "POST"
    ) {
      const body = z.object({ token: z.string() }).safeParse(await readJsonBody(req));
      const sessionToken = body.success ? ottMap.get(body.data.token) : undefined;
      if (!body.success || !sessionToken) {
        sendJson(req, res, 400, { code: "INVALID_TOKEN" });
        return;
      }
      ottMap.delete(body.data.token);
      const resolved = resolveSessionByToken(sessionToken);
      if (!resolved) {
        sendJson(req, res, 400, { code: "INVALID_TOKEN" });
        return;
      }
      sendJson(
        req,
        res,
        200,
        {
          session: resolved.session,
          user: {
            id: resolved.user.id,
            email: resolved.user.email,
            name: resolved.user.displayName,
            emailVerified: true,
          },
        },
        {
          "Set-Better-Auth-Cookie": `kanvil-community.session_token=${resolved.session.token}; Path=/; HttpOnly`,
        },
      );
      return;
    }

    if (
      pathname === "/api/community-auth/email-otp/send-verification-otp" &&
      req.method === "POST"
    ) {
      if (!authMethods.emailCode) {
        sendJson(req, res, 403, { code: "EMAIL_CODES_UNAVAILABLE" });
        return;
      }
      const body = z
        .object({ email: z.email(), type: z.enum(["sign-in", "email-verification"]) })
        .safeParse(await readJsonBody(req));
      if (!body.success) {
        sendJson(req, res, 400, { code: "INVALID_REQUEST" });
        return;
      }
      const normalized = body.data.email.trim().toLowerCase();
      if (body.data.type === "sign-in") {
        const existing = findUserByEmail(normalized);
        if (existing && !existing.emailCodeEnabled) {
          sendJson(req, res, 200, { success: true });
          return;
        }
      } else {
        const resolved = resolveSessionByToken(extractSessionTokenFromHeaders(req));
        if (!resolved || resolved.user.email !== normalized) {
          sendJson(req, res, 403, { code: "FORBIDDEN" });
          return;
        }
      }
      const code = String(100000 + (((emailCodes.length + 1) * 13579) % 899999));
      otpStore.set(`${body.data.type}:${normalized}`, {
        code,
        email: normalized,
        purpose: body.data.type,
      });
      emailCodes.push({ email: normalized, purpose: body.data.type, code });
      sendJson(req, res, 200, { success: true });
      return;
    }

    if (pathname === "/api/community-auth/sign-in/email-otp" && req.method === "POST") {
      const body = z
        .object({ email: z.email(), otp: z.string() })
        .safeParse(await readJsonBody(req));
      if (!body.success) {
        sendJson(req, res, 400, { code: "INVALID_OTP" });
        return;
      }
      const normalized = body.data.email.trim().toLowerCase();
      const key = `sign-in:${normalized}`;
      const record = otpStore.get(key);
      if (!record || record.code !== body.data.otp.trim()) {
        sendJson(req, res, 400, { code: "INVALID_OTP" });
        return;
      }
      otpStore.delete(key);
      let user = findUserByEmail(normalized);
      if (!user) {
        userSeq += 1;
        user = {
          id: `user_${userSeq}`,
          handle: `p_${userSeq.toString(16).padStart(8, "0")}`,
          email: normalized,
          displayName: "Community member",
          emailCodeEnabled: true,
          linkedProviders: [],
        };
        usersById.set(user.id, user);
      } else if (!user.emailCodeEnabled) {
        sendJson(req, res, 400, { code: "INVALID_OTP" });
        return;
      }
      const session = createSessionFor(user);
      sendJson(
        req,
        res,
        200,
        {
          token: session.token,
          user: {
            id: user.id,
            email: user.email,
            name: user.displayName,
            emailVerified: true,
          },
        },
        {
          "Set-Better-Auth-Cookie": `kanvil-community.session_token=${session.token}; Path=/; HttpOnly`,
        },
      );
      return;
    }

    if (pathname === "/api/community-auth/email-otp/verify-email" && req.method === "POST") {
      const resolved = resolveSessionByToken(extractSessionTokenFromHeaders(req));
      const body = z
        .object({ email: z.email(), otp: z.string() })
        .safeParse(await readJsonBody(req));
      if (!resolved || !body.success) {
        sendJson(req, res, 400, { code: "INVALID_OTP" });
        return;
      }
      const normalized = body.data.email.trim().toLowerCase();
      if (resolved.user.email !== normalized) {
        sendJson(req, res, 403, { code: "FORBIDDEN" });
        return;
      }
      const key = `email-verification:${normalized}`;
      const record = otpStore.get(key);
      if (!record || record.code !== body.data.otp.trim()) {
        sendJson(req, res, 400, { code: "INVALID_OTP" });
        return;
      }
      otpStore.delete(key);
      resolved.user.emailCodeEnabled = true;
      pushAllSessions();
      sendJson(req, res, 200, { status: true });
      return;
    }

    sendJson(req, res, 200, { status: "ok" });
  });

  convexServer.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    if (outage || !req.url?.includes("/sync")) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(key + wsGuid)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    const session: SessionState = {
      socket,
      querySetVersion: 0,
      ts: 0,
      identity: 0,
      sessionToken: null,
      queries: new Map(),
      pendingResponses: [],
    };
    sessions.add(session);

    attachWsDecoder(
      socket,
      (raw) => {
        if (outage) return;
        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          return;
        }
        const parsed = clientMessageSchema.safeParse(json);
        if (!parsed.success) return;
        const message = parsed.data;

        if (message.type === "Authenticate") {
          const startIdentity = session.identity;
          session.identity = (message.baseVersion ?? session.identity) + 1;
          session.sessionToken =
            message.tokenType === "User" ? parseFakeJwtSessionToken(message.value) : null;
          pushSession(session, startIdentity);
          return;
        }

        if (message.type === "Mutation" && message.requestId !== undefined) {
          if (message.udfPath === "participants:updateDisplayName") {
            const resolved = resolveSessionByToken(session.sessionToken);
            const arg = z.object({ displayName: z.string() }).safeParse(message.args?.[0]);
            const trimmed = arg.success ? arg.data.displayName.trim().replace(/\s+/g, " ") : "";
            if (!resolved) {
              sendWsText(socket, {
                type: "MutationResponse",
                requestId: message.requestId,
                success: false,
                result: "unauthenticated",
                errorData: "unauthenticated",
                ts: null,
                logLines: [],
              });
              return;
            }
            if (!trimmed || trimmed.length > 60 || /\S+@\S+\.\S+/.test(trimmed)) {
              sendWsText(socket, {
                type: "MutationResponse",
                requestId: message.requestId,
                success: false,
                result: "invalid_display_name",
                errorData: "invalid_display_name",
                ts: null,
                logLines: [],
              });
              return;
            }
            resolved.user.displayName = trimmed;
            const mutationTs = session.ts + 1;
            sendWsText(socket, {
              type: "MutationResponse",
              requestId: message.requestId,
              success: true,
              result: { handle: resolved.user.handle, displayName: resolved.user.displayName },
              ts: u64Base64(mutationTs),
              logLines: [],
            });
            pushAllSessions();
            return;
          }
          sendWsText(socket, {
            type: "MutationResponse",
            requestId: message.requestId,
            success: false,
            result: `Unknown mutation ${message.udfPath ?? ""}`,
            ts: null,
            logLines: [],
          });
          return;
        }

        if (message.type === "ModifyQuerySet") {
          const baseVersion = message.baseVersion ?? session.querySetVersion;
          const newVersion = message.newVersion ?? baseVersion + 1;
          const apply = () => {
            if (outage || socket.destroyed) return;
            const startVersion = {
              querySet: session.querySetVersion,
              ts: u64Base64(session.ts),
              identity: session.identity,
            };
            session.querySetVersion = newVersion;
            session.ts += 1;
            const modifications: unknown[] = [];
            for (const mod of message.modifications ?? []) {
              if (mod.type === "Remove") {
                session.queries.delete(mod.queryId);
                modifications.push({ type: "QueryRemoved", queryId: mod.queryId });
              } else if (mod.type === "Add" && mod.udfPath) {
                const args = mod.args ?? [{}];
                session.queries.set(mod.queryId, { udfPath: mod.udfPath, args });
                const result = evaluateQuery(mod.udfPath, args, session);
                modifications.push(
                  result.ok
                    ? {
                        type: "QueryUpdated",
                        queryId: mod.queryId,
                        value: result.value,
                        logLines: [],
                      }
                    : {
                        type: "QueryFailed",
                        queryId: mod.queryId,
                        errorMessage: result.errorMessage,
                        logLines: [],
                      },
                );
              }
            }
            sendWsText(socket, {
              type: "Transition",
              startVersion,
              endVersion: {
                querySet: session.querySetVersion,
                ts: u64Base64(session.ts),
                identity: session.identity,
              },
              modifications,
            });
          };
          if (held) session.pendingResponses.push(apply);
          else apply();
        }
      },
      () => {
        sessions.delete(session);
      },
    );
  });

  const convexPort = await listenLoopback(convexServer);
  const convexUrl = `http://127.0.0.1:${convexPort}`;

  const rawIndexHtml = readFileSync(join(distDir, "index.html"), "utf8");
  const configuredIndexHtml = rawIndexHtml.replace(
    "</head>",
    `  <meta name="kanvil-community-convex-url" content="${convexUrl}" />\n  </head>`,
  );

  const staticServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/unconfigured" || pathname === "/unconfigured/") {
      res.writeHead(200, { "Content-Type": mimeTypes[".html"] });
      res.end(rawIndexHtml);
      return;
    }
    const candidate = resolve(distDir, pathname.replace(/^\/+/, ""));
    if (candidate.startsWith(`${distDir}${sep}`) && pathname !== "/") {
      try {
        if (statSync(candidate).isFile()) {
          res.writeHead(200, {
            "Content-Type": mimeTypes[extname(candidate)] ?? "application/octet-stream",
          });
          res.end(readFileSync(candidate));
          return;
        }
      } catch {
        /* Fall back to SPA index.html. */
      }
    }
    res.writeHead(200, { "Content-Type": mimeTypes[".html"] });
    res.end(configuredIndexHtml);
  });

  const staticPort = await listenLoopback(staticServer);
  staticOrigin = `http://127.0.0.1:${staticPort}`;

  return {
    url: `${staticOrigin}/`,
    unconfiguredUrl: `${staticOrigin}/unconfigured`,
    convexUrl,
    hold() {
      held = true;
    },
    release() {
      held = false;
      for (const session of sessions) {
        const queued = session.pendingResponses.splice(0);
        for (const run of queued) run();
      }
    },
    setOutage(down: boolean) {
      outage = down;
      if (down) {
        for (const session of sessions) {
          closeWs(session.socket);
        }
        sessions.clear();
      }
    },
    setBoardName(slug: string, name: string) {
      boards = boards.map((board) => (board.slug === slug ? { ...board, name } : board));
      if (!outage && !held) pushAllSessions();
    },
    setNextOAuthOutcome(outcome: ScriptedOAuthOutcome) {
      nextOAuthOutcome = outcome;
    },
    getEmailCodes() {
      return emailCodes;
    },
    async close() {
      for (const session of sessions) {
        session.socket.destroy();
      }
      sessions.clear();
      await Promise.all([closeServer(staticServer), closeServer(convexServer)]);
    },
  };
}
