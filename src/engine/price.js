import { compareIds, relevantRules } from "./compile.js";
import { buildSkuTable, conditionMet, itemCandidates, orderDiscount, targets, unitSaving } from "./candidates.js";
import { spread, sum } from "./money.js";
import { solveSplit } from "./components.js";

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
  const cache = new Map(); // component answers, shared by every group-only config of this quote

  // Most promising configs first. Once a config's floor is above the best
  // total found, it and every config after it can't even tie: stop there.
  const queue = plan.configs
    .map((config, i) => {
      const problem = configProblem(plan, config);
      return { problem, floor: totalFloor(plan, problem), i };
    })
    .sort((a, b) => a.floor - b.floor || a.i - b.i);

  let best = null;
  for (const { problem, floor } of queue) {
    if (best !== null && floor > best.total) break;
    const { value, mult } = solveSplit(problem.search, budget, cache);
    const items = scoreItems(plan, problem, value, mult);
    for (const order of orderOptions(plan, problem.config)) {
      const candidate = solution(plan, items, order);
      if (best === null || compareSolutions(candidate, best) < 0) best = candidate;
    }
  }
  return finalize(plan, best, budget);
}

/**
 * A lower bound on any total a config can reach: every unit gets the best
 * saving per unit any of its candidates offers, and every order rule it could
 * use takes its full discount. Integer: a candidate's per-unit value is
 * rounded up.
 */
function totalFloor(plan, problem) {
  const { counts, cands } = problem.search;
  const perUnit = new Array(counts.length).fill(0);
  for (const c of cands) {
    const v = Math.ceil(c.value / c.size);
    for (const [j] of c.use) if (v > perUnit[j]) perUnit[j] = v;
  }
  let items = problem.base;
  for (let j = 0; j < counts.length; j++) items += counts[j] * perUnit[j];
  let orders = sum(problem.stackOrders.map((o) => o.discount));
  let choice = 0;
  for (const o of orderOptions(plan, problem.config)) if (o >= 0) choice = Math.max(choice, plan.choiceOrders[o].discount);
  orders += choice;
  return Math.max(0, plan.table.gross - items - orders);
}

/**
 * Which non-stackable order rules (indexes into plan.choiceOrders, -1 for
 * none) to score on a config's item solution. A config that leaves every
 * group to the item rules tries no order rule and each "free" one (no
 * exclusivity group that anything else matched uses, so it can't change the
 * item problem). A config that hands one group to an order rule tries each
 * contested order rule of that group: they all leave the same item problem.
 * Either way one search serves them all, which with dozens of thresholds met
 * is the difference between one search and dozens.
 */
export function orderOptions(plan, config) {
  return config.group === null ? [-1, ...plan.freeOrders] : config.orders;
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
          c.unitsKey = c.use.map(([j, k]) => `${j}x${k}`).join(","); // for dominance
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
  const freeOrders = undominated(
    choiceOrders,
    choiceOrders.flatMap((x, i) => (contested(x) ? [] : [i])),
  );
  const orderGroups = new Map(); // group -> its contested order rules
  choiceOrders.forEach((x, i) => {
    if (!contested(x)) return;
    if (!orderGroups.has(x.rule.group)) orderGroups.set(x.rule.group, []);
    orderGroups.get(x.rule.group).push(i);
  });
  for (const [group, idxs] of orderGroups) orderGroups.set(group, undominated(choiceOrders, idxs));

  const { configs, capped } = enumerateConfigs(toggles, orderGroups);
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
    freeOrders,
    configs,
    truncated: truncated || capped,
  };
}

/**
 * Order rules scored on the same item solution: one that saves no more than a
 * better-ranked one can never win. With the better-ranked one the total is as
 * low or lower; on equal totals it is an application at a better rank, or, if
 * neither has anything left to take, the better-ranked choice. Indexes come
 * and go in rank order.
 */
function undominated(choiceOrders, idxs) {
  let best = 0;
  return idxs.filter((i) => {
    if (choiceOrders[i].discount <= best) return false;
    best = choiceOrders[i].discount;
    return true;
  });
}

