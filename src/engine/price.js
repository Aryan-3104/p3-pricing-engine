import { relevantRules } from "./compile.js";
import { buildSkuTable, conditionMet, itemCandidates, orderDiscount, targets, unitSaving } from "./candidates.js";
import { spread, sum } from "./money.js";
import { solve } from "./solver.js";

export const DEFAULT_NODE_BUDGET = 50_000; // [A4]
export const MAX_CONFIGS = 256;

const byRank = (a, b) => a.rule.rank - b.rule.rank;

/**
 * Price a cart under one compiled rule set and return the best price for the
 * customer with a full trace.
 *
 * Pure: no clock, no randomness, no I/O. The same (rules, cart, context,
 * options) always gives the same output, which is what makes replay work.
 *
 * @param {import("./compile.js").CompiledRuleSet} rs
 * @param {{ lines: { sku: string, category: string, unitPrice: number, qty: number }[] }} cart  validated
 * @param {{ customerId?: string, visitNumberThisMonth?: number }} [context]
 * @param {{ nodeBudget?: number, exclude?: string[] }} [options]
 *        exclude: rule ids to treat as unavailable (traced as limit_reached); used when a
 *        redemption is refused a once-per-30-days claim.
 */
export function priceCart(rs, cart, context = {}, options = {}) {
  const plan = prepare(rs, cart, context, options);
  const budget = { nodes: 0, limit: options.nodeBudget ?? DEFAULT_NODE_BUDGET, exhausted: false };

  let best = null;
  for (const config of plan.configs) {
    const problem = configProblem(plan, config);
    const { value, mult } = solve(problem.search, budget);
    const candidate = solution(plan, problem, value, mult);
    if (best === null || compareSolutions(candidate, best) < 0) best = candidate;
  }
  return finalize(plan, best, budget);
}

/**
 * Match every reachable rule against the cart and sort the matches into:
 *  - non-stackable item candidates, searched by the solver;
 *  - stackable item rules, which don't consume units;
 *  - order-level rules.
 * Stackable and order-level rules are "group-only" choices: they never compete
 * for units, only for exclusivity groups. If nothing else matched uses their
 * group they are simply on; otherwise each one is a yes/no choice. At most one
 * non-stackable order-level rule applies [A2], so that is a choice too.
 */
export function prepare(rs, cart, context = {}, options = {}) {
  const table = buildSkuTable(cart);
  const exclude = new Set(options.exclude ?? []);
  const rules = relevantRules(rs, cart);

  const status = new Map(); // rule id -> "matched" | "not_matched" | "excluded"
  const itemCands = []; // id === index, so ids follow (rank, generation order)
  const stackables = [];
  const orders = [];
  let truncated = false;

  for (const rule of rules) {
    if (exclude.has(rule.id)) {
      status.set(rule.id, "excluded");
      continue;
    }
    let matched = false;
    if (conditionMet(rule, context)) {
      if (rule.level === "order") {
        const discount = orderDiscount(rule.benefit, table.gross);
        if (discount > 0) {
          orders.push({ rule, discount });
          matched = true;
        }
      } else if (rule.stackable) {
        const perSku = table.skus.map((s) => (targets(rule.benefit.target, s) ? unitSaving(rule.benefit, s) : 0));
        if (perSku.some((v) => v > 0)) {
          stackables.push({ rule, perSku });
          matched = true;
        }
      } else {
        const res = itemCandidates(rule, table);
        truncated ||= res.truncated;
        for (const c of res.cands) {
          c.id = itemCands.length;
          itemCands.push(c);
        }
        matched = res.cands.length > 0;
      }
    }
    status.set(rule.id, matched ? "matched" : "not_matched");
  }

  const groupSize = new Map();
  for (const r of rules) {
    if (status.get(r.id) === "matched" && r.group !== null) groupSize.set(r.group, (groupSize.get(r.group) ?? 0) + 1);
  }
  const contested = (x) => x.rule.group !== null && groupSize.get(x.rule.group) > 1;

  const fixedStack = stackables.filter((x) => !contested(x));
  const fixedOrders = orders.filter((x) => x.rule.stackable && !contested(x));
  const toggles = [...stackables.filter(contested), ...orders.filter((x) => x.rule.stackable && contested(x))].sort(byRank);
  const choiceOrders = orders.filter((x) => !x.rule.stackable);

  const { configs, capped } = enumerateConfigs(toggles, choiceOrders);
  return {
    rs,
    table,
    rules,
    status,
    itemCands,
    fixedStack,
    fixedOrders,
    toggles,
    choiceOrders,
    configs,
    truncated: truncated || capped,
  };
}

