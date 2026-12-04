import { ruleSetSchema } from "./schema.js";

/**
 * @typedef {{ kind: "always" } | { kind: "nth_visit", nth: number } | { kind: "once_per_30_days" }} Condition
 *
 * @typedef {object} CompiledRule
 * @property {string} id
 * @property {number} rank       position in (priority desc, id asc) order; 0 is the most preferred
 * @property {number} priority
 * @property {boolean} stackable
 * @property {string | null} group exclusivity group
 * @property {Condition} condition
 * @property {object} benefit     the benefit itself; for wrapper rules, the inner benefit
 * @property {"item" | "order"} level
 * @property {boolean} limited    once_per_customer_per_30_days: needs a claim at redemption
 *
 * @typedef {object} CompiledRuleSet
 * @property {number} version
 * @property {CompiledRule[]} rules  in rank order
 * @property {Map<string, CompiledRule>} byId
 * @property {Map<string, CompiledRule[]>} bySku
 * @property {Map<string, CompiledRule[]>} byCategory
 * @property {CompiledRule[]} orderLevel
 */

export class RuleSetError extends Error {
  /** @param {{ path: string, message: string }[]} issues */
  constructor(issues) {
    super(`invalid rule set: ${issues.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; ")}`);
    this.name = "RuleSetError";
    this.issues = issues;
  }
}

/** Plain code-unit comparison: locale independent, so ordering is the same everywhere. */
export function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Validates a rule set document ({ rules: [...] }) and returns the parsed rules. */
export function parseRuleSet(input) {
  const parsed = ruleSetSchema.safeParse(input);
  if (!parsed.success) {
    throw new RuleSetError(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  return parsed.data.rules;
}

function benefitOf(r) {
  switch (r.type) {
    case "nth_visit_in_month":
    case "once_per_customer_per_30_days":
      return r.benefit;
    case "percent_off":
      return { type: r.type, target: r.target, percent: r.percent };
    case "fixed_off":
      return { type: r.type, target: r.target, amount: r.amount };
    case "buy_x_get_y":
      return { type: r.type, target: r.target, buy: r.buy, get: r.get };
    case "bundle_price":
      return { type: r.type, items: r.items, price: r.price };
    case "order_threshold":
      return r.amount !== undefined
        ? { type: r.type, minSubtotal: r.minSubtotal, amount: r.amount }
        : { type: r.type, minSubtotal: r.minSubtotal, percent: r.percent };
    default:
      throw new Error(`unknown rule type ${r.type}`);
  }
}

function conditionOf(r) {
  if (r.type === "nth_visit_in_month") return { kind: "nth_visit", nth: r.nth };
  if (r.type === "once_per_customer_per_30_days") return { kind: "once_per_30_days" };
  return { kind: "always" };
}

/**
 * Compile once per version per replica: validate, rank, and index by sku and
 * category so a cart only looks at the rules it can actually reach.
 *
 * @param {number} version
 * @param {unknown} input  a rule set document: { rules: [...] }
 * @returns {CompiledRuleSet}
 */
export function compileRuleSet(version, input) {
  const rules = parseRuleSet(input);
  const sorted = [...rules].sort((a, b) => b.priority - a.priority || compareIds(a.id, b.id));

  const compiled = sorted.map((r, rank) => {
    const benefit = benefitOf(r);
    const condition = conditionOf(r);
    return Object.freeze({
      id: r.id,
      rank,
      priority: r.priority,
      stackable: r.stackable,
      group: r.exclusivityGroup ?? null,
      condition,
      benefit,
      level: benefit.type === "order_threshold" ? "order" : "item",
      limited: condition.kind === "once_per_30_days",
    });
  });

  const bySku = new Map();
  const byCategory = new Map();
  const orderLevel = [];
  const add = (map, key, rule) => {
    const list = map.get(key);
    if (list) list.push(rule);
    else map.set(key, [rule]);
  };

  for (const r of compiled) {
    const b = r.benefit;
    if (b.type === "order_threshold") orderLevel.push(r);
    else if (b.type === "bundle_price") for (const item of b.items) add(bySku, item.sku, r);
    else if ("sku" in b.target) add(bySku, b.target.sku, r);
    else add(byCategory, b.target.category, r);
  }

  return {
    version,
    rules: compiled,
    byId: new Map(compiled.map((r) => [r.id, r])),
    bySku,
    byCategory,
    orderLevel,
  };
}

/**
 * Rules reachable from the cart's skus and categories, plus order-level rules, in rank order.
 * With 500 active rules this is usually a handful.
 */
export function relevantRules(rs, cart) {
  const seen = new Set();
  for (const line of cart.lines) {
    for (const r of rs.bySku.get(line.sku) ?? []) seen.add(r);
    for (const r of rs.byCategory.get(line.category) ?? []) seen.add(r);
  }
  for (const r of rs.orderLevel) seen.add(r);
  return [...seen].sort((a, b) => a.rank - b.rank);
}
