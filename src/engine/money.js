// Integer money helpers. Amounts are minor units.

/**
 * Split `total` across `weights` in proportion, using largest remainder.
 *
 * Each slot first gets floor(total * w / W). The units left over go one at a
 * time to the slots with the largest fractional parts; equal fractions go to
 * the later slot. Products are formed in BigInt so nothing can overflow.
 *
 * Guarantees (checked by property tests): shares sum to exactly `total`, no
 * share is negative, and when total <= W no share exceeds its weight.
 *
 * @param {number} total
 * @param {readonly number[]} weights
 * @returns {number[]}
 */
export function spread(total, weights) {
  if (!Number.isSafeInteger(total) || total < 0) throw new RangeError(`spread: bad total ${total}`);
  const shares = new Array(weights.length).fill(0);
  if (total === 0) return shares;

  let weightSum = 0n;
  for (const w of weights) {
    if (!Number.isSafeInteger(w) || w < 0) throw new RangeError(`spread: bad weight ${w}`);
    weightSum += BigInt(w);
  }
  if (weightSum === 0n) throw new RangeError("spread: nothing to spread over");

  const t = BigInt(total);
  const remainders = new Array(weights.length);
  let given = 0;
  for (let i = 0; i < weights.length; i++) {
    const p = t * BigInt(weights[i]);
    const share = Number(p / weightSum);
    shares[i] = share;
    remainders[i] = p % weightSum;
    given += share;
  }

  let left = total - given;
  if (left > 0) {
    const order = weights.map((_, i) => i);
    // Largest remainder first; on a tie the later slot wins.
    order.sort((a, b) => (remainders[a] === remainders[b] ? b - a : remainders[a] > remainders[b] ? -1 : 1));
    for (const i of order) {
      if (left === 0) break;
      shares[i] += 1;
      left--;
    }
  }
  return shares;
}

/**
 * floor(amount * pct / 100). amount <= 1e10 and pct <= 100 keep the product
 * below 2^53, so the multiplication is exact, and a quotient with denominator
 * 100 is never close enough to the next integer for floor to go wrong.
 */
export function percentOf(amount, pct) {
  return Math.floor((amount * pct) / 100);
}

export function sum(values) {
  let s = 0;
  for (const v of values) s += v;
  return s;
}
