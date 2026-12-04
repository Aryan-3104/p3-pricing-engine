# P3 Promotion and Pricing Engine

Prices a cart against a versioned set of promotion rules and returns the best price for the customer, with a trace that says why each rule the cart could reach was or wasn't applied. Rule sets are immutable versions published atomically, every quote can be replayed bit for bit, and once-per-30-days offers hold across replicas.

The design, its assumptions and the notes on what changed while building it are in [design.md](design.md).

## Quick start

```sh
docker compose up -d --build     # postgres 16, two app replicas, nginx on http://localhost:8088
```

The examples are for a POSIX shell (bash, zsh, Git Bash, WSL). In Windows PowerShell, `curl` is `Invoke-WebRequest` and even `curl.exe` loses the double quotes inside the JSON, so use Git Bash or the PowerShell version below.

```sh
# store a rule set; the response gives its version (1 on a fresh database)
curl -s localhost:8088/rule-sets -H 'content-type: application/json' -d '{"rules": [
  {"id": "BUNDLE-2SHIRT-CAP", "type": "bundle_price", "items": [{"sku": "shirt", "qty": 2}, {"sku": "cap", "qty": 1}], "price": 4000},
  {"id": "SHIRT-20", "type": "percent_off", "target": {"sku": "shirt"}, "percent": 20},
  {"id": "CAP-800", "type": "fixed_off", "target": {"sku": "cap"}, "amount": 800},
  {"id": "WELCOME", "type": "once_per_customer_per_30_days", "benefit": {"type": "order_threshold", "minSubtotal": 3000, "amount": 300}}
]}'
curl -s -X POST localhost:8088/rule-sets/1/publish        # make version 1 active

# price a cart (money is integer minor units)
curl -s localhost:8088/quotes -H 'content-type: application/json' -d '{
  "cart": {"lines": [
    {"sku": "shirt", "category": "apparel", "unitPrice": 2000, "qty": 2},
    {"sku": "cap", "category": "accessories", "unitPrice": 1000, "qty": 1}]},
  "context": {"customerId": "c-42"}}'
# -> total 3100: SHIRT-20 on both shirts, CAP-800 and WELCOME (the bundle, the biggest single saving, would give 3700)

curl -s localhost:8088/quotes/<id>/replay                 # same cart, same version: "identical": true
curl -s localhost:8088/redemptions -H 'content-type: application/json' -d '{"quoteId": "<id>"}'
curl -s -X POST localhost:8088/redemptions/<redemption id>/confirm
```

<details>
<summary>The same in Windows PowerShell</summary>

```powershell
$api = "http://localhost:8088"
$rules = '{"rules": [
  {"id": "BUNDLE-2SHIRT-CAP", "type": "bundle_price", "items": [{"sku": "shirt", "qty": 2}, {"sku": "cap", "qty": 1}], "price": 4000},
  {"id": "SHIRT-20", "type": "percent_off", "target": {"sku": "shirt"}, "percent": 20},
  {"id": "CAP-800", "type": "fixed_off", "target": {"sku": "cap"}, "amount": 800},
  {"id": "WELCOME", "type": "once_per_customer_per_30_days", "benefit": {"type": "order_threshold", "minSubtotal": 3000, "amount": 300}}
]}'
$cart = '{
  "cart": {"lines": [
    {"sku": "shirt", "category": "apparel", "unitPrice": 2000, "qty": 2},
    {"sku": "cap", "category": "accessories", "unitPrice": 1000, "qty": 1}]},
  "context": {"customerId": "c-42"}}'

$rs = Invoke-RestMethod "$api/rule-sets" -Method Post -ContentType application/json -Body $rules
Invoke-RestMethod "$api/rule-sets/$($rs.version)/publish" -Method Post
$q = Invoke-RestMethod "$api/quotes" -Method Post -ContentType application/json -Body $cart
$q.total                                                      # 3100
(Invoke-RestMethod "$api/quotes/$($q.id)/replay").identical   # True
$r = Invoke-RestMethod "$api/redemptions" -Method Post -ContentType application/json -Body (@{ quoteId = $q.id } | ConvertTo-Json)
(Invoke-RestMethod "$api/redemptions/$($r.id)/confirm" -Method Post).status   # CONFIRMED
```

</details>

Quote the same cart for `c-42` again and it still comes to 3100, because a quote doesn't check claims. Redeem that second quote, though, and the redemption is repriced without `WELCOME`: total 3400, `denied: ["WELCOME"]`, and its trace gives `limit_reached`. A confirmed claim holds for 30 days from its redemption; an unconfirmed one lapses after 15 minutes. Redeeming the first quote again just returns its existing redemption.

