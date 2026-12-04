import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { compileRuleSet } from "../../src/engine/index.js";
import { createPool } from "../../src/store/db.js";
import { call } from "../integration/helpers.js";

// No database here: a pool pointed at a closed port stands in for "postgres is down".
describe("api without a database", () => {
  const rs = compileRuleSet(1, { rules: [{ id: "SHIRT-20", type: "percent_off", target: { sku: "shirt" }, percent: 20 }] });
  const snapshots = { current: { version: 1, rs }, compiled: async () => rs, refresh: async () => {} };
  const cart = { lines: [{ sku: "shirt", category: "apparel", unitPrice: 2000, qty: 1 }] };
  let pool;
  let server;
  let url;

  beforeAll(async () => {
    pool = createPool("postgres://p3:p3@127.0.0.1:1/p3");
    const app = createApp({ pool, snapshots, replica: "r1" });
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    url = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });

  it("answers 503 to a quote it cannot store, since an unstored quote can't be replayed", async () => {
    const r = await call(url, "POST", "/quotes", { cart });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("database_unavailable");
    expect(r.headers.get("x-replica")).toBe("r1");
  });

  it("fails closed on a redemption: no claim, no offer", async () => {
    const r = await call(url, "POST", "/redemptions", { quoteId: "6f1c2a4e-0000-4000-8000-000000000000" });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("database_unavailable");
  });

  it("reports itself degraded on /health", async () => {
    const r = await call(url, "GET", "/health");
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ status: "degraded", replica: "r1", version: 1, db: "down" });
  });

  it("validates requests before touching the database", async () => {
    const bad = await call(url, "POST", "/quotes", { cart: { lines: [{ ...cart.lines[0], qty: 0 }] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("invalid_request");
    expect(bad.body.issues[0].path).toBe("cart.lines.0.qty");

    const extra = await call(url, "POST", "/quotes", { cart, coupon: "X" });
    expect(extra.status).toBe(400);

    const res = await fetch(`${url}/quotes`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_json");

    const rules = await call(url, "POST", "/rule-sets", { rules: [{ id: "A", type: "nope" }] });
    expect(rules.status).toBe(400);
    expect(rules.body.error).toBe("invalid_rule_set");
  });

  it("answers 404 as JSON for unknown routes", async () => {
    const r = await call(url, "GET", "/nope");
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: "not_found" });
  });
});
