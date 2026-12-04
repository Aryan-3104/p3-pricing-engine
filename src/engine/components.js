import { solve } from "./solver.js";

/**
 * Split a search problem into independent parts with union-find over skus.
 * Two skus join if some candidate uses both, or if their candidates share an
 * exclusivity group. Each part only sees its own skus, renumbered from 0.
 * Skus no candidate touches don't appear in any part.
 */
export function splitComponents(search) {
  const { counts, cands, blocked } = search;
  const parent = counts.map((_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  const groupAnchor = new Map();
  for (const c of cands) {
    const first = c.use[0][0];
    for (const [j] of c.use) union(first, j);
    if (c.group !== null) {
      if (groupAnchor.has(c.group)) union(groupAnchor.get(c.group), first);
      else groupAnchor.set(c.group, first);
    }
  }

  const parts = new Map(); // root sku -> candidates
  for (const c of cands) {
    const root = find(c.use[0][0]);
    if (!parts.has(root)) parts.set(root, []);
    parts.get(root).push(c);
  }

  return [...parts.keys()]
    .sort((a, b) => a - b)
    .map((root) => {
      const own = parts.get(root);
      const skus = [...new Set(own.flatMap((c) => c.use.map(([j]) => j)))].sort((a, b) => a - b);
      const local = new Map(skus.map((j, i) => [j, i]));
      const groups = new Set(own.map((c) => c.group).filter((g) => g !== null));
      return {
        counts: skus.map((j) => counts[j]),
        cands: own.map((c) => ({ ...c, use: c.use.map(([j, k]) => [local.get(j), k]) })),
        blocked: new Map([...blocked].filter(([g]) => groups.has(g))),
      };
    });
}

// Everything a part's answer depends on: units, candidate values (which move
// with the stackables that are on) and the groups other rules already hold.
function signature(p) {
  const cands = p.cands.map((c) => `${c.id}:${c.value}`).join(",");
  const blocked = [...p.blocked].map(([g, r]) => `${g}=${r}`).join(",");
  return `${p.counts.join(",")}#${cands}#${blocked}`;
}

/**
 * Solve each part on its own and add the results up. A typical cart splits
 * into several small problems instead of one big one, and most parts come out
 * identical across the group-only choices, so `cache` (one per quote) solves
 * each distinct part once.
 *
 * Exact, because every key the solver compares on is additive across parts:
 * value, application counts per rank, and multiplicities of disjoint
 * candidates. Best part + best part is the best whole.
 */
export function solveSplit(search, budget, cache = new Map()) {
  let value = 0;
  const mult = new Map();
  for (const part of splitComponents(search)) {
    const key = signature(part);
    let r = cache.get(key);
    if (r === undefined) {
      r = solve(part, budget);
      cache.set(key, r);
    }
    value += r.value;
    for (const [id, k] of r.mult) mult.set(id, k);
  }
  return { value, mult };
}
