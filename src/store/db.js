import pg from "pg";

// bigint columns hold money in minor units. Every amount the engine can
// produce is far below 2^53, so a plain number is exact.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

/**
 * @param {string} connectionString
 * @param {{ schema?: string, max?: number, log?: object }} [options]
 *        schema: put this schema first on the search path (tests use one schema per run)
 */
export function createPool(connectionString, { schema, max = 10, log } = {}) {
  const pool = new pg.Pool({
    connectionString,
    max,
    // Fail fast when the database is down, so callers can answer 503 quickly.
    connectionTimeoutMillis: 2000,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });
  // An idle client losing its connection must not crash the process.
  pool.on("error", (err) => log?.warn("idle database connection lost", { err: err.message }));
  return pool;
}

/** Runs fn(client) inside BEGIN/COMMIT, rolling back on any error. */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  let broken = null;
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch((e) => {
      broken = e; // the connection is gone: don't hand it back to the pool
    });
    throw err;
  } finally {
    client.release(broken ?? undefined);
  }
}

const UNAVAILABLE = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "53300", // too_many_connections
]);

/** True for errors that mean "the database can't be reached right now" (answered with 503). */
export function isUnavailable(err) {
  if (!err) return false;
  if (UNAVAILABLE.has(err.code)) return true;
  if (typeof err.code === "string" && err.code.startsWith("08")) return true; // connection exceptions
  return /timeout exceeded when trying to connect|Connection terminated/i.test(err.message ?? "");
}
