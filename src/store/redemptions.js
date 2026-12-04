// SQL for redemptions and once-per-30-days claims. Every function that takes
// `client` must run inside the redemption transaction (see src/redemptions.js).
// Times come from clock_timestamp(), the database clock at the moment of the
// statement: now() would be the transaction start, which can be well before
// a lock we waited on was granted. Replica clocks are never used.

/** Serialises everything done to one quote: redeem, retry, confirm. */
export async function lockQuote(client, quoteId) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('quote:' || $1::text, 0))", [quoteId]);
}

/**
 * Locks (customer, rule) keys one at a time in ascending key order, so two
 * transactions needing overlapping keys can't deadlock. Keys stay text on the
 * way through: a 64-bit hash doesn't survive a JS number.
 */
export async function lockClaimKeys(client, customerId, ruleIds) {
  if (customerId === null || ruleIds.length === 0) return;
  const { rows } = await client.query(
    `SELECT k::text AS key
       FROM (SELECT DISTINCT hashtextextended($1::text || ':' || r, 0) AS k FROM unnest($2::text[]) AS r) s
      ORDER BY k`,
    [customerId, ruleIds],
  );
  for (const { key } of rows) await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
}

/** Rule ids among `ruleIds` the customer holds a live claim on. Call with their keys locked. */
export async function liveClaims(client, customerId, ruleIds) {
  if (customerId === null || ruleIds.length === 0) return new Set();
  const { rows } = await client.query(
    `SELECT DISTINCT rule_id FROM claims
      WHERE customer_id = $1 AND rule_id = ANY($2::text[])
        AND (   (status = 'CONFIRMED' AND created_at > clock_timestamp() - interval '30 days')
             OR (status = 'RESERVED'  AND expires_at > clock_timestamp()))`,
    [customerId, ruleIds],
  );
  return new Set(rows.map((r) => r.rule_id));
}

const SELECT_REDEMPTION = `
  SELECT r.*, r.status = 'RESERVED' AND r.expires_at <= clock_timestamp() AS lapsed,
         q.version, q.subtotal, q.context ->> 'customerId' AS customer_id,
         COALESCE((SELECT array_agg(c.rule_id ORDER BY c.rule_id) FROM claims c WHERE c.redemption_id = r.id), '{}') AS claims
    FROM redemptions r JOIN quotes q ON q.id = r.quote_id`;

const toRedemption = (row) => ({
  id: row.id,
  quoteId: row.quote_id,
  status: row.status,
  lapsed: row.lapsed, // RESERVED but past expires_at: will be marked EXPIRED when next touched
  customerId: row.customer_id,
  claims: row.claims,
  denied: row.denied,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  confirmedAt: row.confirmed_at,
  result: {
    version: row.version,
    subtotal: row.subtotal,
    itemDiscount: row.item_discount,
    orderDiscount: row.order_discount,
    total: row.final_total,
    lines: row.lines,
    trace: row.trace,
  },
});

export async function getRedemption(db, id, { forUpdate = false } = {}) {
  const { rows } = await db.query(`${SELECT_REDEMPTION} WHERE r.id = $1${forUpdate ? " FOR UPDATE OF r" : ""}`, [id]);
  return rows[0] ? toRedemption(rows[0]) : null;
}

/** The quote's RESERVED or CONFIRMED redemption, if any. */
export async function liveRedemption(client, quoteId) {
  const { rows } = await client.query(`${SELECT_REDEMPTION} WHERE r.quote_id = $1 AND r.status <> 'EXPIRED'`, [quoteId]);
  return rows[0] ? toRedemption(rows[0]) : null;
}

/** Inserts a RESERVED redemption and its claims, all expiring together. Returns the redemption id. */
export async function insertRedemption(client, { quoteId, customerId, result, denied, claims, ttlSeconds }) {
  const { rows } = await client.query(
    `INSERT INTO redemptions (quote_id, status, item_discount, order_discount, final_total, lines, trace, denied, expires_at)
     VALUES ($1, 'RESERVED', $2, $3, $4, $5::jsonb, $6::jsonb, $7::text[], clock_timestamp() + make_interval(secs => $8))
     RETURNING id, expires_at`,
    [
      quoteId,
      result.itemDiscount,
      result.orderDiscount,
      result.total,
      JSON.stringify(result.lines),
      JSON.stringify(result.trace),
      denied,
      ttlSeconds,
    ],
  );
  const { id, expires_at: expiresAt } = rows[0];
  if (claims.length > 0) {
    await client.query(
      `INSERT INTO claims (customer_id, rule_id, quote_id, redemption_id, status, expires_at)
       SELECT $1, r, $2, $3, 'RESERVED', $4 FROM unnest($5::text[]) AS r`,
      [customerId, quoteId, id, expiresAt, claims],
    );
  }
  return id;
}

export async function expireRedemption(client, id) {
  await client.query("UPDATE claims SET status = 'EXPIRED' WHERE redemption_id = $1 AND status = 'RESERVED'", [id]);
  await client.query("UPDATE redemptions SET status = 'EXPIRED' WHERE id = $1 AND status = 'RESERVED'", [id]);
}

export async function confirmRedemption(client, id) {
  await client.query("UPDATE claims SET status = 'CONFIRMED' WHERE redemption_id = $1 AND status = 'RESERVED'", [id]);
  await client.query(
    "UPDATE redemptions SET status = 'CONFIRMED', confirmed_at = clock_timestamp() WHERE id = $1 AND status = 'RESERVED'",
    [id],
  );
}
