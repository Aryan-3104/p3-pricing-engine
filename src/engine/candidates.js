import { compareIds } from "./compile.js";
import { percentOf, spread, sum } from "./money.js";

// buy_x_get_y over a category can produce a lot of multisets. Past this many
// we only keep multisets that are contiguous in price order (the ones the
// classic sort-and-group strategy uses) and flag the result as not proven
// optimal.
export const MAX_MULTISETS_PER_RULE = 500;

/**
 * Canonical sku table, sorted by sku so the result never depends on line order.
 * `line` remembers the position in the request for output.
 */
export function buildSkuTable(cart) {
  const skus = cart.lines
    .map((l, line) => ({ sku: l.sku, category: l.category, unitPrice: l.unitPrice, qty: l.qty, line }))
    .sort((a, b) => compareIds(a.sku, b.sku))
    .map((s, idx) => ({ ...s, idx }));
  return {
    skus,
    bySku: new Map(skus.map((s) => [s.sku, s])),
    gross: sum(skus.map((s) => s.unitPrice * s.qty)),
  };
}

export function conditionMet(rule, context) {
  switch (rule.condition.kind) {
    case "always":
      return true;
    case "nth_visit":
      return context.visitNumberThisMonth === rule.condition.nth;
    case "once_per_30_days":
      // Quotes are optimistic: the claim is only checked when the quote is redeemed.
      return typeof context.customerId === "string" && context.customerId.length > 0;
    default:
      return false;
  }
}

export function targets(target, s) {
  return "sku" in target ? s.sku === target.sku : s.category === target.category;
}

/** Saving of a percent_off / fixed_off benefit on one unit of sku `s`, at the gross price. */
export function unitSaving(benefit, s) {
  if (benefit.type === "percent_off") return percentOf(s.unitPrice, benefit.percent);
  if (benefit.type === "fixed_off") return Math.min(benefit.amount, s.unitPrice);
  throw new Error(`no per-unit saving for ${benefit.type}`);
}

/** order_threshold compares against the gross subtotal [A2]; a percent is taken of the gross too. */
export function orderDiscount(benefit, gross) {
  if (gross < benefit.minSubtotal) return 0;
  return benefit.amount !== undefined ? benefit.amount : percentOf(gross, benefit.percent);
}

/**
 * Candidate applications of one non-stackable item rule.
 *
 * A candidate consumes a multiset of units, e.g. "2 x shirt, 1 x cap", and
 * saves a fixed amount. `use` lists [skuIdx, count] pairs in sku order and
 * `shares[k]` says how the saving falls on each of those units, which is what
 * line totals and the trace are built from. Candidates with no saving are
 * dropped here.
 *
 * @returns {{ cands: object[], truncated: boolean }}
 */
export function itemCandidates(rule, table) {
  const b = rule.benefit;
  switch (b.type) {
    case "percent_off":
    case "fixed_off":
      return { cands: perUnitCandidates(rule, table), truncated: false };
    case "bundle_price":
      return { cands: bundleCandidates(rule, table), truncated: false };
    case "buy_x_get_y":
      return buyXGetYCandidates(rule, table);
    default:
      throw new Error(`${b.type} is not an item benefit`);
  }
}

// percent_off / fixed_off: one candidate per eligible sku, consuming one unit, reusable.
function perUnitCandidates(rule, table) {
  const out = [];
  for (const s of table.skus) {
    if (!targets(rule.benefit.target, s)) continue;
    const saving = unitSaving(rule.benefit, s);
    if (saving > 0) out.push(candidate(rule, [[s.idx, 1]], saving, [[saving]]));
  }
  return out;
}

// bundle_price: one candidate consuming the bundle's skus; saving = gross - bundle price,
// spread over the bundle's units with the same largest-remainder split as order discounts.
function bundleCandidates(rule, table) {
  const b = rule.benefit;
  const parts = [];
  for (const item of b.items) {
    const s = table.bySku.get(item.sku);
    if (!s || s.qty < item.qty) return [];
    parts.push({ s, qty: item.qty });
  }
  parts.sort((x, y) => x.s.idx - y.s.idx);

  const prices = parts.flatMap((p) => new Array(p.qty).fill(p.s.unitPrice));
  const saving = sum(prices) - b.price;
  if (saving <= 0) return [];

  const flat = spread(saving, prices);
  const shares = [];
  let at = 0;
  for (const p of parts) {
    shares.push(flat.slice(at, at + p.qty));
    at += p.qty;
  }
  return [candidate(rule, parts.map((p) => [p.s.idx, p.qty]), saving, shares)];
}

