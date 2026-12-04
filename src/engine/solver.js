// Exact branch-and-bound over candidate applications (weighted set packing):
// every unit is used by at most one candidate, and every exclusivity group by
// at most one rule (the same rule may be applied many times).
//
// Units of a sku are interchangeable [A1], so the state is a vector of
// remaining counts per sku rather than individual units. That removes the
// symmetric branches that make a unit-level search blow up.

const NEG = -Infinity;

/**
 * Search order: best value per unit first (finds good incumbents early), then id.
 * Order only affects speed; which solution wins is decided by `tieBetter`.
 */
function searchOrder(a, b) {
  const d = b.value * a.size - a.value * b.size;
  return d !== 0 ? d : a.id - b.id;
}

function ceilDiv(a, b) {
  const r = a % b;
  return (a - r) / b + (r > 0 ? 1 : 0);
}

/**
 * @param {object} problem
 * @param {number[]} problem.counts  units available per sku (indexes match candidate `use`)
 * @param {{id:number, rank:number, rule:string, group:string|null, use:number[][], size:number, value:number}[]} problem.cands
 *        candidate applications, all with value > 0
 * @param {Map<string,string>} problem.blocked  exclusivity groups already owned by another rule
 * @param {{nodes:number, limit:number, exhausted:boolean}} budget  shared by every search in a quote
 *
 * Returns the best solution under this order:
 *   1. larger value;
 *   2. the applied-rule list, one entry per application sorted by rank: at the
 *      first difference the better-ranked rule wins, and a list that extends
 *      the other wins (the same as comparing application counts rank by rank);
 *   3. the multiplicity vector in candidate id order, larger first.
 * Branches are pruned only when they cannot even tie the incumbent, so this
 * order holds no matter how the search is ordered or pruned.
 *
 * @returns {{ value: number, mult: Map<number, number> }}  mult: candidate id -> times applied
 */
