import { describe, expect, it } from "vitest";
import { compileRuleSet } from "../../src/engine/compile.js";
import { prepare, priceCart } from "../../src/engine/price.js";

const line = (sku, category, unitPrice, qty = 1) => ({ sku, category, unitPrice, qty });

describe("priceCart", () => {
  const shirtsAndCap = compileRuleSet(1, {
    rules: [
      { id: "BUNDLE-2SHIRT-CAP", type: "bundle_price", items: [{ sku: "shirt", qty: 2 }, { sku: "cap", qty: 1 }], price: 4000 },
      { id: "SHIRT-20", type: "percent_off", target: { sku: "shirt" }, percent: 20 },
      { id: "CAP-800", type: "fixed_off", target: { sku: "cap" }, amount: 800 },
    ],
  });
  const cart = { lines: [line("shirt", "apparel", 2000, 2), line("cap", "accessories", 1000)] };

  it("beats a largest-saving-first greedy on the shirts-and-cap cart (4000 vs 3400)", () => {
    // Greedy: repeatedly take the single biggest saving that still fits.
    const plan = prepare(shirtsAndCap, cart, {});
    const left = new Map(plan.table.skus.map((s) => [s.idx, s.qty]));
    let saving = 0;
    for (const c of [...plan.itemCands].sort((a, b) => b.saving - a.saving)) {
      while (c.use.every(([j, k]) => left.get(j) >= k)) {
        for (const [j, k] of c.use) left.set(j, left.get(j) - k);
        saving += c.saving;
      }
    }
    expect(plan.table.gross - saving).toBe(4000);
    expect(priceCart(shirtsAndCap, cart, {}).total).toBe(3400);
  });

  it("is deterministic and independent of line order (except for line output order)", () => {
    const a = priceCart(shirtsAndCap, cart, {});
    const b = priceCart(shirtsAndCap, cart, {});
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));

    const reversed = priceCart(shirtsAndCap, { lines: [...cart.lines].reverse() }, {});
    expect(reversed.total).toBe(a.total);
    expect(reversed.trace).toEqual(a.trace);
    expect(reversed.lines.map((l) => l.sku)).toEqual(["cap", "shirt"]);
  });

  it("refunds a returned line's net amount", () => {
    const rs = compileRuleSet(1, { rules: [{ id: "SAVE-1000", type: "order_threshold", minSubtotal: 3000, amount: 1000 }] });
    const r = priceCart(rs, { lines: [line("lamp", "home", 1000), line("rug", "home", 1000), line("vase", "home", 1000)] }, {});
    const vase = r.lines.find((l) => l.sku === "vase");
    expect(vase.gross - vase.orderShare).toBe(666);
    expect(vase.net).toBe(666);
  });

  it("treats excluded rules as limit_reached and reprices without them", () => {
    const rs = compileRuleSet(4, {
      rules: [
        { id: "WELCOME", type: "once_per_customer_per_30_days", benefit: { type: "fixed_off", target: { sku: "latte" }, amount: 150 } },
        { id: "LATTE-50", type: "fixed_off", target: { sku: "latte" }, amount: 50 },
      ],
    });
    const c = { lines: [line("latte", "coffee", 400)] };
    expect(priceCart(rs, c, { customerId: "u1" }).total).toBe(250);

    const denied = priceCart(rs, c, { customerId: "u1" }, { exclude: ["WELCOME"] });
    expect(denied.total).toBe(350);
    expect(denied.trace.rejected).toEqual([{ rule: "WELCOME", reason: "limit_reached" }]);
    expect(denied.trace.applied.map((a) => a.rule)).toEqual(["LATTE-50"]);
  });

  it("never lets an order discount push the total below zero", () => {
    const rs = compileRuleSet(1, {
      rules: [
        { id: "HALF", type: "percent_off", target: { category: "x" }, percent: 90 },
        { id: "BIG-ORDER", type: "order_threshold", minSubtotal: 0, amount: 5000 },
      ],
    });
    const r = priceCart(rs, { lines: [line("a", "x", 1000, 2), line("b", "x", 500)] }, {});
    expect(r.total).toBe(0);
    expect(r.lines.every((l) => l.net === 0)).toBe(true);
    expect(r.orderDiscount).toBe(250); // only what was left after item discounts
  });

  it("still explores exact ties when the per-unit bound is fractional", () => {
    // The bundle saves 100 over 3 units (33.3 per unit) and ties the single 100 off.
    // The greedy seed takes FIXED first; the bundle only wins if the bound rounds up.
    const rs = compileRuleSet(1, {
      rules: [
        { id: "X-BUNDLE", type: "bundle_price", items: [{ sku: "a", qty: 1 }, { sku: "b", qty: 1 }, { sku: "c", qty: 1 }], price: 200, priority: 1 },
        { id: "Y-FIXED", type: "fixed_off", target: { sku: "a" }, amount: 100 },
      ],
    });
    const r = priceCart(rs, { lines: [line("a", "x", 100), line("b", "x", 100), line("c", "x", 100)] }, {});
    expect(r.total).toBe(200);
    expect(r.trace.applied.map((a) => a.rule)).toEqual(["X-BUNDLE"]);
    expect(r.trace.rejected).toEqual([{ rule: "Y-FIXED", reason: "worse_total" }]);
  });

  it("at a zero total prefers the larger item saving, and drops an order rule with nothing left to take", () => {
    // Every choice ends at 0 because the voucher covers whatever is left. The
    // amended tie-break keeps the strongest item deal (BUNDLE, 100) rather than
    // the better-ranked HALF (10) plus 90 of voucher, and the voucher, which then
    // saves nothing, is not applied.
    const rs = compileRuleSet(1, {
      rules: [
        { id: "VOUCHER", type: "order_threshold", minSubtotal: 0, amount: 100, priority: 2 },
        { id: "HALF", type: "percent_off", target: { sku: "a" }, percent: 10, priority: 1 },
        { id: "BUNDLE", type: "bundle_price", items: [{ sku: "a", qty: 1 }], price: 0 },
      ],
    });
    const r = priceCart(rs, { lines: [line("a", "x", 100)] }, {});
    expect(r.total).toBe(0);
    expect(r.trace.applied).toEqual([{ rule: "BUNDLE", units: ["a#1"], saving: 100 }]);
    expect(r.trace.rejected).toEqual([
      { rule: "VOUCHER", reason: "worse_total" },
      { rule: "HALF", reason: "worse_total" },
    ]);
  });

  it("picks the better-ranked order rule when both would take the total to zero", () => {
    // 100 is left after the 90% item discount. Either order rule clears it, so the
    // totals tie at 0 and rank decides, even though BIG has the larger discount.
    const rs = compileRuleSet(1, {
      rules: [
        { id: "A-90", type: "percent_off", target: { sku: "a" }, percent: 90, priority: 5 },
        { id: "SMALL", type: "order_threshold", minSubtotal: 0, amount: 150, priority: 2 },
        { id: "BIG", type: "order_threshold", minSubtotal: 0, amount: 500, priority: 1 },
        { id: "TINY", type: "order_threshold", minSubtotal: 0, amount: 120, priority: 0 },
      ],
    });
    const r = priceCart(rs, { lines: [line("a", "x", 1000)] }, {});
    expect(r.total).toBe(0);
    expect(r.trace.applied.map((a) => [a.rule, a.saving])).toEqual([
      ["A-90", 900],
      ["SMALL", 100],
    ]);
    expect(r.trace.rejected).toEqual([
      { rule: "BIG", reason: "worse_total" },
      { rule: "TINY", reason: "worse_total" },
    ]);
  });

  it("only looks at rules the cart can reach", () => {
    const rs = compileRuleSet(1, {
      rules: [
        { id: "OTHER", type: "percent_off", target: { sku: "elsewhere" }, percent: 10 },
        { id: "MINE", type: "percent_off", target: { sku: "a" }, percent: 10 },
      ],
    });
    const r = priceCart(rs, { lines: [line("a", "x", 1000)] }, {});
    expect(r.trace.applied.map((a) => a.rule)).toEqual(["MINE"]);
    expect(r.trace.rejected).toEqual([]);
  });

  it("returns the best solution found and flags it when the node budget runs out", () => {
    const rules = [];
    for (let i = 0; i < 12; i++) {
      rules.push({ id: `P${i}`, type: "percent_off", target: { category: "x" }, percent: 5 + i, exclusivityGroup: `g${i % 4}` });
      rules.push({ id: `B${i}`, type: "buy_x_get_y", target: { category: "x" }, buy: 1 + (i % 3), get: 1, exclusivityGroup: `g${(i + 1) % 4}` });
    }
    const rs = compileRuleSet(1, { rules });
    const c = { lines: Array.from({ length: 6 }, (_, i) => line(`s${i}`, "x", 300 + 170 * i, 3)) };

    const full = priceCart(rs, c, {});
    const cut = priceCart(rs, c, {}, { nodeBudget: 25 });
    expect(cut.trace.budgetExhausted).toBe(true);
    expect(cut.trace.nodes).toBeLessThanOrEqual(25);
    expect(cut.total).toBeGreaterThanOrEqual(full.total);
    expect(cut.lines.reduce((s, l) => s + l.net, 0)).toBe(cut.total);
    // node budget, not a clock: an exhausted search still replays identically
    expect(JSON.stringify(priceCart(rs, c, {}, { nodeBudget: 25 }))).toBe(JSON.stringify(cut));
    expect(cut.trace.rejected.some((r) => r.reason === "budget_exhausted")).toBe(true);
  });

  it("falls back to price windows on a huge buy_x_get_y and flags the result as not proven optimal", () => {
    const rs = compileRuleSet(1, { rules: [{ id: "B3G1", type: "buy_x_get_y", target: { category: "c" }, buy: 3, get: 1 }] });
    // 16 skus x 2 units: 3620 multisets of 4, well past the cap.
    const lines = Array.from({ length: 16 }, (_, i) => line(`s${String(i).padStart(2, "0")}`, "c", 100 * (1 + ((i * 7) % 11)), 2));
    const r = priceCart(rs, { lines }, {});

    // For a single rule, sort-and-group is optimal: in descending price order every 4th unit is free.
    const prices = lines.flatMap((l) => new Array(l.qty).fill(l.unitPrice)).sort((a, b) => b - a);
    const free = prices.filter((_, i) => i % 4 === 3).reduce((s, p) => s + p, 0);
    expect(r.trace.budgetExhausted).toBe(true);
    expect(r.total).toBe(r.subtotal - free);
  });
});
