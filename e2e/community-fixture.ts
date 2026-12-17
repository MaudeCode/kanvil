import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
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
});

interface SessionState {
  socket: Duplex;
  querySetVersion: number;
  ts: number;
  identity: number;
  queries: Map<number, { udfPath: string; args: unknown[] }>;
  pendingResponses: (() => void)[];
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

export async function startCommunityFixture(
  distDir: string,
  options: { holdInitialQuery?: boolean } = {},
): Promise<CommunityFixture> {
  let held = options.holdInitialQuery ?? false;
  let outage = false;
  let boards = exampleBoards.map((board) => ({ ...board }));
  const sessions = new Set<SessionState>();

  function evaluatePortalQuery(udfPath: string, args: unknown[]) {
    if (udfPath !== "portal:status") {
      return {
        ok: false as const,
        errorMessage: `Unknown query ${udfPath}`,
      };
    }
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

  function pushAllSessions() {
    for (const session of sessions) {
      if (session.queries.size === 0) continue;
      const startTs = session.ts;
      session.ts += 1;
      const modifications = [...session.queries.entries()].map(([queryId, query]) => {
        const result = evaluatePortalQuery(query.udfPath, query.args);
        return result.ok
          ? { type: "QueryUpdated", queryId, value: result.value, logLines: [] }
          : { type: "QueryFailed", queryId, errorMessage: result.errorMessage, logLines: [] };
      });
      sendWsText(session.socket, {
        type: "Transition",
        startVersion: {
          querySet: session.querySetVersion,
          ts: u64Base64(startTs),
          identity: session.identity,
        },
        endVersion: {
          querySet: session.querySetVersion,
          ts: u64Base64(session.ts),
          identity: session.identity,
        },
        modifications,
      });
    }
  }

  const convexServer = createServer((_req, res) => {
    res.writeHead(outage ? 503 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: outage ? "unavailable" : "ok" }));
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
                const result = evaluatePortalQuery(mod.udfPath, args);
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
  const origin = `http://127.0.0.1:${staticPort}`;

  return {
    url: `${origin}/`,
    unconfiguredUrl: `${origin}/unconfigured`,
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
    async close() {
      for (const session of sessions) {
        session.socket.destroy();
      }
      sessions.clear();
      await Promise.all([closeServer(staticServer), closeServer(convexServer)]);
    },
  };
}
