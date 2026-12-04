// Deterministic test data: a catalog, a rule set of any size, and carts.
// Seeded PRNG, so the benchmark and the load test see the same data every run.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rand, lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = (rand, list) => list[Math.floor(rand() * list.length)];
const chance = (rand, p) => rand() < p;

export function makeCatalog(rand, { skus = 200, categories = 20 } = {}) {
  const catalog = [];
  for (let i = 0; i < skus; i++) {
    catalog.push({
      sku: `SKU-${String(i).padStart(4, "0")}`,
      category: `cat-${String(i % categories).padStart(2, "0")}`,
      unitPrice: 100 * int(rand, 1, 200), // 100 .. 20000 minor units
    });
  }
  return catalog;
}

/** A rule set with a realistic mix of every rule type, groups, stackables and priorities. */
export function makeRules(rand, catalog, { count = 500, groups = 25, prefix = "R" } = {}) {
  const categories = [...new Set(catalog.map((c) => c.category))];
  const target = () => (chance(rand, 0.6) ? { sku: pick(rand, catalog).sku } : { category: pick(rand, categories) });

  const benefit = () => {
    const roll = rand();
    if (roll < 0.36) return { type: "percent_off", target: target(), percent: int(rand, 5, 50) };
    if (roll < 0.56) return { type: "fixed_off", target: target(), amount: 50 * int(rand, 1, 30) };
    if (roll < 0.71) return { type: "buy_x_get_y", target: target(), buy: int(rand, 1, 3), get: 1 };
    if (roll < 0.87) {
      const cat = pick(rand, categories);
      const inCat = catalog.filter((c) => c.category === cat);
      const n = Math.min(inCat.length, int(rand, 2, 3));
      const items = [];
      while (items.length < n) {
        const c = pick(rand, inCat);
        if (!items.some((i) => i.sku === c.sku)) items.push({ sku: c.sku, qty: int(rand, 1, 2) });
      }
      const gross = items.reduce((s, i) => s + catalog.find((c) => c.sku === i.sku).unitPrice * i.qty, 0);
      return { type: "bundle_price", items, price: Math.floor((gross * int(rand, 70, 90)) / 100) };
    }
    // "Spend X, save Y" with Y at most a quarter of X, or a few percent off.
    const minSubtotal = 1000 * int(rand, 2, 20);
    return chance(rand, 0.5)
      ? { type: "order_threshold", minSubtotal, amount: 50 * int(rand, 1, minSubtotal / 200) }
      : { type: "order_threshold", minSubtotal, percent: int(rand, 2, 10) };
  };

  const rules = [];
  for (let i = 0; i < count; i++) {
    const b = benefit();
    const rule = { id: `${prefix}-${String(i).padStart(4, "0")}`, priority: int(rand, 0, 5) };
    if (chance(rand, 0.2)) rule.exclusivityGroup = `G-${int(rand, 1, groups)}`;
    if (["percent_off", "fixed_off", "order_threshold"].includes(b.type) && chance(rand, 0.12)) rule.stackable = true;
    const wrap = rand();
    if (wrap < 0.05) rules.push({ ...rule, type: "nth_visit_in_month", nth: int(rand, 1, 5), benefit: b });
    else if (wrap < 0.1) rules.push({ ...rule, type: "once_per_customer_per_30_days", benefit: b });
    else rules.push({ ...rule, ...b });
  }
  return rules;
}

/** Mostly small carts, sometimes big ones (up to the 30-line limit). */
export function makeCart(rand, catalog, { maxLines = 30 } = {}) {
  const lines = chance(rand, 0.85) ? int(rand, 1, 8) : int(rand, 9, maxLines);
  const chosen = new Map();
  while (chosen.size < lines) {
    const c = pick(rand, catalog);
    if (!chosen.has(c.sku)) chosen.set(c.sku, { ...c, qty: chance(rand, 0.8) ? int(rand, 1, 3) : int(rand, 4, 20) });
  }
  return { lines: [...chosen.values()] };
}

export function makeContext(rand) {
  return {
    ...(chance(rand, 0.6) ? { customerId: `cust-${int(rand, 1, 5000)}` } : {}),
    ...(chance(rand, 0.5) ? { visitNumberThisMonth: int(rand, 1, 6) } : {}),
  };
}
