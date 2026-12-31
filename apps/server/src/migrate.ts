import { migrate } from "drizzle-orm/node-postgres/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { fileURLToPath } from "node:url";
import type { Database } from "./database.ts";

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const newestShipped = Math.max(
  ...readMigrationFiles({ migrationsFolder }).map((migration) => migration.folderMillis),
);

export async function migrateDatabase(database: Database) {
  const client = await database.pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(7361081)");
    await migrate(drizzle(client), { migrationsFolder });
    await client.query(
      "INSERT INTO event_clock (id, value, floor) VALUES (1, 0, 0) ON CONFLICT DO NOTHING",
    );
  } finally {
    await client.query("SELECT pg_advisory_unlock(7361081)");
    client.release();
  }
}

// Whether a newer version has migrated this database while this copy still serves, as happens for
// a moment in a rolling update. A database that cannot answer explains nothing.
export async function outdatedByMigration(database: Database): Promise<boolean> {
  try {
    const { rows } = await database.pool.query<{ newer: boolean }>(
      "SELECT coalesce(max(created_at), 0) > $1 AS newer FROM drizzle.__drizzle_migrations",
      [newestShipped],
    );
    return rows[0]?.newer === true;
  } catch {
    return false;
  }
}
