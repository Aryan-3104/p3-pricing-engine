import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { createApp } from "../../src/api/app.js";
import { RuleSnapshots } from "../../src/snapshot.js";
import { createPool } from "../../src/store/db.js";
import { migrate } from "../../src/store/migrate.js";

// Integration tests run only when this points at a postgres they may create schemas in.
export const DATABASE_URL = process.env.TEST_DATABASE_URL;

/** A fresh schema with every migration applied. drop() removes it again. */
export async function freshDatabase() {
  const schema = `test_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const admin = new pg.Client({ connectionString: DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(DATABASE_URL, { schema });
  await migrate(pool);
  return {
    pool,
    schema,
    async drop() {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

/** One replica: its own snapshot holder and HTTP server, sharing the database. */
export async function startReplica(pool, { replica = "test", pollMs = 60_000 } = {}) {
  const snapshots = new RuleSnapshots({ pool, pollMs });
  await snapshots.start();
  const app = createApp({ pool, snapshots, replica });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    snapshots,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await snapshots.stop();
    },
  };
}

export async function call(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

export async function until(check, { timeoutMs = 5000, everyMs = 20 } = {}) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(everyMs);
  }
}
