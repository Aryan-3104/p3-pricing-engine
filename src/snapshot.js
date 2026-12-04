import { compileRuleSet } from "./engine/index.js";
import { silentLogger } from "./log.js";
import { getActiveVersion, getRuleSet, RULES_CHANGED } from "./store/ruleSets.js";

/**
 * This replica's compiled rule sets.
 *
 * `current` is the active version, compiled: `{ version, rs }`, or null before
 * the first publish. A request reads it once and prices with only that object,
 * so a quote can never mix two versions. A new version replaces it in a single
 * assignment, and only after it has compiled.
 *
 * The holder follows the active version with LISTEN rules_changed on its own
 * connection, and polls as a backstop for a missed notification (a dropped
 * connection, say). A version that fails to compile is logged and the old
 * snapshot stays; the next poll tries again.
 *
 * `compiled(version)` also serves older versions for replay, from a small LRU.
 */
export class RuleSnapshots {
  /** @param {{ pool: import("pg").Pool, log?: object, pollMs?: number, keep?: number }} options */
  constructor({ pool, log = silentLogger, pollMs = 5000, keep = 8 }) {
    this.pool = pool;
    this.log = log;
    this.pollMs = pollMs;
    this.keep = keep;
    this.current = null;
    this.cache = new Map(); // version -> Promise<compiled rule set | null>, least recently used first
    this.listener = null;
    this.connecting = false;
    this.timer = null;
    this.inflight = null;
    this.again = false;
    this.stopped = false;
  }

  async start() {
    await this.listen();
    await this.refresh();
    this.timer = setInterval(() => {
      if (this.listener === null) this.listen();
      this.refresh();
    }, this.pollMs);
    this.timer.unref();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    const client = this.listener;
    this.listener = null;
    client?.release(true); // a LISTENing connection must not go back to the pool
    await this.inflight;
  }

  /** Re-reads the active version and switches if it changed. Calls made while one runs are coalesced. */
  refresh() {
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    this.inflight = (async () => {
      do {
        this.again = false;
        await this.follow();
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /**
   * A compiled version, or null if there is no such version. Rejects with
   * RuleSetError if the stored rules don't compile. Misses and failures are
   * not cached.
   */
  compiled(version) {
    let p = this.cache.get(version);
    if (p !== undefined) {
      this.cache.delete(version);
      this.cache.set(version, p);
      return p;
    }
    p = getRuleSet(this.pool, version).then((row) => (row === null ? null : compileRuleSet(version, { rules: row.rules })));
    this.cache.set(version, p);
    const forget = () => {
      if (this.cache.get(version) === p) this.cache.delete(version);
    };
    p.then((rs) => rs === null && forget(), forget);
    while (this.cache.size > this.keep) this.cache.delete(this.cache.keys().next().value);
    return p;
  }

  async follow() {
    let version;
    try {
      version = await getActiveVersion(this.pool);
    } catch (err) {
      this.log.warn("could not read the active version", { err: err.message });
      return;
    }
    if (version === null || version === this.current?.version) return;
    try {
      const rs = await this.compiled(version);
      if (rs === null) throw new Error(`rule set ${version} does not exist`);
      const previous = this.current?.version ?? null;
      this.current = { version, rs };
      this.log.info("switched rule set", { version, previous });
    } catch (err) {
      this.log.error("could not load the active rule set, keeping the current one", {
        version,
        current: this.current?.version ?? null,
        err: err.message,
      });
    }
  }

  async listen() {
    if (this.stopped || this.connecting || this.listener !== null) return;
    this.connecting = true;
    let client = null;
    try {
      client = await this.pool.connect();
      client.on("notification", (msg) => {
        if (msg.channel === RULES_CHANGED) this.refresh();
      });
      client.on("error", (err) => this.lost(client, err));
      await client.query(`LISTEN ${RULES_CHANGED}`);
      if (this.stopped) {
        client.release(true);
        return;
      }
      this.listener = client;
      // Anything published while we weren't listening.
      this.refresh();
    } catch (err) {
      client?.release(true);
      this.log.warn("cannot listen for rule changes, polling meanwhile", { err: err.message });
    } finally {
      this.connecting = false;
    }
  }

  lost(client, err) {
    if (this.listener !== client) return;
    this.listener = null;
    client.release(err);
    this.log.warn("lost the rule change listener, polling until it reconnects", { err: err.message });
  }
}
