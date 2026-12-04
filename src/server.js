import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "./api/app.js";
import { createLogger } from "./log.js";
import { RuleSnapshots } from "./snapshot.js";
import { createPool } from "./store/db.js";
import { migrate } from "./store/migrate.js";

const config = {
  databaseUrl: process.env.DATABASE_URL ?? "postgres://p3:p3@localhost:55432/p3",
  port: Number(process.env.PORT ?? 3000),
  replica: process.env.REPLICA_ID ?? os.hostname(),
  pollMs: Number(process.env.RULES_POLL_MS ?? 5000),
};

const log = createLogger({ replica: config.replica });
const pool = createPool(config.databaseUrl, { log });

// The database may still be starting (docker compose brings everything up together).
for (let attempt = 1; ; attempt++) {
  try {
    await migrate(pool, log);
    break;
  } catch (err) {
    if (attempt === 30) throw err;
    log.warn("database not ready, retrying", { attempt, err: err.message });
    await sleep(1000);
  }
}

const snapshots = new RuleSnapshots({ pool, log, pollMs: config.pollMs });
await snapshots.start();

const app = createApp({ pool, snapshots, replica: config.replica, log });
const server = app.listen(config.port, () => {
  log.info("listening", { port: config.port, version: snapshots.current?.version ?? null });
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  log.info("shutting down", { signal });
  server.close();
  await snapshots.stop();
  await pool.end();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
