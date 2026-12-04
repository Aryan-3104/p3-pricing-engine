import { priceCart, relevantRules } from "./engine/index.js";
import { withTransaction } from "./store/db.js";
import { getQuote } from "./store/quotes.js";
import {
  confirmRedemption,
  expireRedemption,
  getRedemption,
  insertRedemption,
  liveClaims,
  liveRedemption,
  lockClaimKeys,
  lockQuote,
} from "./store/redemptions.js";

export const RESERVATION_SECONDS = 15 * 60; // [A6]

/**
 * Redeems a quote. One transaction, so two replicas redeeming for the same
 * customer in the same instant produce exactly one claim per limited rule:
 *
 *  1. lock the quote, so retries and confirms of it take turns;
 *  2. a live redemption of it is returned as is (an idempotent retry); a
 *     lapsed one is marked EXPIRED and the quote is redeemed afresh;
 *  3. lock every once-per-30-days rule the cart can reach, in key order (all
 *     of them, not just the ones the quote used: a reprice can switch to another);
 *  4. a rule the customer holds a live claim on is refused. If the quote used
 *     one, the cart is repriced under the quote's own version without them,
 *     and the trace says limit_reached;
 *  5. store a RESERVED redemption and a RESERVED claim for each limited rule
 *     the final price uses, expiring together unless confirmed.
 *
 * Fails closed: if the transaction doesn't commit, nothing was granted.
 *
 * @returns {Promise<{ redemption: object, created: boolean } | null>} null if the quote doesn't exist
 */
export async function redeem({ pool, snapshots, quoteId, ttlSeconds = RESERVATION_SECONDS }) {
  const quote = await getQuote(pool, quoteId); // quotes never change, no lock needed to read one
  if (quote === null) return null;
  const rs = await snapshots.compiled(quote.version);
  const customerId = quote.context.customerId ?? null;
  const limited = customerId === null ? [] : relevantRules(rs, quote.cart).filter((r) => r.limited).map((r) => r.id);
  const isLimited = (ruleId) => rs.byId.get(ruleId)?.limited === true;

  const out = await withTransaction(pool, async (client) => {
    await lockQuote(client, quoteId);
    const existing = await liveRedemption(client, quoteId);
    if (existing !== null && !existing.lapsed) return { id: existing.id, created: false };
    if (existing !== null) await expireRedemption(client, existing.id);

    await lockClaimKeys(client, customerId, limited);
    const used = await liveClaims(client, customerId, limited);
    const denied = quote.result.trace.applied
      .map((a) => a.rule)
      .filter((r) => isLimited(r) && used.has(r))
      .sort();
    const result = denied.length === 0 ? quote.result : priceCart(rs, quote.cart, quote.context, { exclude: [...used] });
    const claims = result.trace.applied
      .map((a) => a.rule)
      .filter(isLimited)
      .sort();

    const id = await insertRedemption(client, { quoteId, customerId, result, denied, claims, ttlSeconds });
    return { id, created: true };
  });
  return { redemption: await getRedemption(pool, out.id), created: out.created };
}

/**
 * Confirms a RESERVED redemption, under the same locks as redeem: otherwise a
 * claim could be confirmed just after it lapsed and someone else claimed the
 * same rule. A lapsed reservation is marked EXPIRED and refused; the client
 * redeems the quote again.
 *
 * @returns {Promise<{ redemption: object, outcome: "confirmed" | "already_confirmed" | "expired" } | null>}
 *          null if the redemption doesn't exist
 */
export async function confirm({ pool, redemptionId }) {
  const found = await getRedemption(pool, redemptionId);
  if (found === null) return null;

  const outcome = await withTransaction(pool, async (client) => {
    await lockQuote(client, found.quoteId);
    await lockClaimKeys(client, found.customerId, found.claims); // a redemption's claims never change
    const r = await getRedemption(client, redemptionId, { forUpdate: true });
    if (r.status === "CONFIRMED") return "already_confirmed";
    if (r.status === "EXPIRED") return "expired";
    if (r.lapsed) {
      await expireRedemption(client, redemptionId);
      return "expired";
    }
    await confirmRedemption(client, redemptionId);
    return "confirmed";
  });
  return { redemption: await getRedemption(pool, redemptionId), outcome };
}
