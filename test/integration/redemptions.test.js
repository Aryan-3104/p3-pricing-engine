import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../src/store/db.js";
import { call, DATABASE_URL, freshDatabase, startReplica } from "./helpers.js";

// One shirt at 2000: the welcome offer (once per customer per 30 days) beats 10% off.
const rules = {
  rules: [
    {
      id: "WELCOME-1000",
      type: "once_per_customer_per_30_days",
      benefit: { type: "fixed_off", target: { sku: "shirt" }, amount: 1000 },
    },
    { id: "SHIRT-10", type: "percent_off", target: { sku: "shirt" }, percent: 10 },
  ],
};
const cart = { lines: [{ sku: "shirt", category: "apparel", unitPrice: 2000, qty: 1 }] };

describe.skipIf(!DATABASE_URL)("redemptions and once-per-30-days claims (postgres)", () => {
  let db;
  let poolB;
  let a;
  let b;

  // Each replica has its own pool, as two app processes would.
  beforeAll(async () => {
    db = await freshDatabase();
    poolB = createPool(DATABASE_URL, { schema: db.schema });
    a = await startReplica(db.pool, { replica: "a" });
    b = await startReplica(poolB, { replica: "b" });
    await call(a.url, "POST", "/rule-sets", rules);
    await call(a.url, "POST", "/rule-sets/1/publish");
    await b.snapshots.refresh();
  });
  afterAll(async () => {
    await a?.close();
    await b?.close();
    await poolB?.end();
    await db?.drop();
  });

  const quote = async (replica, customerId) => {
    const q = await call(replica.url, "POST", "/quotes", { cart, context: customerId ? { customerId } : {} });
    expect(q.status).toBe(201);
    return q.body;
  };
  const redeem = (replica, quoteId) => call(replica.url, "POST", "/redemptions", { quoteId });
  const backdate = (sql, params) => db.pool.query(sql, params);

  it("reserves a claim for each once-per-30-days rule the quote uses", async () => {
    const q = await quote(a, "alice");
    expect(q.total).toBe(1000); // quotes are optimistic: the claim is only checked at redemption

    const r = await redeem(a, q.id);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ quoteId: q.id, status: "RESERVED", customerId: "alice", claims: ["WELCOME-1000"], denied: [], total: 1000 });
    expect(Date.parse(r.body.expiresAt) - Date.parse(r.body.createdAt)).toBe(15 * 60 * 1000);
    expect(r.body.lines).toEqual(q.lines);
  });

  it("returns the same redemption to a retry, even to concurrent retries on both replicas", async () => {
    const q = await quote(a, "bob");
    const all = await Promise.all([redeem(a, q.id), redeem(b, q.id), redeem(a, q.id), redeem(b, q.id)]);
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    const { rows } = await db.pool.query("SELECT count(*)::int AS n FROM claims WHERE customer_id = 'bob'");
    expect(rows[0].n).toBe(1);
  });

  it("reprices without the offer when the customer already holds a claim on it", async () => {
    const first = await quote(a, "carol");
    await redeem(a, first.id);

    const second = await quote(b, "carol");
    expect(second.total).toBe(1000);
    const r = await redeem(b, second.id);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "RESERVED", claims: [], denied: ["WELCOME-1000"], total: 1800 });
    expect(r.body.trace.applied.map((x) => x.rule)).toEqual(["SHIRT-10"]);
    expect(r.body.trace.rejected).toContainEqual({ rule: "WELCOME-1000", reason: "limit_reached" });
  });

  it("gives the offer to exactly one of two replicas redeeming for the same customer at once", async () => {
    for (let i = 0; i < 20; i++) {
      const customer = `race-${i}`;
      const [qa, qb] = await Promise.all([quote(a, customer), quote(b, customer)]);
      const [ra, rb] = await Promise.all([redeem(a, qa.id), redeem(b, qb.id)]);
      expect([ra.status, rb.status]).toEqual([201, 201]);
      const totals = [ra.body.total, rb.body.total].sort();
      expect(totals).toEqual([1000, 1800]);
      expect([...ra.body.claims, ...rb.body.claims]).toEqual(["WELCOME-1000"]);
      const { rows } = await db.pool.query("SELECT count(*)::int AS n FROM claims WHERE customer_id = $1", [customer]);
      expect(rows[0].n).toBe(1);
    }
  });

  it("confirms a reservation, and a repeated confirm is a no-op", async () => {
    const q = await quote(a, "dave");
    const r = await redeem(a, q.id);
    const c1 = await call(b.url, "POST", `/redemptions/${r.body.id}/confirm`);
    expect(c1.status).toBe(200);
    expect(c1.body).toMatchObject({ id: r.body.id, status: "CONFIRMED", claims: ["WELCOME-1000"] });
    expect(c1.body.confirmedAt).not.toBeNull();
    const c2 = await call(a.url, "POST", `/redemptions/${r.body.id}/confirm`);
    expect(c2.status).toBe(200);
    expect(c2.body.confirmedAt).toBe(c1.body.confirmedAt);
    expect((await redeem(b, q.id)).body).toMatchObject({ id: r.body.id, status: "CONFIRMED" });
  });

  it("lets an abandoned reservation lapse: the offer is free again and a late confirm gets 409", async () => {
    const q1 = await quote(a, "erin");
    const r1 = await redeem(a, q1.id);
    // Fifteen minutes pass without a confirm.
    await backdate("UPDATE redemptions SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [r1.body.id]);
    await backdate("UPDATE claims SET expires_at = clock_timestamp() - interval '1 second' WHERE redemption_id = $1", [r1.body.id]);
    expect((await call(a.url, "GET", `/redemptions/${r1.body.id}`)).body.status).toBe("EXPIRED");

    const q2 = await quote(b, "erin");
    const r2 = await redeem(b, q2.id);
    expect(r2.body).toMatchObject({ claims: ["WELCOME-1000"], total: 1000 });

    const late = await call(a.url, "POST", `/redemptions/${r1.body.id}/confirm`);
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ error: "reservation_expired", redemption: { status: "EXPIRED" } });

    // Redeeming the first quote again starts a new redemption, which now finds the offer taken.
    const again = await redeem(a, q1.id);
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(r1.body.id);
    expect(again.body).toMatchObject({ denied: ["WELCOME-1000"], total: 1800 });
  });

  it("blocks the offer for 30 days from the confirmed claim's creation, then frees it", async () => {
    const q1 = await quote(a, "frank");
    const r1 = await redeem(a, q1.id);
    await call(a.url, "POST", `/redemptions/${r1.body.id}/confirm`);

    await backdate("UPDATE claims SET created_at = clock_timestamp() - interval '29 days' WHERE redemption_id = $1", [r1.body.id]);
    const blocked = await redeem(b, (await quote(b, "frank")).id);
    expect(blocked.body).toMatchObject({ denied: ["WELCOME-1000"], total: 1800 });

    await backdate("UPDATE claims SET created_at = clock_timestamp() - interval '31 days' WHERE redemption_id = $1", [r1.body.id]);
    const free = await redeem(b, (await quote(b, "frank")).id);
    expect(free.body).toMatchObject({ claims: ["WELCOME-1000"], denied: [], total: 1000 });
  });

  it("needs no claims for a quote without a customer", async () => {
    const q = await quote(a, null);
    expect(q.total).toBe(1800);
    const r = await redeem(a, q.id);
    expect(r.body).toMatchObject({ status: "RESERVED", customerId: null, claims: [], denied: [], total: 1800 });
  });

  it("answers 404 for unknown quotes and redemptions, 400 for a bad body", async () => {
    const missing = "6f1c2a4e-0000-4000-8000-000000000000";
    expect((await redeem(a, missing)).status).toBe(404);
    expect((await call(a.url, "GET", `/redemptions/${missing}`)).status).toBe(404);
    expect((await call(a.url, "POST", `/redemptions/${missing}/confirm`)).status).toBe(404);
    expect((await call(a.url, "POST", "/redemptions", { quoteId: "nope" })).status).toBe(400);
  });
});
