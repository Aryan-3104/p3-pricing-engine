import { describe, expect, it } from "vitest";
import { compileRuleSet, relevantRules, RuleSetError } from "../../src/engine/compile.js";

const doc = {
  rules: [
    { id: "b-low", type: "percent_off", target: { sku: "shirt" }, percent: 10, priority: 1 },
    { id: "a-low", type: "fixed_off", target: { category: "hats" }, amount: 100, priority: 1 },
    { id: "z-high", type: "bundle_price", items: [{ sku: "shirt", qty: 1 }, { sku: "cap", qty: 1 }], price: 2500, priority: 9 },
    { id: "order", type: "order_threshold", minSubtotal: 1000, amount: 100 },
    {
      id: "loyal",
      type: "once_per_customer_per_30_days",
      exclusivityGroup: "welcome",
      benefit: { type: "percent_off", target: { category: "hats" }, percent: 50 },
    },
    {
      id: "third",
      type: "nth_visit_in_month",
      nth: 3,
      benefit: { type: "fixed_off", target: { sku: "socks" }, amount: 50 },
    },
  ],
};

describe("compileRuleSet", () => {
  const rs = compileRuleSet(7, doc);

  it("orders rules by priority desc, then id asc", () => {
    expect(rs.rules.map((r) => r.id)).toEqual(["z-high", "a-low", "b-low", "loyal", "order", "third"]);
    expect(rs.rules.map((r) => r.rank)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(rs.version).toBe(7);
  });

  it("unwraps eligibility wrappers into a condition plus the inner benefit", () => {
    const loyal = rs.byId.get("loyal");
    expect(loyal.condition).toEqual({ kind: "once_per_30_days" });
    expect(loyal.limited).toBe(true);
    expect(loyal.group).toBe("welcome");
    expect(loyal.benefit).toEqual({ type: "percent_off", target: { category: "hats" }, percent: 50 });

    const third = rs.byId.get("third");
    expect(third.condition).toEqual({ kind: "nth_visit", nth: 3 });
    expect(third.limited).toBe(false);
  });

  it("indexes rules by sku, category and order level", () => {
    expect(rs.bySku.get("shirt").map((r) => r.id)).toEqual(["z-high", "b-low"]);
    expect(rs.bySku.get("cap").map((r) => r.id)).toEqual(["z-high"]);
    expect(rs.byCategory.get("hats").map((r) => r.id)).toEqual(["a-low", "loyal"]);
    expect(rs.orderLevel.map((r) => r.id)).toEqual(["order"]);
    expect(rs.byId.get("order").level).toBe("order");
  });

  it("returns only the rules a cart can reach, in rank order", () => {
    const cart = { lines: [{ sku: "cap", category: "hats", unitPrice: 1000, qty: 1 }] };
    expect(relevantRules(rs, cart).map((r) => r.id)).toEqual(["z-high", "a-low", "loyal", "order"]);
  });

  it("throws a RuleSetError with paths for invalid documents", () => {
    expect(() => compileRuleSet(1, { rules: [{ id: "x", type: "percent_off" }] })).toThrow(RuleSetError);
    try {
      compileRuleSet(1, { rules: [{ id: "x", type: "percent_off", target: { sku: "a" }, percent: 500 }] });
    } catch (e) {
      expect(e.issues[0].path).toBe("rules.0.percent");
    }
  });
});
