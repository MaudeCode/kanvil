import { APIError as AuthAPIError } from "better-auth/api";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { z } from "zod";
import { ApiError } from "@kanvil/contracts";
import { migrationsFolder, type Database } from "./database.ts";

// In a rolling update a newer copy migrates the database while this one still serves. A request
// that this breaks is refused with 421, which tells the gateway to send it to another copy. The
// gateway repeats writes too, so only a request that committed nothing may be refused this way.
// See "Rolling updates" in docs/self-hosting.md.
const newestShipped = Math.max(
  ...readMigrationFiles({ migrationsFolder }).map((migration) => migration.folderMillis),
);

export function outdatedCopy(): ApiError {
  return new ApiError(421, "outdated_copy", "Kanvil is updating; send the request again");
}

// A database that cannot answer explains nothing, so the original error stands.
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

const expected = (error: unknown) =>
  error instanceof ApiError ||
  error instanceof z.ZodError ||
  (error instanceof AuthAPIError && error.statusCode < 500);

// Runs work that commits nothing when it fails, such as one transaction.
export async function refuseWhenOutdated<T>(
  database: Database,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (expected(error) || !(await outdatedByMigration(database))) throw error;
    throw outdatedCopy();
  }
}
