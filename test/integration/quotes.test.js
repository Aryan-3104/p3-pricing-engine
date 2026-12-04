import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertRuleSet } from "../../src/store/ruleSets.js";
import { call, DATABASE_URL, freshDatabase, startReplica, until } from "./helpers.js";

const shirtsAndCap = {
  rules: [
    { id: "BUNDLE-2SHIRT-CAP", type: "bundle_price", items: [{ sku: "shirt", qty: 2 }, { sku: "cap", qty: 1 }], price: 4000 },
    { id: "SHIRT-20", type: "percent_off", target: { sku: "shirt" }, percent: 20 },
    { id: "CAP-800", type: "fixed_off", target: { sku: "cap" }, amount: 800 },
  ],
};
const halfOffShirts = { rules: [{ id: "SHIRT-50", type: "percent_off", target: { sku: "shirt" }, percent: 50 }] };
const cart = {
  lines: [
    { sku: "shirt", category: "apparel", unitPrice: 2000, qty: 2 },
    { sku: "cap", category: "accessories", unitPrice: 1000, qty: 1 },
  ],
};
const withoutIdentity = ({ id, createdAt, ...rest }) => rest;

describe.skipIf(!DATABASE_URL)("rule sets, quotes and replay (postgres)", () => {
  let db;
  let a;
  let b;
  beforeAll(async () => {
    db = await freshDatabase();
    // Replica b polls once a minute, so anything it learns within the test came by NOTIFY.
    a = await startReplica(db.pool, { replica: "a" });
    b = await startReplica(db.pool, { replica: "b" });
  });
  afterAll(async () => {
    await a?.close();
    await b?.close();
    await db?.drop();
  });

  it("answers 503 to a quote before any rule set is published", async () => {
    const r = await call(a.url, "POST", "/quotes", { cart });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("no_active_rule_set");
    expect((await call(a.url, "GET", "/rule-sets/active")).status).toBe(404);
  });

  it("rejects an invalid rule set and stores nothing", async () => {
    const r = await call(a.url, "POST", "/rule-sets", {
      rules: [{ id: "X", type: "percent_off", target: { sku: "shirt" }, percent: 120 }],
    });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("invalid_rule_set");
    expect(r.body.issues[0].path).toBe("rules.0.percent");
    expect((await db.pool.query("SELECT count(*)::int AS n FROM rule_sets")).rows[0].n).toBe(0);
  });

  it("publishes a version and every replica switches to it on NOTIFY", async () => {
    const created = await call(a.url, "POST", "/rule-sets", shirtsAndCap);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ version: 1, active: false, ruleCount: 3 });

    const published = await call(a.url, "POST", "/rule-sets/1/publish");
    expect(published.status).toBe(200);
    expect(a.snapshots.current.version).toBe(1); // the publishing replica switched before answering
    await until(() => b.snapshots.current?.version === 1, { timeoutMs: 3000 });

    const active = await call(b.url, "GET", "/rule-sets/active");
    expect(active.body).toMatchObject({ version: 1, active: true });
    expect(active.body.rules.map((r) => r.id)).toEqual(["BUNDLE-2SHIRT-CAP", "SHIRT-20", "CAP-800"]);
    expect(active.body.rules[1]).toMatchObject({ priority: 0, stackable: false }); // stored with defaults filled in
  });

  it("prices, stores and replays a quote bit for bit", async () => {
    const q = await call(b.url, "POST", "/quotes", { cart });
    expect(q.status).toBe(201);
    expect(q.headers.get("x-replica")).toBe("b");
    expect(q.headers.get("location")).toBe(`/quotes/${q.body.id}`);
    expect(q.body).toMatchObject({ version: 1, subtotal: 5000, total: 3400 });
    expect(q.body.trace.applied.map((x) => x.rule)).toEqual(["CAP-800", "SHIRT-20"]);
    expect(q.body.trace.rejected).toEqual([{ rule: "BUNDLE-2SHIRT-CAP", reason: "worse_total" }]);

    const stored = await call(a.url, "GET", `/quotes/${q.body.id}`);
    expect(stored.status).toBe(200);
    expect(stored.body).toEqual({ ...q.body, cart, context: {} });

    const replay = await call(a.url, "GET", `/quotes/${q.body.id}/replay`);
    expect(replay.status).toBe(200);
    expect(replay.body.identical).toBe(true);
    expect(replay.body.replayHash).toBe(replay.body.storedHash);
    expect(replay.body.result).toEqual(withoutIdentity(q.body));
  });

  it("prices new quotes under a newly published version and replays old ones under their own", async () => {
    const old = await call(a.url, "POST", "/quotes", { cart, context: { customerId: "c-1" } });
    const v2 = await call(a.url, "POST", "/rule-sets", halfOffShirts);
    expect(v2.body.version).toBe(2);
    await call(a.url, "POST", "/rule-sets/2/publish");
    await until(() => b.snapshots.current?.version === 2, { timeoutMs: 3000 });

    const fresh = await call(b.url, "POST", "/quotes", { cart });
    expect(fresh.body).toMatchObject({ version: 2, total: 3000 });

    const replay = await call(b.url, "GET", `/quotes/${old.body.id}/replay`);
    expect(replay.body).toMatchObject({ version: 1, identical: true });
    expect(replay.body.result.total).toBe(3400);
  });

  it("can roll back by publishing an older version", async () => {
    expect((await call(a.url, "POST", "/rule-sets/1/publish")).status).toBe(200);
    await until(() => b.snapshots.current?.version === 1, { timeoutMs: 3000 });
    expect((await call(b.url, "POST", "/quotes", { cart })).body).toMatchObject({ version: 1, total: 3400 });
  });

  it("refuses to publish a stored version that doesn't compile, and keeps the active one", async () => {
    // Written behind the API's back: the API would never accept it.
    const { version } = await insertRuleSet(db.pool, [{ id: "BROKEN", type: "percent_off", target: { sku: "x" }, percent: 250 }]);
    const r = await call(a.url, "POST", `/rule-sets/${version}/publish`);
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("rule_set_does_not_compile");
    expect((await call(a.url, "GET", "/rule-sets/active")).body.version).toBe(1);
  });

  it("never changes a stored rule set", async () => {
    await expect(db.pool.query("UPDATE rule_sets SET rules = '[]'::jsonb WHERE version = 1")).rejects.toThrow(/immutable/);
    await expect(db.pool.query("DELETE FROM rule_sets WHERE version = 1")).rejects.toThrow(/immutable/);
  });

  it("answers 404 for unknown or malformed ids", async () => {
    expect((await call(a.url, "GET", "/rule-sets/999")).status).toBe(404);
    expect((await call(a.url, "GET", "/rule-sets/abc")).status).toBe(404);
    expect((await call(a.url, "POST", "/rule-sets/999/publish")).status).toBe(404);
    expect((await call(a.url, "GET", "/quotes/6f1c2a4e-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await call(a.url, "GET", "/quotes/not-a-uuid/replay")).status).toBe(404);
  });
});

describe.skipIf(!DATABASE_URL)("snapshot holder backstop (postgres)", () => {
  let db;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("catches up on the next poll when a notification is missed", async () => {
    const replica = await startReplica(db.pool, { replica: "c", pollMs: 100 });
    try {
      const { version } = await insertRuleSet(db.pool, halfOffShirts.rules);
      // Flip the pointer without NOTIFY, as if the replica's connection had dropped at that moment.
      await db.pool.query("UPDATE active_version SET version = $1", [version]);
      await until(() => replica.snapshots.current?.version === version, { timeoutMs: 3000 });
    } finally {
      await replica.close();
    }
  });
});
