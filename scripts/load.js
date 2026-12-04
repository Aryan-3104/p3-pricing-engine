// Load test against the running stack (docker compose up -d --build).
//
// Many concurrent clients ask for quotes through nginx while a new rule set is
// published half way through. Then it checks:
//   1. every request succeeded and every quote was priced under one version;
//   2. both replicas switched to the new version, and how long that took;
//   3. every quote replays bit for bit under its own version;
//   4. redemption race: for each customer, two quotes using the same
//      once-per-30-days offer are redeemed at the same moment (nginx sends
//      them to different replicas); exactly one of the two may get the offer.
//
//   node scripts/load.js [--url http://localhost:8088] [--seconds 20] [--concurrency 32] [--rules 500] [--races 50]
import { setTimeout as sleep } from "node:timers/promises";
import { makeCart, makeCatalog, makeContext, makeRules, mulberry32 } from "./generate.js";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join(" ")
    .split("--")
    .filter(Boolean)
    .map((a) => a.trim().split(/\s+/)),
);
const base = args.url ?? "http://localhost:8088";
const seconds = Number(args.seconds ?? 20);
const concurrency = Number(args.concurrency ?? 32);
const ruleCount = Number(args.rules ?? 500);
const races = Number(args.races ?? 50);
const runId = Date.now().toString(36);

const rand = mulberry32(1);
const catalog = makeCatalog(rand);
// Nothing else targets LOAD-GIFT, so every quote for it uses the welcome offer.
const welcome = {
  id: "LOAD-WELCOME",
  type: "once_per_customer_per_30_days",
  benefit: { type: "fixed_off", target: { sku: "LOAD-GIFT" }, amount: 1000 },
};
const giftCart = { lines: [{ sku: "LOAD-GIFT", category: "load", unitPrice: 2000, qty: 1 }] };

async function call(method, path, body) {
  const startedAt = performance.now();
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    replica: res.headers.get("x-replica"),
    body: text ? JSON.parse(text) : null,
    startedAt,
    ms: performance.now() - startedAt,
  };
}

async function inPool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${message}`);
  if (!ok) failures.push(message);
};

// ---- setup: two versions, the first one active on both replicas -------------

const v1 = await call("POST", "/rule-sets", { rules: [...makeRules(rand, catalog, { count: ruleCount, prefix: "A" }), welcome] });
const v2 = await call("POST", "/rule-sets", { rules: [...makeRules(rand, catalog, { count: ruleCount, prefix: "B" }), welcome] });
if (v1.status !== 201 || v2.status !== 201) throw new Error(`could not create rule sets: ${v1.status} ${v2.status}`);
const [from, to] = [v1.body.version, v2.body.version];
await call("POST", `/rule-sets/${from}/publish`);
// Ten health checks in a row on the new version: with round robin, that's every replica.
for (let streak = 0; streak < 10; await sleep(20)) {
  const h = await call("GET", "/health");
  streak = h.body.version === from ? streak + 1 : 0;
}
console.log(`rule sets ${from} -> ${to} (${ruleCount} rules each), ${concurrency} clients for ${seconds}s, publishing at ${seconds / 2}s`);

// ---- load, with a publish half way -----------------------------------------

const quotes = [];
const end = performance.now() + seconds * 1000;
let publish = null;
await Promise.all([
  ...Array.from({ length: concurrency }, async (_, w) => {
    const r = mulberry32(1000 + w);
    while (performance.now() < end) {
      const res = await call("POST", "/quotes", { cart: makeCart(r, catalog), context: makeContext(r) });
      quotes.push(res);
    }
  }),
  (async () => {
    await sleep((seconds * 1000) / 2);
    const sent = performance.now();
    const res = await call("POST", `/rule-sets/${to}/publish`);
    publish = { sent, done: performance.now(), status: res.status, replica: res.replica };
  })(),
]);

const ok = quotes.filter((q) => q.status === 201);
const ms = ok.map((q) => q.ms).sort((a, b) => a - b);
const byReplica = new Map();
for (const q of ok) byReplica.set(q.replica, (byReplica.get(q.replica) ?? 0) + 1);
console.log(
  `${quotes.length} quotes, ${(quotes.length / seconds).toFixed(0)}/s; latency ms p50 ${pct(ms, 0.5).toFixed(1)} p95 ${pct(ms, 0.95).toFixed(1)} p99 ${pct(ms, 0.99).toFixed(1)}; by replica ${JSON.stringify(Object.fromEntries(byReplica))}`,
);

check(ok.length === quotes.length, `every quote answered 201 (${quotes.length - ok.length} did not)`);
check(publish.status === 200, `publish of version ${to} answered ${publish.status} (served by ${publish.replica})`);
check(
  ok.every((q) => q.body.trace.version === q.body.version && (q.body.version === from || q.body.version === to)),
  "every quote priced under exactly one version, and only the two known ones",
);
check(
  ok.filter((q) => q.startedAt + q.ms < publish.sent).every((q) => q.body.version === from),
  "every quote finished before the publish was sent used the old version",
);
for (const replica of [...byReplica.keys()].sort()) {
  const mine = ok.filter((q) => q.replica === replica);
  const lastOld = Math.max(...mine.filter((q) => q.body.version === from).map((q) => q.startedAt));
  const lag = lastOld - publish.done;
  const after = mine.filter((q) => q.startedAt > publish.done + 5500);
  check(
    after.every((q) => q.body.version === to),
    `${replica}: last old-version quote started ${lag.toFixed(0)} ms after the publish returned; all later than 5.5s are new`,
  );
}

// ---- replay every quote ------------------------------------------------------

const replays = await inPool(ok, concurrency, (q) => call("GET", `/quotes/${q.body.id}/replay`));
check(
  replays.every((r, i) => r.status === 200 && r.body.identical === true && r.body.version === ok[i].body.version),
  `all ${replays.length} quotes replay bit for bit (${replays.filter((r) => r.body?.identical !== true).length} differ)`,
);

// ---- redemption race ---------------------------------------------------------

let crossReplica = 0;
let exactlyOne = 0;
for (let i = 0; i < races; i++) {
  const context = { customerId: `load-${runId}-${i}` };
  const [qa, qb] = await Promise.all([call("POST", "/quotes", { cart: giftCart, context }), call("POST", "/quotes", { cart: giftCart, context })]);
  const [ra, rb] = await Promise.all([
    call("POST", "/redemptions", { quoteId: qa.body.id }),
    call("POST", "/redemptions", { quoteId: qb.body.id }),
  ]);
  if (ra.replica !== rb.replica) crossReplica++;
  const winners = [ra, rb].filter((r) => r.status === 201 && r.body.claims.includes("LOAD-WELCOME"));
  const losers = [ra, rb].filter((r) => r.status === 201 && r.body.denied.includes("LOAD-WELCOME"));
  if (winners.length === 1 && losers.length === 1) exactlyOne++;
}
check(exactlyOne === races, `redemption race: exactly one of two got the offer in ${exactlyOne}/${races} (${crossReplica} on different replicas)`);

console.log(failures.length === 0 ? "\nall checks passed" : `\n${failures.length} check(s) failed`);
process.exitCode = failures.length === 0 ? 0 : 1;
