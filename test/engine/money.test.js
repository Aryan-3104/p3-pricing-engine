import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { percentOf, spread } from "../../src/engine/money.js";

describe("spread", () => {
  it("splits 1000 over three equal lines as 333, 333, 334 (ties go to the later line)", () => {
    expect(spread(1000, [1000, 1000, 1000])).toEqual([333, 333, 334]);
  });

  it("is proportional to the weights", () => {
    expect(spread(300, [1000, 2000])).toEqual([100, 200]);
    expect(spread(100, [1, 1, 1, 1])).toEqual([25, 25, 25, 25]);
  });

  it("hands leftovers to the largest remainders first", () => {
    // exact shares 1.75 and 1.25: floors are 1 and 1, the spare unit goes to the .75
    expect(spread(3, [700, 500])).toEqual([2, 1]);
  });

  it("gives nothing to zero-weight lines", () => {
    expect(spread(10, [0, 5, 0, 5])).toEqual([0, 5, 0, 5]);
  });

  it("returns zeros for a zero total, even with no weight", () => {
    expect(spread(0, [0, 0])).toEqual([0, 0]);
  });

  it("rejects bad input", () => {
    expect(() => spread(5, [0, 0])).toThrow(RangeError);
    expect(() => spread(-1, [1])).toThrow(RangeError);
    expect(() => spread(1.5, [1])).toThrow(RangeError);
    expect(() => spread(1, [-1, 2])).toThrow(RangeError);
  });

  it("does not overflow on large amounts", () => {
    const big = 10_000_000_000 * 20; // max unit price * max qty
    const shares = spread(big - 7, [big, big, big]);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(big - 7);
  });

  const weightsArb = fc.array(fc.integer({ min: 0, max: 200_000_000_000 }), { minLength: 1, maxLength: 30 });

  it("property: shares sum exactly to the total, none negative, none above its line", () => {
    fc.assert(
      fc.property(weightsArb, fc.double({ min: 0, max: 1, noNaN: true }), (weights, frac) => {
        const W = weights.reduce((a, b) => a + b, 0);
        fc.pre(W > 0);
        const total = Math.floor(W * frac);
        const shares = spread(total, weights);
        expect(shares.reduce((a, b) => a + b, 0)).toBe(total);
        shares.forEach((s, i) => {
          expect(s).toBeGreaterThanOrEqual(0);
          expect(s).toBeLessThanOrEqual(weights[i]);
        });
      }),
      { numRuns: 500 },
    );
  });

  it("property: every share is within one unit of its exact proportional share", () => {
    fc.assert(
      fc.property(weightsArb, fc.integer({ min: 0, max: 1_000_000 }), (weights, total) => {
        const W = weights.reduce((a, b) => a + b, 0);
        fc.pre(W > 0);
        const shares = spread(total, weights);
        shares.forEach((s, i) => {
          // |s - total*w/W| < 1, checked in integers: |s*W - total*w| < W
          const diff = BigInt(s) * BigInt(W) - BigInt(total) * BigInt(weights[i]);
          expect(diff < BigInt(W) && -diff < BigInt(W)).toBe(true);
        });
      }),
      { numRuns: 500 },
    );
  });
});

describe("percentOf", () => {
  it("rounds down to the minor unit", () => {
    expect(percentOf(999, 15)).toBe(149);
    expect(percentOf(1000, 15)).toBe(150);
    expect(percentOf(10_000_000_000, 100)).toBe(10_000_000_000);
  });

  it("property: matches exact integer division", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000_000 }), fc.integer({ min: 1, max: 100 }), (amount, pct) => {
        expect(percentOf(amount, pct)).toBe(Number((BigInt(amount) * BigInt(pct)) / 100n));
      }),
      { numRuns: 2000 },
    );
  });
});
