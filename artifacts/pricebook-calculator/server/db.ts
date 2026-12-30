import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@shared/schema";
import { assertSafeDatabaseTarget } from "./testDbGuard";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

// Fail closed before creating any PostgreSQL pool when running in a test context.
assertSafeDatabaseTarget(process.env.DATABASE_URL);

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const db = drizzle(pool, { schema });

/**
 * The current time on the database clock, in the UTC wall time the lease columns store. Unlike now() and
 * statement_timestamp() it is read when the expression is evaluated, not when the transaction or statement began.
 */
export const DB_NOW = "(clock_timestamp() AT TIME ZONE 'UTC')";

/**
 * Runs `work` after the rows selected by `lockSql` are locked. A condition on time must be evaluated in a
 * later statement than the lock: one statement may test it first and then wait, and accept a lease that has
 * since expired.
 */
export async function withRowsLocked<T>(lockSql: string, params: unknown[], work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(lockSql, params);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