function enumerateConfigs(toggles, choiceOrders) {
  let usable = toggles.length;
  while (usable > 0 && (choiceOrders.length + 1) * 2 ** usable > MAX_CONFIGS) usable--;

  const configs = [];
  for (let order = -1; order < choiceOrders.length; order++) {
    for (let mask = 0; mask < 2 ** usable; mask++) {
      const on = toggles.map((_, i) => i < usable && (mask & (1 << i)) !== 0);
      const chosen = [...toggles.filter((_, i) => on[i]), ...(order >= 0 ? [choiceOrders[order]] : [])];
      // Two different group-only rules can't share a group.
      const groups = new Set();
      let ok = true;
      for (const x of chosen) {
        if (x.rule.group === null) continue;
        if (groups.has(x.rule.group)) ok = false;
        groups.add(x.rule.group);
      }
      if (ok) configs.push({ on, order, chosen });
    }
  }
  return { configs, capped: usable < toggles.length };
}

/**
 * The search problem for one choice of group-only rules.
 *
 * Stackable savings are taken on the gross unit price and added, and a unit
 * never goes below zero [A5]. So a unit's saving is min(price, share +
 * stackables), and a non-stackable candidate is worth what it adds on top of
 * the stackables alone. That keeps the search a plain set-packing problem.
 */
export function configProblem(plan, config) {
  const { table } = plan;
  const m = table.skus.length;
  const stack = [...plan.fixedStack, ...config.chosen.filter((x) => x.rule.level === "item")].sort(byRank);
  const orders = [...plan.fixedOrders, ...config.chosen.filter((x) => x.rule.level === "order")].sort(byRank);

  const stSum = new Array(m).fill(0);
  for (const st of stack) for (let j = 0; j < m; j++) stSum[j] += st.perSku[j];
  const stOnly = stSum.map((v, j) => Math.min(v, table.skus[j].unitPrice));

  const blocked = new Map();
  for (const x of config.chosen) if (x.rule.group !== null) blocked.set(x.rule.group, x.rule.id);

  const cands = [];
  for (const c of plan.itemCands) {
    if (c.rule.group !== null && blocked.has(c.rule.group)) continue;
    let value = 0;
    c.use.forEach(([j], k) => {
      const price = table.skus[j].unitPrice;
      for (const share of c.shares[k]) value += Math.min(price, share + stSum[j]) - stOnly[j];
    });
    if (value > 0) {
      cands.push({ id: c.id, rank: c.rule.rank, rule: c.rule.id, group: c.rule.group, use: c.use, size: c.size, value });
    }
  }

  // Once item savings reach `cap`, the order discount already takes the total
  // to zero; more item saving can't lower it, so ties there go to the tie-break.
  const base = sum(table.skus.map((s, j) => s.qty * stOnly[j]));
  const cap = table.gross - base - sum(orders.map((o) => o.discount));

  return {
    config,
    stack,
    orders,
    stSum,
    stOnly,
    base,
    search: { counts: table.skus.map((s) => s.qty), cands, blocked, cap },
  };
}

/** Scores a search result for one config so configs can be compared. */
export function solution(plan, problem, value, mult) {
  const { table } = plan;
  const itemSaving = problem.base + value;
  const orderDiscount = Math.min(sum(problem.orders.map((o) => o.discount)), table.gross - itemSaving);
  const total = table.gross - itemSaving - orderDiscount;

  // Tie-break keys (see solver.js): applications per rank, then the choice vector.
  const perRank = new Map();
  const bump = (rank, k) => perRank.set(rank, (perRank.get(rank) ?? 0) + k);
  for (const [id, k] of mult) bump(plan.itemCands[id].rule.rank, k);
  for (const x of problem.stack) bump(x.rule.rank, 1);
  for (const x of problem.orders) bump(x.rule.rank, 1);
  const key = [
    ...problem.config.on.map((b) => (b ? 1 : 0)),
    ...plan.choiceOrders.map((_, i) => (i === problem.config.order ? 1 : 0)),
    ...plan.itemCands.map((c) => mult.get(c.id) ?? 0),
  ];
  return { problem, mult, total, perRank, key };
}

/**
 * Negative if `a` is the better solution. Lower total wins; on a tie the
 * applied-rule lists are compared (more applications of better-ranked rules
 * win), then the choice vector. It's an explicit order, not an accident of
 * search order, so it keeps holding when the pruning changes.
 */
