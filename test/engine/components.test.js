import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { solveSplit, splitComponents } from "../../src/engine/components.js";
import { solve } from "../../src/engine/solver.js";

const cand = (id, use, value, { rule = `r${id}`, rank = id, group = null } = {}) => ({
  id,
  rank,
  rule,
  group,
  use,
  size: use.reduce((s, [, k]) => s + k, 0),
  value,
});
const freshBudget = () => ({ nodes: 0, limit: 1_000_000, exhausted: false });

describe("splitComponents", () => {
  it("splits skus that share no candidate and renumbers each part from 0", () => {
    const parts = splitComponents({
      counts: [2, 1, 3, 1],
      cands: [cand(0, [[0, 1]], 100), cand(1, [[0, 1], [1, 1]], 250), cand(2, [[2, 2]], 80)],
      blocked: new Map(),
    });
    expect(parts.map((p) => p.counts)).toEqual([[2, 1], [3]]); // sku 3 has no candidate
    expect(parts[1].cands.map((c) => c.use)).toEqual([[[0, 2]]]);
  });

  it("keeps skus together when their candidates share an exclusivity group", () => {
    const parts = splitComponents({
      counts: [1, 1, 1],
      cands: [
        cand(0, [[0, 1]], 100, { group: "g" }),
        cand(1, [[1, 1]], 90, { group: "g" }),
        cand(2, [[2, 1]], 50, { group: "h" }),
      ],
      blocked: new Map(),
    });
    expect(parts.map((p) => p.cands.map((c) => c.id))).toEqual([[0, 1], [2]]);
  });
});

describe("solveSplit", () => {
  // Random small problems: rules with a fixed rank and group, each with a few candidates.
  const problemArb = fc
    .record({
      counts: fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 5 }),
      rules: fc.array(fc.constantFrom(null, "g1", "g2"), { minLength: 1, maxLength: 4 }),
      cands: fc.array(
        fc.record({
          rule: fc.nat(),
          skus: fc.uniqueArray(fc.nat(), { minLength: 1, maxLength: 2 }),
          k: fc.integer({ min: 1, max: 2 }),
          value: fc.constantFrom(50, 100, 150, 400),
        }),
        { minLength: 1, maxLength: 8 },
      ),
    })
    .map(({ counts, rules, cands }) => ({
      counts,
      blocked: new Map(),
      cands: cands.flatMap((c, id) => {
        const r = c.rule % rules.length;
        const use = [...new Set(c.skus.map((j) => j % counts.length))].sort((a, b) => a - b).map((j) => [j, c.k]);
        return use.every(([j, k]) => counts[j] >= k) ? [cand(id, use, c.value, { rule: `r${r}`, rank: r, group: rules[r] })] : [];
      }),
    }))
    .filter((p) => p.cands.length > 0);

  it("property: solving the parts and adding up gives the whole problem's answer, tie-breaks included", () => {
    fc.assert(
      fc.property(problemArb, (p) => {
        const whole = solve(p, freshBudget());
        const split = solveSplit(p, freshBudget());
        expect(split.value).toBe(whole.value);
        expect([...split.mult].sort((a, b) => a[0] - b[0])).toEqual([...whole.mult].sort((a, b) => a[0] - b[0]));
      }),
      { numRuns: 500 },
    );
  });

  it("solves a part it has seen before from the cache", () => {
    const p = {
      counts: [2, 2],
      cands: [cand(0, [[0, 1]], 100), cand(1, [[0, 2]], 150), cand(2, [[1, 1]], 70)],
      blocked: new Map(),
    };
    const cache = new Map();
    const budget = freshBudget();
    const first = solveSplit(p, budget, cache);
    const nodes = budget.nodes;
    expect(nodes).toBeGreaterThan(0);
    expect(solveSplit(p, budget, cache)).toEqual(first);
    expect(budget.nodes).toBe(nodes);
  });
});