## Rules

Every rule has an `id` (up to 64 letters, digits and `_ . : -`) and optionally `priority` (higher wins ties, default 0; between equal priorities the id that sorts first wins), `stackable` (default false), `exclusivityGroup` (at most one rule per group applies to a cart) and `description`.

| type | fields | meaning |
|---|---|---|
| `percent_off` | `target`, `percent` | percent (1 to 100) off each targeted unit, rounded down to the minor unit |
| `fixed_off` | `target`, `amount` | amount off each targeted unit, never below zero |
| `buy_x_get_y` | `target`, `buy`, `get` | in each group of buy + get targeted units (at most 10), the `get` cheapest are free |
| `bundle_price` | `items: [{sku, qty}]`, `price` | those units together for `price` |
| `order_threshold` | `minSubtotal`, `amount` or `percent` | off the order once the gross subtotal reaches `minSubtotal`; a percent is of the gross subtotal too |
| `nth_visit_in_month` | `nth`, `benefit` | the inner benefit, on the customer's nth visit this month (when `context.visitNumberThisMonth` equals `nth`) |
| `once_per_customer_per_30_days` | `benefit` | the inner benefit, once per customer per 30 days: it needs `context.customerId`, and redemption enforces the limit |

`target` is `{"sku": ...}` or `{"category": ...}`. A unit is used by at most one non-stackable rule. Stackable rules (`percent_off`, `fixed_off`, `order_threshold`, or a wrapper around one of them) add on top, computed on the gross price, and never take a unit or the order below zero. At most one non-stackable order-level rule applies.

A cart has 1 to 30 lines, one per sku, each with `sku`, `category`, `unitPrice` and `qty` (1 to 20). `context` is optional and takes `customerId` and `visitNumberThisMonth`. Anything else gets a 400, and so does a rule set of more than 2000 rules or an amount over 10^10 minor units.

## How a cart is priced

The engine in [src/engine](src/engine) is pure: no clock, no randomness, no I/O. That is what makes replay and property testing straightforward.

1. Rules reachable from the cart's skus and categories, plus order-level rules, are turned into candidate applications ("2 x shirt + 1 x cap saves 1000").
2. Picking candidates is weighted set packing, solved exactly with branch and bound over remaining unit counts per sku. The search uses a greedy seed, an optimistic per-unit bound, a memo of state bounds, dominance pruning, and a split into independent components.
3. Stackable and order-level rules don't use units, only exclusivity groups, so they are enumerated as choices around the search.
4. Ties are settled by an explicit comparator (lower total; at a total of zero, the larger item saving; then better-ranked rules), never by search order.
5. The search has a deterministic node budget (50,000 per quote). If the budget runs out, the best answer found so far is returned with `trace.budgetExhausted: true`, and it still replays identically.
6. Order discounts are spread over lines in integer minor units by largest remainder, so a returned line refunds exactly its `net`.

The trace lists every rule the cart could reach: `applied`, with the units each rule took and its saving, and `rejected`, with a reason: `not_matched`, `worse_total`, `exclusive_with:<rule>`, `limit_reached` or `budget_exhausted`.

## API