export function compareSolutions(a, b) {
  if (a.total !== b.total) return a.total - b.total;
  const ranks = [...new Set([...a.perRank.keys(), ...b.perRank.keys()])].sort((x, y) => x - y);
  for (const r of ranks) {
    const ca = a.perRank.get(r) ?? 0;
    const cb = b.perRank.get(r) ?? 0;
    if (ca !== cb) return cb - ca;
  }
  for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return b.key[i] - a.key[i];
  return 0;
}

/** Turns the winning solution into lines and a trace. Unit labels are assigned here, in canonical order. */
export function finalize(plan, best, budget) {
  const { table, rs } = plan;
  const { problem } = best;
  const skus = table.skus;

  const taken = skus.map((s) => new Array(s.qty).fill(0)); // saving given on each unit so far
  const next = skus.map(() => 0);
  const applied = new Map();
  const entry = (rule) => {
    let a = applied.get(rule.id);
    if (!a) applied.set(rule.id, (a = { rule, units: [], saving: 0 }));
    return a;
  };

  // 1. Non-stackable applications, in candidate id order, take the lowest free units.
  for (const c of plan.itemCands) {
    const times = best.mult.get(c.id) ?? 0;
    for (let t = 0; t < times; t++) {
      c.use.forEach(([j, k], x) => {
        for (let q = 0; q < k; q++) {
          const u = next[j]++;
          taken[j][u] = c.shares[x][q];
          const a = entry(c.rule);
          a.units.push([j, u]);
          a.saving += c.shares[x][q];
        }
      });
    }
  }

  // 2. Stackables in rank order, on every unit they target, never below zero.
  for (const st of problem.stack) {
    const a = entry(st.rule);
    skus.forEach((s, j) => {
      if (st.perSku[j] === 0) return;
      for (let u = 0; u < s.qty; u++) {
        const give = Math.min(st.perSku[j], s.unitPrice - taken[j][u]);
        if (give > 0) {
          taken[j][u] += give;
          a.units.push([j, u]);
          a.saving += give;
        }
      }
    });
  }

  const itemDiscount = taken.map((row) => sum(row));
  const itemTotal = sum(itemDiscount);

  // 3. Order-level rules in rank order, never taking the order below zero.
  let room = table.gross - itemTotal;
  let orderTotal = 0;
  for (const o of problem.orders) {
    const d = Math.min(o.discount, room);
    room -= d;
    orderTotal += d;
    entry(o.rule).saving += d;
  }

  // 4. Spread the order discount over the lines in request order, weighted by
  //    each line's amount after item discounts (largest remainder).
  const byLine = [...skus].sort((a, b) => a.line - b.line);
  const shares = spread(
    orderTotal,
    byLine.map((s) => s.unitPrice * s.qty - itemDiscount[s.idx]),
  );
  const lines = byLine.map((s, i) => {
    const gross = s.unitPrice * s.qty;
    return {
      sku: s.sku,
      category: s.category,
      qty: s.qty,
      unitPrice: s.unitPrice,
      gross,
      itemDiscount: itemDiscount[s.idx],
      orderShare: shares[i],
      net: gross - itemDiscount[s.idx] - shares[i],
    };
  });
  const total = sum(lines.map((l) => l.net));
  if (total !== best.total) throw new Error(`internal: allocated total ${total} differs from search total ${best.total}`);

  // 5. Trace.
  const exhausted = budget.exhausted || plan.truncated;
  const appliedList = [...applied.values()].sort(byRank).map((a) => ({
    rule: a.rule.id,
    units: a.units.sort((x, y) => x[0] - y[0] || x[1] - y[1]).map(([j, u]) => `${skus[j].sku}#${u + 1}`),
    saving: a.saving,
  }));
  const owners = new Map();
  for (const a of applied.values()) if (a.rule.group !== null) owners.set(a.rule.group, a.rule.id);
  const rejected = [];
  for (const r of plan.rules) {
    if (applied.has(r.id)) continue;
    const st = plan.status.get(r.id);
    let reason;
    if (st === "excluded") reason = "limit_reached";
    else if (st === "not_matched") reason = "not_matched";
    else if (exhausted) reason = "budget_exhausted";
    else if (r.group !== null && owners.has(r.group)) reason = `exclusive_with:${owners.get(r.group)}`;
    else reason = "worse_total";
    rejected.push({ rule: r.id, reason });
  }

  return {
    version: rs.version,
    subtotal: table.gross,
    itemDiscount: itemTotal,
    orderDiscount: orderTotal,
    total,
    lines,
    trace: {
      version: rs.version,
      applied: appliedList,
      rejected,
      budgetExhausted: exhausted,
      nodes: budget.nodes,
    },
  };
}
