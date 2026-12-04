// Engine benchmark: price generated carts against a generated rule set, in
// process, and report latency and how often the search was cut short.
//
//   node scripts/bench.js [--rules 500] [--carts 5000] [--seed 42]
import { compileRuleSet, priceCart, relevantRules } from "../src/engine/index.js";
import { makeCart, makeCatalog, makeContext, makeRules, mulberry32 } from "./generate.js";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join(" ")
    .split("--")
    .filter(Boolean)
    .map((a) => a.trim().split(/\s+/)),
);
const ruleCount = Number(args.rules ?? 500);
const cartCount = Number(args.carts ?? 5000);
const seed = Number(args.seed ?? 42);

const rand = mulberry32(seed);
const catalog = makeCatalog(rand);
const t0 = performance.now();
const rs = compileRuleSet(1, { rules: makeRules(rand, catalog, { count: ruleCount }) });
const compileMs = performance.now() - t0;
const carts = Array.from({ length: cartCount }, () => ({ cart: makeCart(rand, catalog), context: makeContext(rand) }));

// Warm up the JIT on a slice, then measure each cart once.
for (const { cart, context } of carts.slice(0, Math.min(500, cartCount))) priceCart(rs, cart, context);

const rows = carts.map(({ cart, context }) => {
  const start = performance.now();
  const r = priceCart(rs, cart, context);
  return {
    ms: performance.now() - start,
    lines: cart.lines.length,
    reachable: relevantRules(rs, cart).length,
    nodes: r.trace.nodes,
    flagged: r.trace.budgetExhausted,
  };
});

const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
const nodes = rows.map((r) => r.nodes).sort((a, b) => a - b);
const big = rows.filter((r) => r.lines > 8).map((r) => r.ms).sort((a, b) => a - b);
const fmt = (x) => x.toFixed(2);

console.log(`rules ${ruleCount} (compiled in ${fmt(compileMs)} ms), carts ${cartCount}, seed ${seed}`);
console.log(`reachable rules per cart: mean ${fmt(rows.reduce((s, r) => s + r.reachable, 0) / rows.length)}`);
console.log(`latency ms: p50 ${fmt(pct(ms, 0.5))}  p95 ${fmt(pct(ms, 0.95))}  p99 ${fmt(pct(ms, 0.99))}  max ${fmt(ms.at(-1))}`);
if (big.length > 0) {
  console.log(`  carts over 8 lines (${big.length}): p50 ${fmt(pct(big, 0.5))}  p95 ${fmt(pct(big, 0.95))}  max ${fmt(big.at(-1))}`);
}
console.log(`search nodes: p50 ${pct(nodes, 0.5)}  p99 ${pct(nodes, 0.99)}  max ${nodes.at(-1)}`);
console.log(`not proven optimal (node budget or a cap hit): ${rows.filter((r) => r.flagged).length} of ${rows.length}`);
