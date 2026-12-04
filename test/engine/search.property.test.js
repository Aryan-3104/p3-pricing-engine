import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compileRuleSet } from "../../src/engine/compile.js";
import { compareSolutions, configProblem, finalize, prepare, priceCart, scoreItems, solution } from "../../src/engine/price.js";

// Every combination of group-only choices: each toggle on or off, times no
// order rule or any one of them, contested or not, dominated or not. No
// shortcuts, so it also checks the engine's config enumeration, its grouping
// of order rules and its order-rule pruning.
function allConfigs(plan) {
  const configs = [];
  for (let order = -1; order < plan.choiceOrders.length; order++) {
    const group = order >= 0 ? plan.choiceOrders[order].rule.group : null;
    for (let mask = 0; mask < 2 ** plan.toggles.length; mask++) {
      const on = plan.toggles.map((_, i) => (mask & (1 << i)) !== 0);
      const chosen = plan.toggles.filter((_, i) => on[i]);
      const groups = [...chosen.map((x) => x.rule.group), group].filter((g) => g !== null);
      if (new Set(groups).size === groups.length) configs.push({ on, order, group, chosen });
    }
  }
  return configs;
}

// Exhaustive reference: every config, every multiplicity of every candidate
// (dominated ones included). Uses the same candidates and the same comparator
// as the engine, so it checks the search itself: bound, pruning, memo,
// components, dominance, config handling, ties. Golden carts check the arithmetic.
function bruteForce(rs, cart, context) {
  const plan = prepare(rs, cart, context);
  let best = null;
  for (const config of allConfigs(plan)) {
    const problem = configProblem(plan, config);
    const { counts, blocked } = problem.search;
    const cands = problem.full; // every candidate, dominated ones included
    const left = counts.slice();
    const owner = new Map(blocked);
    const mult = new Map();

    const fits = (c) =>
      c.use.every(([j, k]) => left[j] >= k) &&
      (c.group === null || !owner.has(c.group) || owner.get(c.group) === c.rule);

    const rec = (i, value) => {
      if (i === cands.length) {
        const sol = solution(plan, scoreItems(plan, problem, value, new Map(mult)), config.order);
        if (best === null || compareSolutions(sol, best) < 0) best = sol;
        return;
      }
      const c = cands[i];
      rec(i + 1, value);
      const hadOwner = c.group !== null && owner.has(c.group);
      let k = 0;
      while (fits(c)) {
        for (const [j, n] of c.use) left[j] -= n;
        if (c.group !== null) owner.set(c.group, c.rule);
        k++;
        mult.set(c.id, k);
        rec(i + 1, value + k * c.value);
      }
      for (const [j, n] of c.use) left[j] += n * k;
      if (c.group !== null && !hadOwner) owner.delete(c.group);
      mult.delete(c.id);
    };
    rec(0, 0);
  }
  return finalize(plan, best, { nodes: 0, exhausted: false });
}

const SKUS = ["a", "b", "c"];
const STACKABLE = new Set(["percent_off", "fixed_off", "order_threshold"]);