// Configs: every feasible subset of the toggles, times "no group handed to an
// order rule, or one of the groups contested order rules are in". The order
// rules themselves are layered on by orderOptions.
function enumerateConfigs(toggles, orderGroups) {
  const groups = [...orderGroups.keys()].sort(compareIds);
  let usable = toggles.length;
  while (usable > 0 && (groups.length + 1) * 2 ** usable > MAX_CONFIGS) usable--;

  const configs = [];
  for (const group of [null, ...groups]) {
    for (let mask = 0; mask < 2 ** usable; mask++) {
      const on = toggles.map((_, i) => i < usable && (mask & (1 << i)) !== 0);
      const chosen = toggles.filter((_, i) => on[i]);
      // Two different group-only rules can't share a group.
      const taken = new Set(group === null ? [] : [group]);
      let ok = true;
      for (const x of chosen) {
        if (x.rule.group === null) continue;
        if (taken.has(x.rule.group)) ok = false;
        taken.add(x.rule.group);
      }
      if (ok) configs.push({ on, group, orders: group === null ? null : orderGroups.get(group), chosen });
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
  // Stackable order rules that are on. The non-stackable one is picked per solution.
  const stackOrders = [
    ...plan.fixedOrders,
    ...config.chosen.filter((x) => x.rule.level === "order" && x.rule.stackable),
  ].sort(byRank);

  const stSum = new Array(m).fill(0);
  for (const st of stack) for (let j = 0; j < m; j++) stSum[j] += st.perSku[j];
  const stOnly = stSum.map((v, j) => Math.min(v, table.skus[j].unitPrice));

  // Groups held by group-only rules: no item candidate of those groups takes part.
  const blocked = new Map();
  for (const x of config.chosen) if (x.rule.group !== null) blocked.set(x.rule.group, x.rule.id);

  let cands = [];
  for (const c of plan.itemCands) {
    if (c.rule.group !== null && (blocked.has(c.rule.group) || c.rule.group === config.group)) continue;
    let value = 0;
    c.use.forEach(([j], k) => {
      const price = table.skus[j].unitPrice;
      for (const share of c.shares[k]) value += Math.min(price, share + stSum[j]) - stOnly[j];
    });
    if (value > 0) {
      cands.push({
        id: c.id,
        rank: c.rule.rank,
        rule: c.rule.id,
        group: c.rule.group,
        use: c.use,
        unitsKey: c.unitsKey,
        size: c.size,
        value,
      });
    }
  }
  const full = cands; // before dominance, for the exhaustive reference in tests
  cands = dropDominated(cands);

  return {
    config,
    stack,
    stackOrders,
    stSum,
    stOnly,
    base: sum(table.skus.map((s, j) => s.qty * stOnly[j])),
    full,
    search: { counts: table.skus.map((s) => s.qty), cands, blocked },
  };
}

/**
 * A group only constrains the search if two different rules among the
 * candidates use it; otherwise it's dropped. Then, among candidates that use
 * exactly the same units and have no group, only the best one can ever be in
 * an optimal solution: swapping any other for it keeps every unit and group
 * free and gives a larger value, or the same value with a better-ranked rule.
 * So the rest go. On a typical cart this removes most per-unit candidates,
 * since several percent/fixed rules usually target the same sku.
 */
function dropDominated(cands) {
  const rulesInGroup = new Map();
  for (const c of cands) {
    if (c.group === null) continue;
    if (!rulesInGroup.has(c.group)) rulesInGroup.set(c.group, new Set());
    rulesInGroup.get(c.group).add(c.rule);
  }
  const best = new Map();
  const out = [];
  for (const c of cands) {
    const group = c.group !== null && rulesInGroup.get(c.group).size > 1 ? c.group : null;
    const cand = group === c.group ? c : { ...c, group };
    if (group !== null) {
      out.push(cand);
      continue;
    }
    const key = cand.unitsKey;
    const prev = best.get(key);
    if (prev === undefined || cand.value > prev.value || (cand.value === prev.value && cand.rank < prev.rank)) {
      best.set(key, cand);
    }
  }
  return [...out, ...best.values()].sort((a, b) => a.id - b.id);
}

/**
 * The item part of a config's answer, scored once per config. The order-level
 * rules are layered on per option by `solution`, which then costs only
 * O(order rules) instead of a pass over every candidate.
 */
export function scoreItems(plan, problem, value, mult) {
  const counts = new Map();
  const bump = (rank, k) => counts.set(rank, (counts.get(rank) ?? 0) + k);
  for (const [id, k] of mult) bump(plan.itemCands[id].rule.rank, k);
  for (const x of problem.stack) bump(x.rule.rank, 1);
  return {
    problem,
    mult,
    itemSaving: problem.base + value,
    perRank: [...counts].sort((a, b) => a[0] - b[0]), // [rank, applications], by rank
    toggleRanks: plan.toggles.flatMap((x, i) => (problem.config.on[i] ? [x.rule.rank] : [])),
    multKey: plan.itemCands.map((c) => mult.get(c.id) ?? 0),
  };
}

/**
 * Scores one candidate answer: a config's scored item solution plus a choice
 * of non-stackable order rule (index into plan.choiceOrders, -1 for none).
 */
export function solution(plan, items, order) {
  const { problem, itemSaving } = items;
  const orders = order >= 0 ? [...problem.stackOrders, plan.choiceOrders[order]].sort(byRank) : problem.stackOrders;

  // Order-level rules in rank order, each limited to what is still left. One
  // that saves nothing doesn't count as an application.
  let room = plan.table.gross - itemSaving;
  const orderRanks = [];
  for (const o of orders) {
    const d = Math.min(o.discount, room);
    room -= d;
    if (d > 0) orderRanks.push(o.rule.rank);
  }

  return {
    problem,
    mult: items.mult,
    orders,
    total: room,
    itemSaving,
    perRank: orderRanks.length === 0 ? items.perRank : mergeRanks(items.perRank, orderRanks),
    choiceRanks: order >= 0 ? insertSorted(items.toggleRanks, plan.choiceOrders[order].rule.rank) : items.toggleRanks,
    multKey: items.multKey,
  };
}

// Order rules and item rules are different rules, so their ranks never collide.
function mergeRanks(pairs, ranks) {
  const out = [];
  let i = 0;
  for (const r of ranks) {
    while (i < pairs.length && pairs[i][0] < r) out.push(pairs[i++]);
    out.push([r, 1]);
  }
  while (i < pairs.length) out.push(pairs[i++]);
  return out;
}

function insertSorted(list, x) {
  const at = list.findIndex((v) => v > x);
  return at < 0 ? [...list, x] : [...list.slice(0, at), x, ...list.slice(at)];
}

/**
 * Negative if `a` is the better solution. It's an explicit order, not an
 * accident of search order, so it keeps holding when the pruning changes:
 *
 *  1. lower total;
 *  2. if both totals are zero (an order discount covers whatever is left),
 *     the larger item saving: the order discount is then needed least;
 *  3. the applied-rule lists: more applications of better-ranked rules;
 *  4. fewer group-only choices (don't hold a group for a rule that adds
 *     nothing), then better-ranked ones;
 *  5. the multiplicity vector, larger first.
 *
 * Within one config, 1-2 reduce to "largest item saving", so each config's
 * search is a plain maximisation that splits cleanly into components.
 */
export function compareSolutions(a, b) {
  if (a.total !== b.total) return a.total - b.total;
  if (a.total === 0 && a.itemSaving !== b.itemSaving) return b.itemSaving - a.itemSaving;

  const pa = a.perRank;
  const pb = b.perRank;
  let i = 0;
  let j = 0;
  while (i < pa.length || j < pb.length) {
    const ra = i < pa.length ? pa[i][0] : Infinity;
    const rb = j < pb.length ? pb[j][0] : Infinity;
    const r = Math.min(ra, rb);
    const ca = ra === r ? pa[i++][1] : 0;
    const cb = rb === r ? pb[j++][1] : 0;
    if (ca !== cb) return cb - ca;
  }

  const ka = a.choiceRanks;
  const kb = b.choiceRanks;
  if (ka.length !== kb.length) return ka.length - kb.length;
  for (let k = 0; k < ka.length; k++) if (ka[k] !== kb[k]) return ka[k] - kb[k];

  for (let k = 0; k < a.multKey.length; k++) if (a.multKey[k] !== b.multKey[k]) return b.multKey[k] - a.multKey[k];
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
  for (const o of best.orders) {
    const d = Math.min(o.discount, room);
    room -= d;
    orderTotal += d;
    if (d > 0) entry(o.rule).saving += d; // a rule with nothing left to take isn't applied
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