| Method | Path | |
|---|---|---|
| POST | `/rule-sets` | store `{rules}` as a new immutable version (400 with the issues if invalid) |
| GET | `/rule-sets/active` | the active version and its rules (404 before the first publish) |
| GET | `/rule-sets/:version` | any stored version |
| POST | `/rule-sets/:version/publish` | make a version active, also to roll back (compiles first; 422 if it doesn't) |
| POST | `/quotes` | price `{cart, context}` under the active version and store the quote (503 before the first publish, and without a database: an unstored quote can't be replayed) |
| GET | `/quotes/:id` | a stored quote |
| GET | `/quotes/:id/replay` | price the stored cart again under the quote's own version and compare canonical hashes |
| POST | `/redemptions` | redeem `{quoteId}`: claim its once-per-30-days rules, repricing without any the customer already used (201; 200 with the same redemption on a retry) |
| GET | `/redemptions/:id` | a redemption: status, claims, denied rules, final lines and trace |
| POST | `/redemptions/:id/confirm` | RESERVED to CONFIRMED; 409 once the 15 minute reservation has lapsed |
| GET | `/health` | replica id, active version, database status |

Every response has an `X-Replica` header, so you can see the round robin.

## Consistency, briefly

- **Versions.** Publishing flips one pointer row and sends `NOTIFY` in one transaction. Each replica prices with one compiled snapshot that it reads once per request, so a quote never mixes versions. Replicas switch on `NOTIFY` and poll every 5 s as a backstop.
- **Replay.** The quote stores its cart, context and version. Versions never change (a trigger enforces it), so pricing again gives the same bytes.
- **Once per 30 days.** A redemption is one transaction. It locks the quote, then the cart's limited rules for that customer as Postgres advisory locks in a fixed order, checks for live claims, and reserves new ones for 15 minutes. Two replicas redeeming at the same moment serialise in the database, so exactly one gets the offer. Expired reservations simply stop counting; nothing sweeps them.

## Development

Needs Node 22 (22.12 or later) or Node 24, which the Docker image runs.

```sh
npm install
docker compose up -d db     # postgres only, on localhost:55432
npm start                   # one replica on :3000; reads .env if present (see .env.example)

npm test                                                         # unit, property, golden and API tests
TEST_DATABASE_URL=postgres://p3:p3@localhost:55432/p3 npm test   # plus the postgres integration tests
```

`npm test` doesn't read `.env`. In PowerShell, set the variable first: `$env:TEST_DATABASE_URL = "postgres://p3:p3@localhost:55432/p3"; npm test`.

The integration tests create and drop their own schema, so any Postgres 16 you can create schemas in will do. They cover publish and NOTIFY across two replicas, the poll backstop, replay across versions, refusing to publish a version that doesn't compile, and the redemption race between two replicas with separate connection pools.

The search is checked against an exhaustive reference on 1,000 random small carts per run, 600 of them tie-heavy, and against the golden carts in [test/golden](test/golden).

## Measuring

```sh
# engine only, in process
node scripts/bench.js [--rules 500] [--carts 5000] [--seed 42]

# against the running stack
node scripts/load.js [--seconds 20] [--concurrency 32] [--rules 500] [--races 50] [--url http://localhost:8088]
```

`load.js` sends quotes through nginx from concurrent clients and publishes a new rule set halfway through. It then checks that every quote used exactly one version, that both replicas switched, and that every quote replays identically. Finally it races two redemptions per customer across the replicas. Numbers from a laptop (12 cores, Docker Desktop):

| | |
|---|---|
| engine, 500 rules, 5000 carts | p50 0.16 ms, p95 1.3 ms, p99 3.3 ms, max 15 ms; no search cut short (default seed) |
| stack, 4 clients | 439 quotes/s, p50 6.3 ms, p95 23 ms, p99 50 ms, every quote replayed identically |
| stack, 32 clients | 580 to 630 quotes/s over two runs, p50 43 to 44 ms, p95 118 to 134 ms; both replicas CPU-bound |
| publish mid-load | the other replica switched within 10 ms of the publish returning, within 300 ms with both replicas saturated (NOTIFY; the poll was never needed) |
| redemption race | exactly one of two got the offer in 50 of 50 races across replicas |

## Known limits

- Stackable rules that share an exclusivity group with something else are on/off choices, enumerated outside the search. A cart is limited to 256 combinations. Past that, the lowest-ranked such rules stay off and the result is flagged as not proven optimal. With the generated data this never happens at 500 rules. At 1000 rules it flags 35% of carts with the default seed (2% with `--seed 7`), and 89% at 2000 rules, where every exclusivity group is crowded. Folding these choices into the search itself would remove the limit.
- The node budget can also run out, leaving the best answer found, flagged. With the default seed it never does at 500 rules (the largest search takes 20,358 of the 50,000 nodes); with `--seed 7` it does for 9 of 5000 carts at 500 rules and 264 at 1000.
- `buy_x_get_y` over a large category is limited to 500 candidate multisets per rule. Beyond that it uses price-ordered windows (sort and group) and flags the result.
- Out of scope, as in the design: authentication, tax, multiple currencies, rule start and end dates, a returns API.

## Layout

```
src/engine          pure pricing engine (no db / http imports)
src/store           postgres queries and the migrations runner
src/api             express routes and canonical JSON for replay hashes
src/server.js       entry point: config from the environment, migrations, then listen
src/snapshot.js     the replica's compiled rule sets (LISTEN + poll)
src/redemptions.js  redeem and confirm, one transaction each
src/log.js          logger: one JSON object per line
migrations          SQL, applied in order on boot
docker              nginx config
scripts             data generator, benchmark, load test
test                unit, property, golden, API and integration tests
```