// Random small instances. `v` picks the value sets: "varied" spreads prices
// and savings out; "ties" uses very few distinct amounts so that different
// solutions often have the same total and the tie-break actually decides.
function instanceArb(v) {
  const target = fc.oneof(
    fc.constantFrom(...SKUS).map((sku) => ({ sku })),
    fc.constantFrom("x", "y").map((category) => ({ category })),
  );
  const benefit = fc.oneof(
    fc.record({ type: fc.constant("percent_off"), target, percent: fc.constantFrom(...v.percents) }),
    fc.record({ type: fc.constant("fixed_off"), target, amount: fc.constantFrom(...v.amounts) }),
    fc.record({ type: fc.constant("buy_x_get_y"), target, buy: fc.integer({ min: 1, max: 2 }), get: fc.integer({ min: 1, max: 2 }) }),
    fc.record({
      type: fc.constant("bundle_price"),
      items: fc.uniqueArray(fc.record({ sku: fc.constantFrom(...SKUS), qty: fc.integer({ min: 1, max: 2 }) }), {
        minLength: 1,
        maxLength: 3,
        selector: (i) => i.sku,
      }),
      price: fc.constantFrom(...v.bundlePrices),
    }),
    fc.record({
      type: fc.constant("order_threshold"),
      minSubtotal: fc.constantFrom(0, 300, 1000, 4000),
      amount: fc.constantFrom(...v.orderAmounts),
    }),
    fc.record({ type: fc.constant("order_threshold"), minSubtotal: fc.constantFrom(0, 1000), percent: fc.constantFrom(5, 20) }),
  );
  const rule = fc
    .record({
      benefit,
      wrapper: fc.constantFrom("none", "none", "none", "nth", "once"),
      stackable: fc.boolean(),
      group: fc.constantFrom(undefined, undefined, "g1", "g2"),
      priority: fc.integer({ min: 0, max: 2 }),
    })
    .map(({ benefit: b, wrapper, stackable, group, priority }) => {
      const common = { priority, stackable: stackable && STACKABLE.has(b.type), ...(group ? { exclusivityGroup: group } : {}) };
      if (wrapper === "nth") return { ...common, type: "nth_visit_in_month", nth: 2, benefit: b };
      if (wrapper === "once") return { ...common, type: "once_per_customer_per_30_days", benefit: b };
      return { ...common, ...b };
    });
  return fc.record({
    rules: fc.array(rule, { minLength: 1, maxLength: v.maxRules }),
    lines: fc.uniqueArray(
      fc.record({
        sku: fc.constantFrom(...SKUS),
        category: fc.constantFrom("x", "y"),
        unitPrice: fc.constantFrom(...v.prices),
        qty: fc.integer({ min: 1, max: 3 }),
      }),
      { minLength: 1, maxLength: 3, selector: (l) => l.sku },
    ),
    context: fc.record({ customerId: fc.constantFrom(undefined, "c1"), visitNumberThisMonth: fc.constantFrom(undefined, 1, 2) }),
  });
}

const varied = instanceArb({
  prices: [100, 250, 400, 1000, 1500],
  percents: [10, 25, 50, 100],
  amounts: [50, 150, 300, 2000],
  bundlePrices: [0, 150, 700, 1200, 2600],
  orderAmounts: [100, 400, 1500],
  maxRules: 5,
});
const ties = instanceArb({
  prices: [100, 200],
  percents: [50, 100],
  amounts: [50, 100],
  bundlePrices: [0, 100, 200, 300],
  orderAmounts: [100, 200, 5000], // 5000 saturates: order rules then tie at a zero total
  maxRules: 6,
});

const build = ({ rules, lines, context }) => ({
  rs: compileRuleSet(1, { rules: rules.map((r, i) => ({ id: `r${i}`, ...r })) }),
  cart: { lines },
  ctx: Object.fromEntries(Object.entries(context).filter(([, val]) => val !== undefined)),
});
const withoutNodes = (r) => ({ ...r, trace: { ...r.trace, nodes: 0 } });

describe("search", () => {
  it.each([
    ["varied amounts", varied, 400],
    ["tie-heavy amounts", ties, 600],
  ])("property (%s): branch and bound returns exactly the exhaustive optimum, tie-breaks included", (_, arb, numRuns) => {
    fc.assert(
      fc.property(arb, (inst) => {
        const { rs, cart, ctx } = build(inst);
        const engine = priceCart(rs, cart, ctx);
        expect(engine.trace.budgetExhausted).toBe(false);
        expect(withoutNodes(engine)).toEqual(withoutNodes(bruteForce(rs, cart, ctx)));
      }),
      { numRuns },
    );
  });

  it("property: money invariants hold on every result", () => {
    fc.assert(
      fc.property(fc.oneof(varied, ties), (inst) => {
        const { rs, cart, ctx } = build(inst);
        const r = priceCart(rs, cart, ctx);

        expect(r.lines.reduce((s, l) => s + l.net, 0)).toBe(r.total);
        expect(r.total).toBe(r.subtotal - r.itemDiscount - r.orderDiscount);
        expect(r.lines.reduce((s, l) => s + l.orderShare, 0)).toBe(r.orderDiscount);
        expect(r.trace.applied.reduce((s, a) => s + a.saving, 0)).toBe(r.itemDiscount + r.orderDiscount);
        for (const l of r.lines) {
          expect(l.itemDiscount).toBeGreaterThanOrEqual(0);
          expect(l.orderShare).toBeGreaterThanOrEqual(0);
          expect(l.net).toBeGreaterThanOrEqual(0);
          expect(l.net).toBeLessThanOrEqual(l.gross);
        }
      }),
      { numRuns: 400 },
    );
  });
});
