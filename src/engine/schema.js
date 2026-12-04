import { z } from "zod";

// All money is an integer number of minor units (paise, cents). Never floats.
// 10^10 minor units per unit price keeps every product we form (price * qty,
// price * percent, saving * units) far below 2^53.
export const MAX_UNIT_PRICE = 10_000_000_000;
export const MAX_LINES = 30;
export const MAX_QTY = 20;
export const MAX_RULES = 2000;

const ruleId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.:-]+$/, "use letters, digits and _ . : -");
const sku = z.string().min(1).max(64);
const category = z.string().min(1).max(64);
const money = z.number().int().min(0).max(MAX_UNIT_PRICE);
const positiveMoney = z.number().int().min(1).max(MAX_UNIT_PRICE);
const percent = z.number().int().min(1).max(100);

export const targetSchema = z.union([z.strictObject({ sku }), z.strictObject({ category })]);

// Benefit shapes: what a rule does once it is eligible.
const percentOff = {
  type: z.literal("percent_off"),
  target: targetSchema,
  percent,
};
const fixedOff = {
  type: z.literal("fixed_off"),
  target: targetSchema,
  amount: positiveMoney,
};
const buyXGetY = {
  type: z.literal("buy_x_get_y"),
  target: targetSchema,
  buy: z.number().int().min(1).max(9),
  get: z.number().int().min(1).max(9),
};
const bundlePrice = {
  type: z.literal("bundle_price"),
  items: z
    .array(z.strictObject({ sku, qty: z.number().int().min(1).max(MAX_QTY) }))
    .min(1)
    .max(10),
  price: money,
};
const orderThreshold = {
  type: z.literal("order_threshold"),
  minSubtotal: money,
  amount: positiveMoney.optional(),
  percent: percent.optional(),
};

export const benefitSchema = z.discriminatedUnion("type", [
  z.strictObject(percentOff),
  z.strictObject(fixedOff),
  z.strictObject(buyXGetY),
  z.strictObject(bundlePrice),
  z.strictObject(orderThreshold),
]);

const common = {
  id: ruleId,
  priority: z.number().int().min(-1_000_000).max(1_000_000).default(0),
  stackable: z.boolean().default(false),
  exclusivityGroup: z.string().min(1).max(64).optional(),
  description: z.string().max(200).optional(),
};

const STACKABLE_TYPES = new Set(["percent_off", "fixed_off", "order_threshold"]);

export const ruleSchema = z
  .discriminatedUnion("type", [
    z.strictObject({ ...common, ...percentOff }),
    z.strictObject({ ...common, ...fixedOff }),
    z.strictObject({ ...common, ...buyXGetY }),
    z.strictObject({ ...common, ...bundlePrice }),
    z.strictObject({ ...common, ...orderThreshold }),
    // Eligibility wrappers around an inner benefit [A3].
    z.strictObject({
      ...common,
      type: z.literal("nth_visit_in_month"),
      nth: z.number().int().min(1).max(31),
      benefit: benefitSchema,
    }),
    z.strictObject({
      ...common,
      type: z.literal("once_per_customer_per_30_days"),
      benefit: benefitSchema,
    }),
  ])
  .superRefine((rule, ctx) => {
    const wrapped = rule.type === "nth_visit_in_month" || rule.type === "once_per_customer_per_30_days";
    const b = wrapped ? rule.benefit : rule;
    const at = wrapped ? ["benefit"] : [];

    if (b.type === "order_threshold" && (b.amount === undefined) === (b.percent === undefined)) {
      ctx.addIssue({ code: "custom", path: at, message: "order_threshold needs exactly one of amount or percent" });
    }
    if (b.type === "bundle_price") {
      const skus = b.items.map((i) => i.sku);
      if (new Set(skus).size !== skus.length) {
        ctx.addIssue({ code: "custom", path: [...at, "items"], message: "bundle items must have distinct skus" });
      }
    }
    if (b.type === "buy_x_get_y" && b.buy + b.get > 10) {
      ctx.addIssue({ code: "custom", path: at, message: "buy + get must be at most 10" });
    }
    if (rule.stackable && !STACKABLE_TYPES.has(b.type)) {
      ctx.addIssue({
        code: "custom",
        path: ["stackable"],
        message: "stackable is only supported for percent_off, fixed_off and order_threshold",
      });
    }
  });

export const ruleSetSchema = z
  .strictObject({ rules: z.array(ruleSchema).max(MAX_RULES) })
  .superRefine((rs, ctx) => {
    const seen = new Set();
    rs.rules.forEach((r, i) => {
      if (seen.has(r.id)) ctx.addIssue({ code: "custom", path: ["rules", i, "id"], message: `duplicate rule id ${r.id}` });
      seen.add(r.id);
    });
  });

export const cartLineSchema = z.strictObject({
  sku,
  category,
  unitPrice: money,
  qty: z.number().int().min(1).max(MAX_QTY),
});

// One line per sku [A1]: units of a sku are interchangeable, so the client sends a quantity.
export const cartSchema = z
  .strictObject({ lines: z.array(cartLineSchema).min(1).max(MAX_LINES) })
  .superRefine((cart, ctx) => {
    const seen = new Set();
    cart.lines.forEach((l, i) => {
      if (seen.has(l.sku)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "sku"],
          message: `duplicate sku ${l.sku}; send one line with a quantity`,
        });
      }
      seen.add(l.sku);
    });
  });

export const contextSchema = z.strictObject({
  customerId: z.string().min(1).max(64).optional(),
  visitNumberThisMonth: z.number().int().min(1).max(1000).optional(),
});

export const quoteRequestSchema = z.strictObject({
  cart: cartSchema,
  context: contextSchema.default({}),
});
