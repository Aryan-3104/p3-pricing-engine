import { withTransaction } from "./db.js";

export const RULES_CHANGED = "rules_changed";

const toRuleSet = (row) => ({
  version: row.version,
  createdAt: row.created_at,
  active: row.active,
  rules: row.rules,
});

/** Stores a validated rule set as a new, immutable version. */
export async function insertRuleSet(db, rules) {
  // Explicit JSON: pg would turn a JS array into a postgres array, not jsonb.
  const { rows } = await db.query("INSERT INTO rule_sets (rules) VALUES ($1::jsonb) RETURNING version, created_at", [
    JSON.stringify(rules),
  ]);
  return { version: rows[0].version, createdAt: rows[0].created_at };
}

export async function getRuleSet(db, version) {
  const { rows } = await db.query(
    `SELECT r.version, r.rules, r.created_at, a.version IS NOT DISTINCT FROM r.version AS active
       FROM rule_sets r CROSS JOIN active_version a
      WHERE r.version = $1`,
    [version],
  );
  return rows[0] ? toRuleSet(rows[0]) : null;
}

export async function getActiveRuleSet(db) {
  const { rows } = await db.query(
    `SELECT r.version, r.rules, r.created_at, true AS active
       FROM active_version a JOIN rule_sets r ON r.version = a.version`,
  );
  return rows[0] ? toRuleSet(rows[0]) : null;
}

/** The active version number, or null before the first publish. */
export async function getActiveVersion(db) {
  const { rows } = await db.query("SELECT version FROM active_version");
  return rows[0]?.version ?? null;
}

/**
 * Flips the active pointer and notifies every replica, in one transaction.
 * NOTIFY is only delivered on commit, so no replica hears about a version
 * that isn't active yet.
 */
export async function publish(pool, version) {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      "UPDATE active_version SET version = $1, published_at = now() RETURNING published_at",
      [version],
    );
    await client.query("SELECT pg_notify($1, $2)", [RULES_CHANGED, String(version)]);
    return { version, publishedAt: rows[0].published_at };
  });
}