// buy_x_get_y: candidates are multisets of buy + get eligible units; the `get`
// cheapest units of the multiset are free.
function buyXGetYCandidates(rule, table) {
  const b = rule.benefit;
  const elig = table.skus.filter((s) => targets(b.target, s));
  const n = b.buy + b.get;
  if (sum(elig.map((s) => s.qty)) < n) return { cands: [], truncated: false };

  const caps = elig.map((s) => s.qty);
  const truncated = countMultisets(caps, n) > MAX_MULTISETS_PER_RULE;
  const vectors = truncated ? priceWindows(elig, n) : allMultisets(caps, n);

  const out = [];
  for (const counts of vectors) {
    const units = [];
    counts.forEach((c, k) => {
      for (let i = 0; i < c; i++) units.push(elig[k]);
    });
    // Most expensive first; among equal prices the later sku ends up free.
    units.sort((x, y) => y.unitPrice - x.unitPrice || x.idx - y.idx);
    const free = units.slice(units.length - b.get);
    const saving = sum(free.map((s) => s.unitPrice));
    if (saving <= 0) continue;

    const use = [];
    const shares = [];
    counts.forEach((c, k) => {
      if (c === 0) return;
      const s = elig[k];
      const freeHere = free.filter((f) => f === s).length;
      use.push([s.idx, c]);
      // Paid units first, free units last: shirt#1 and shirt#2 paid, shirt#3 free.
      shares.push([...new Array(c - freeHere).fill(0), ...new Array(freeHere).fill(s.unitPrice)]);
    });
    out.push(candidate(rule, use, saving, shares));
  }
  return { cands: out, truncated };
}

function candidate(rule, use, saving, shares) {
  return { id: -1, rule, use, size: sum(use.map(([, c]) => c)), saving, shares };
}

/** Number of multisets of size n with per-position caps, stopping early once it passes the limit. */
export function countMultisets(caps, n) {
  let ways = new Array(n + 1).fill(0);
  ways[0] = 1;
  for (const cap of caps) {
    const next = new Array(n + 1).fill(0);
    for (let t = 0; t <= n; t++) {
      let w = 0;
      for (let c = 0; c <= Math.min(cap, t); c++) w += ways[t - c];
      next[t] = Math.min(w, MAX_MULTISETS_PER_RULE + 1);
    }
    ways = next;
  }
  return ways[n];
}

/** All count vectors with sum n and counts[i] <= caps[i], larger counts on earlier skus first. */
function allMultisets(caps, n) {
  const out = [];
  const cur = new Array(caps.length).fill(0);
  const rec = (pos, left) => {
    if (left === 0) {
      out.push(cur.slice());
      return;
    }
    if (pos === caps.length) return;
    for (let c = Math.min(caps[pos], left); c >= 0; c--) {
      cur[pos] = c;
      rec(pos + 1, left - c);
    }
    cur[pos] = 0;
  };
  rec(0, n);
  return out;
}

/** Fallback for huge categories: every window of n consecutive units in price order. */
function priceWindows(elig, n) {
  const order = elig.map((s, k) => ({ s, k })).sort((x, y) => y.s.unitPrice - x.s.unitPrice || x.s.idx - y.s.idx);
  const units = order.flatMap(({ s, k }) => new Array(s.qty).fill(k));
  const seen = new Set();
  const out = [];
  for (let start = 0; start + n <= units.length; start++) {
    const counts = new Array(elig.length).fill(0);
    for (let i = start; i < start + n; i++) counts[units[i]]++;
    const key = counts.join(",");
    if (!seen.has(key)) {
      seen.add(key);
      out.push(counts);
    }
  }
  return out;
}
