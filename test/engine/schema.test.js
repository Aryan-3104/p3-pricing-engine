import { describe, expect, it } from "vitest";
import { parseRuleSet, RuleSetError } from "../../src/engine/compile.js";
import { cartSchema, quoteRequestSchema } from "../../src/engine/schema.js";

const issues = (input) => {
  try {
    parseRuleSet(input);
    return [];
  } catch (e) {
    if (!(e instanceof RuleSetError)) throw e;
    return e.issues.map((i) => `${i.path}: ${i.message}`);
  }
};

describe("rule set schema", () => {
  it("accepts every rule type and fills defaults", () => {
    const rules = parseRuleSet({
      rules: [
        { id: "p", type: "percent_off", target: { sku: "shirt" }, percent: 20 },
        { id: "f", type: "fixed_off", target: { category: "caps" }, amount: 300, priority: 5 },
        { id: "b", type: "buy_x_get_y", target: { category: "socks" }, buy: 2, get: 1 },
        { id: "bp", type: "bundle_price", items: [{ sku: "shirt", qty: 2 }, { sku: "cap", qty: 1 }], price: 4000 },
        { id: "o", type: "order_threshold", minSubtotal: 3000, amount: 1000, stackable: true },
        { id: "o2", type: "order_threshold", minSubtotal: 5000, percent: 10 },
        {
          id: "n",
          type: "nth_visit_in_month",
          nth: 3,
          benefit: { type: "percent_off", target: { sku: "shirt" }, percent: 10 },
        },
        {
          id: "c",
          type: "once_per_customer_per_30_days",
          exclusivityGroup: "welcome",
          benefit: { type: "fixed_off", target: { sku: "cap" }, amount: 500 },
        },
      ],
    });
    expect(rules).toHaveLength(8);
    expect(rules[0]).toMatchObject({ priority: 0, stackable: false });
    expect(rules[1]).toMatchObject({ priority: 5 });
  });

  it("rejects unknown fields and types", () => {
    expect(issues({ rules: [{ id: "x", type: "percent_off", target: { sku: "a" }, percent: 10, extra: 1 }] })).not.toEqual([]);
    expect(issues({ rules: [{ id: "x", type: "half_price", target: { sku: "a" } }] })).not.toEqual([]);
    expect(
      issues({ rules: [{ id: "x", type: "percent_off", target: { sku: "a", category: "b" }, percent: 10 }] }),
    ).not.toEqual([]);
    expect(issues({ rules: "nope" })).not.toEqual([]);
  });

  it("rejects out-of-range numbers", () => {
    expect(issues({ rules: [{ id: "x", type: "percent_off", target: { sku: "a" }, percent: 0 }] })).not.toEqual([]);
    expect(issues({ rules: [{ id: "x", type: "percent_off", target: { sku: "a" }, percent: 101 }] })).not.toEqual([]);
    expect(issues({ rules: [{ id: "x", type: "fixed_off", target: { sku: "a" }, amount: 12.5 }] })).not.toEqual([]);
    expect(issues({ rules: [{ id: "x", type: "buy_x_get_y", target: { sku: "a" }, buy: 6, get: 5 }] })).toEqual([
      "rules.0: buy + get must be at most 10",
    ]);
  });

  it("needs exactly one of amount or percent on order_threshold", () => {
    expect(issues({ rules: [{ id: "x", type: "order_threshold", minSubtotal: 1 }] })).toHaveLength(1);
    expect(issues({ rules: [{ id: "x", type: "order_threshold", minSubtotal: 1, amount: 5, percent: 5 }] })).toHaveLength(1);
    expect(
      issues({
        rules: [{ id: "x", type: "nth_visit_in_month", nth: 2, benefit: { type: "order_threshold", minSubtotal: 1 } }],
      }),
    ).toEqual(["rules.0.benefit: order_threshold needs exactly one of amount or percent"]);
  });

  it("only allows stackable on percent_off, fixed_off and order_threshold", () => {
    expect(
      issues({ rules: [{ id: "x", type: "buy_x_get_y", target: { sku: "a" }, buy: 1, get: 1, stackable: true }] }),
    ).toEqual(["rules.0.stackable: stackable is only supported for percent_off, fixed_off and order_threshold"]);
    expect(
      issues({
        rules: [
          {
            id: "x",
            type: "once_per_customer_per_30_days",
            stackable: true,
            benefit: { type: "percent_off", target: { sku: "a" }, percent: 5 },
          },
        ],
      }),
    ).toEqual([]);
  });

  it("rejects duplicate rule ids and duplicate bundle skus", () => {
    expect(
      issues({
        rules: [
          { id: "x", type: "percent_off", target: { sku: "a" }, percent: 10 },
          { id: "x", type: "percent_off", target: { sku: "b" }, percent: 10 },
        ],
      }),
    ).toEqual(["rules.1.id: duplicate rule id x"]);
    expect(
      issues({
        rules: [{ id: "x", type: "bundle_price", items: [{ sku: "a", qty: 1 }, { sku: "a", qty: 1 }], price: 1 }],
      }),
    ).toEqual(["rules.0.items: bundle items must have distinct skus"]);
  });
});

describe("cart schema", () => {
  it("accepts a normal cart and defaults the context", () => {
    const req = quoteRequestSchema.parse({ cart: { lines: [{ sku: "a", category: "c", unitPrice: 100, qty: 2 }] } });
    expect(req.context).toEqual({});
  });

  it("rejects duplicate skus, fractional money and oversized quantities", () => {
    const line = { sku: "a", category: "c", unitPrice: 100, qty: 1 };
    expect(cartSchema.safeParse({ lines: [line, line] }).success).toBe(false);
    expect(cartSchema.safeParse({ lines: [{ ...line, unitPrice: 9.99 }] }).success).toBe(false);
    expect(cartSchema.safeParse({ lines: [{ ...line, qty: 21 }] }).success).toBe(false);
    expect(cartSchema.safeParse({ lines: [] }).success).toBe(false);
  });
});
