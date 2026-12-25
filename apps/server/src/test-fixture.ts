import pg from "pg";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { z } from "zod";
import {
  createServer as createHttpServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { createDatabase, type Database } from "./database.ts";
import { migrateDatabase } from "./migrate.ts";
import { readConfig } from "./config.ts";
import { createAuth } from "./auth.ts";
import { recordBoundary } from "../../../scripts/testing/boundaries.ts";
import { createCleanup } from "./cleanup.ts";

export async function createFixture({
  beforeMigrate,
}: { beforeMigrate?: (database: Database) => Promise<void> } = {}) {
  const server = process.env.TEST_DATABASE_URL ?? "postgres://kanvil:kanvil@127.0.0.1:55462/kanvil";
  const name = `kanvil_test_${crypto.randomUUID().replaceAll("-", "")}`;
  // The maintenance connection lives only for one CREATE or DROP, not the fixture's lifetime.
  const admin = async (statement: string) => {
    const client = new pg.Client({
      connectionString: server,
      application_name: `kanvil-fixture ${name}`,
    });
    await client.connect();
    try {
      await client.query(statement);
    } finally {
      await client.end();
    }
  };
  const cleanup = createCleanup();
  try {
    await admin(`CREATE DATABASE "${name}"`);
    cleanup.add("fixture database", () => admin(`DROP DATABASE "${name}"`));
    recordBoundary("databases");
    const url = new URL(server);
    url.pathname = `/${name}`;
    const config = readConfig({
      NODE_ENV: "test",
      DATABASE_URL: url.toString(),
      // The test budget: with the realtime LISTEN connection, a fixture and one application open at
      // most seven connections, so every Vitest worker fits in a default PostgreSQL server. See
      // CONTRIBUTING.md.
      KANVIL_DATABASE_POOL_MAX: "4",
      KANVIL_INTEGRATION_POOL_MAX: "2",
      KANVIL_DATABASE_ACQUIRE_TIMEOUT_MS: "10000",
      KANVIL_URL: "http://localhost:5180",
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      KANVIL_SETUP_TOKEN: crypto.randomUUID(),
      // Repository connections in tests never reach GitHub; suites that need a host run a fake one.
      KANVIL_GITHUB_API_URL: "https://api.github.kanvil.invalid",
    });
    const database = createDatabase(config);
    cleanup.add("fixture application pool", () => database.pool.end());
    await beforeMigrate?.(database);
    await migrateDatabase(database);
    recordBoundary("migrations");
    const auth = createAuth(database, config);
    return {
      database,
      config,
      auth,
      close: cleanup.close,
    };
  } catch (error) {
    return cleanup.fail(error);
  }
}

// Bring an empty database to the release before `tag`, so a test can seed what an upgrade meets.
export async function migrateBefore(database: Database, tag: string) {
  const source = fileURLToPath(new URL("../drizzle/", import.meta.url)),
    folder = await mkdtemp(join(tmpdir(), "kanvil-upgrade-"));
  try {
    const journal = z
      .looseObject({ entries: z.array(z.looseObject({ tag: z.string() })) })
      .parse(JSON.parse(await readFile(join(source, "meta/_journal.json"), "utf8")));
    const entries = journal.entries.filter((entry) => entry.tag < tag);
    await mkdir(join(folder, "meta"));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const entry of entries)
      await copyFile(join(source, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
    await migrate(drizzle(database.pool), { migrationsFolder: folder });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

// Hold a ticket before publication and expose the actual PostgreSQL wait as a test barrier.
export async function holdTicketRow(pool: pg.Pool, id: string) {
  const connection = await pool.connect();
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    try {
      await connection.query("ROLLBACK");
    } finally {
      connection.release();
    }
  };
  try {
    await connection.query("BEGIN");
    const { rows } = await connection.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid FROM tickets WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!rows[0]) throw new Error("Missing fixture ticket");
    const pid = rows[0].pid;
    return {
      blocked: async () =>
        (
          await connection.query(
            "SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))",
            [pid],
          )
        ).rowCount,
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}

// Discovery probes and senders can disconnect before a fake finishes its reply.
async function listenLoopback(server: Server) {
  server.on("connection", (socket) => socket.on("error", () => socket.destroy()));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  return {
    port: address.port,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

// A local SMTP server that accepts every message, so email never leaves the machine. Quoted-printable
// messages are kept decoded.
export async function startMailbox(onMessage?: (message: string) => void) {
  const messages: string[] = [];
  // While set, the relay refuses every message with a permanent failure.
  const state = { rejecting: false };
  const server = createServer((socket) => {
    let buffer = "",
      body: string | undefined;
    socket.write("220 fake ESMTP\r\n");
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (body !== undefined) {
          if (line === "." && state.rejecting) {
            body = undefined;
            socket.write("550 rejected\r\n");
          } else if (line === ".") {
            const message = body.includes("Content-Transfer-Encoding: quoted-printable")
              ? body
                  .replaceAll("=\n", "")
                  .replace(/=([0-9A-F]{2})/g, (_, hex: string) =>
                    String.fromCharCode(parseInt(hex, 16)),
                  )
              : body;
            messages.push(message);
            onMessage?.(message);
            body = undefined;
            socket.write("250 queued\r\n");
          } else body += `${line}\n`;
          continue;
        }
        const command = line.slice(0, 4).toUpperCase();
        if (command === "DATA") {
          body = "";
          socket.write("354 send\r\n");
        } else if (command === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  const listener = await listenLoopback(server);
  return { messages, server, state, ...listener, url: `smtp://127.0.0.1:${listener.port}` };
}

export interface ReceivedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

// A loopback HTTP peer shared by delivery and repository protocol tests.
export async function startHttpReceiver(
  reply: (request: ReceivedRequest, response: ServerResponse) => void,
) {
  const prefix = `/${crypto.randomUUID()}`;
  const server = createHttpServer((request, response) => {
    request.on("error", () => request.destroy());
    const path = request.url ?? "";
    // Only the fake's own URL reaches its script; root GETs from port discovery do not.
    if (path !== prefix && !path.startsWith(`${prefix}/`) && !path.startsWith(`${prefix}?`)) {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () =>
      reply(
        {
          method: request.method ?? "",
          url: path.slice(prefix.length) || "/",
          headers: request.headers,
          body,
        },
        response,
      ),
    );
  });
  const listener = await listenLoopback(server);
  return { server, ...listener, url: `http://127.0.0.1:${listener.port}${prefix}` };
}
