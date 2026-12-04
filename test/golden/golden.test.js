import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cartSchema, compileRuleSet, contextSchema, priceCart } from "../../src/engine/index.js";

// Golden carts: hand-computed scenarios. Each file holds rules and one or more
// cases, each with a context and the expected total, trace and lines. A case
// prices the file's cart unless it brings its own.
const dir = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .sort();

describe.each(files)("golden %s", (file) => {
  const golden = JSON.parse(readFileSync(join(dir, file), "utf8"));
  const rs = compileRuleSet(1, { rules: golden.rules });

  it.each(golden.cases.map((c) => [c.name, c]))("%s", (_, c) => {
    const cart = cartSchema.parse(c.cart ?? golden.cart);
    const result = priceCart(rs, cart, contextSchema.parse(c.context));
    const e = c.expect;

    expect(result.total).toBe(e.total);
    if (e.applied) expect(result.trace.applied).toEqual(e.applied);
    if (e.rejected) expect(result.trace.rejected).toEqual(e.rejected);
    if (e.lines) expect(result.lines).toMatchObject(e.lines);

    expect(result.lines.reduce((s, l) => s + l.net, 0)).toBe(result.total);
    expect(result.trace.budgetExhausted).toBe(false);
    expect(result.trace.version).toBe(1);
  });
});