export function solve(problem, budget) {
  const cands = [...problem.cands].sort(searchOrder);
  const n = cands.length;
  const m = problem.counts.length;
  const counts = problem.counts.slice();
  if (n === 0) return { value: 0, mult: new Map() };

  // Ranks present, compacted, for the tie-break counts.
  const ranks = [...new Set(cands.map((c) => c.rank))].sort((a, b) => a - b);
  const rankPos = new Map(ranks.map((r, i) => [r, i]));
  const rp = cands.map((c) => rankPos.get(c.rank));
  // Search positions in candidate id order, for the last tie-break.
  const canon = cands.map((_, i) => i).sort((a, b) => cands[a].id - cands[b].id);

  // Bound tables. For position i and sku j: the best value-per-unit, as the
  // fraction bestV / bestS, of any candidate at position >= i that uses sku j.
  const bestV = new Float64Array((n + 1) * m);
  const bestS = new Float64Array((n + 1) * m);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * m;
    bestV.copyWithin(row, row + m, row + 2 * m);
    bestS.copyWithin(row, row + m, row + 2 * m);
    const c = cands[i];
    for (const [j] of c.use) {
      if (bestS[row + j] === 0 || c.value * bestS[row + j] > bestV[row + j] * c.size) {
        bestV[row + j] = c.value;
        bestS[row + j] = c.size;
      }
    }
  }
  // Optimistic: every remaining unit earns the best per-unit value still on offer.
  const bound = (i) => {
    const row = i * m;
    let b = 0;
    for (let j = 0; j < m; j++) {
      if (counts[j] !== 0 && bestS[row + j] !== 0) b += ceilDiv(counts[j] * bestV[row + j], bestS[row + j]);
    }
    return b;
  };

  const owner = new Map(problem.blocked);
  const ownerCount = new Map();
  const mult = new Int32Array(n);
  const rankCount = new Int32Array(ranks.length);

  const fits = (c) => {
    for (const [j, k] of c.use) if (counts[j] < k) return false;
    if (c.group !== null) {
      const o = owner.get(c.group);
      if (o !== undefined && o !== c.rule) return false;
    }
    return true;
  };
  const apply = (i) => {
    const c = cands[i];
    for (const [j, k] of c.use) counts[j] -= k;
    mult[i]++;
    rankCount[rp[i]]++;
    if (c.group !== null) {
      if (owner.has(c.group)) ownerCount.set(c.group, ownerCount.get(c.group) + 1);
      else {
        owner.set(c.group, c.rule);
        ownerCount.set(c.group, 1);
      }
    }
  };
  const undo = (i) => {
    const c = cands[i];
    for (const [j, k] of c.use) counts[j] += k;
    mult[i]--;
    rankCount[rp[i]]--;
    if (c.group !== null) {
      const left = ownerCount.get(c.group) - 1;
      if (left === 0) {
        owner.delete(c.group);
        ownerCount.delete(c.group);
      } else ownerCount.set(c.group, left);
    }
  };

  const inc = { value: NEG, mult: new Int32Array(n), rankCount: new Int32Array(ranks.length) };
  const tieBetter = () => {
    for (let r = 0; r < rankCount.length; r++) {
      if (rankCount[r] !== inc.rankCount[r]) return rankCount[r] > inc.rankCount[r];
    }
    for (const i of canon) {
      if (mult[i] !== inc.mult[i]) return mult[i] > inc.mult[i];
    }
    return false;
  };
  const offer = (value) => {
    if (value > inc.value || (value === inc.value && tieBetter())) {
      inc.value = value;
      inc.mult.set(mult);
      inc.rankCount.set(rankCount);
    }
  };

  // Incumbent seed: greedy in search order, so a valid answer exists from node one.
  {
    const taken = [];
    let value = 0;
    for (let i = 0; i < n; i++) {
      while (fits(cands[i])) {
        apply(i);
        taken.push(i);
        value += cands[i].value;
      }
    }
    offer(value);
    while (taken.length) undo(taken.pop());
  }

  // Memo: an upper bound on the best value still reachable from a state
  // (position, remaining counts, group owners). After a state is fully
  // searched, everything it pruned was worth less than the incumbent, so
  // max(best found, incumbent - prefix - 1) bounds it. A later visit that
  // needs more than that can be cut straight away.
  const groupList = [...new Set(cands.map((c) => c.group).filter((g) => g !== null))].sort();
  const stateKey = (i) => `${i}|${counts.join(",")}|${groupList.map((g) => owner.get(g) ?? "").join(",")}`;
  const memo = new Map();

  // Depth-first: at position i either apply candidate i once more (stay at i)
  // or move on to i + 1. Explicit stack, so depth is never a problem.
  // Frame phases: 0 enter, 1 back from "apply", 2 back from "move on".
  const stack = [{ i: 0, value: 0, phase: 0, best: NEG, key: "" }];
  let ret = NEG;
  while (stack.length > 0) {
    const f = stack[stack.length - 1];
    if (f.phase === 0) {
      if (budget.exhausted || budget.nodes >= budget.limit) {
        budget.exhausted = true;
        ret = NEG;
        stack.pop();
        continue;
      }
      budget.nodes++;
      if (bound(f.i) < inc.value - f.value) {
        ret = NEG; // cannot even tie the incumbent
        stack.pop();
        continue;
      }
      if (f.i === n) {
        offer(f.value);
        ret = 0;
        stack.pop();
        continue;
      }
      f.key = stateKey(f.i);
      const known = memo.get(f.key);
      if (known !== undefined && known < inc.value - f.value) {
        ret = NEG;
        stack.pop();
        continue;
      }
      if (fits(cands[f.i])) {
        apply(f.i);
        f.phase = 1;
        stack.push({ i: f.i, value: f.value + cands[f.i].value, phase: 0, best: NEG, key: "" });
      } else {
        f.phase = 2;
        stack.push({ i: f.i + 1, value: f.value, phase: 0, best: NEG, key: "" });
      }
    } else if (f.phase === 1) {
      undo(f.i);
      if (ret !== NEG) f.best = Math.max(f.best, cands[f.i].value + ret);
      if (budget.exhausted) {
        ret = f.best;
        stack.pop();
        continue;
      }
      f.phase = 2;
      stack.push({ i: f.i + 1, value: f.value, phase: 0, best: NEG, key: "" });
    } else {
      if (ret !== NEG) f.best = Math.max(f.best, ret);
      if (!budget.exhausted) {
        const ub = Math.max(f.best, inc.value - f.value - 1);
        const old = memo.get(f.key);
        memo.set(f.key, old === undefined ? ub : Math.min(old, ub));
      }
      ret = f.best;
      stack.pop();
    }
  }

  const out = new Map();
  for (const i of canon) if (inc.mult[i] > 0) out.set(cands[i].id, inc.mult[i]);
  return { value: inc.value, mult: out };
}
