# P3 Promotion and Pricing Engine: Design

Status: draft for step 1 (written before any code). Items marked **[A#]** are my assumptions where the brief is silent; they are collected in section 8.

## 1. The hard core

Four things are hard here. Everything else (CRUD, routing, docker) is plumbing.

1. **Best-price search.** Choosing which promotions to apply is a weighted set-packing problem: every unit can be used by at most one non-stackable promotion, and every exclusivity group by at most one rule. Greedy fails (the shirts-and-cap cart: greedy 4000, optimum 3400). I use exact branch-and-bound with a deterministic node budget.
2. **Exact money.** Order-level discounts must be split across lines in integer minor units, summing exactly, so a partial return refunds the right amount.
3. **Versions without mixing.** Rule sets are published atomically, each quote is priced under exactly one version, and replay must reproduce it bit-for-bit.
4. **Once-per-30-days across replicas.** Two branches redeeming for the same customer in the same second must produce exactly one success.

## 2. Components

```
            clients (app, till)
                   |
                 nginx  (round robin)
              /           \
        app replica 1   app replica 2        (identical, stateless apart from the rule cache)
        +-------------------------------+
        | api/     Express routes + Zod |
        | engine/  compile, solver,     |  <- pure functions, no db/http imports
        |          spread, trace        |
        | store/   SQL queries (pg)     |
        | snapshot holder (in memory)   |  <- LISTEN rules_changed + 5 s poll
        +-------------------------------+
              \           /
              PostgreSQL 16
   rule_sets, active_version, quotes, claims, redemptions
```

`engine/` takes `(compiledRules, cart, context)` and returns `{total, lines, trace}`. Being pure is what makes determinism, replay and property testing straightforward: same inputs, same output, no clock and no randomness inside.

## 3. Data model

```sql
rule_sets      (version int PK, rules jsonb NOT NULL, created_at timestamptz)   -- immutable, never updated or deleted
active_version (id bool PK DEFAULT true CHECK (id), version int REFERENCES rule_sets)  -- exactly one row
quotes         (id uuid PK, version int, cart jsonb, context jsonb, total bigint,
                lines jsonb, trace jsonb, created_at timestamptz)
claims         (id uuid PK, customer_id text, rule_id text, quote_id uuid,
                status text CHECK (status IN ('RESERVED','CONFIRMED')),
                created_at timestamptz DEFAULT now(), expires_at timestamptz)
redemptions    (id uuid PK, quote_id uuid UNIQUE, status text, final_total bigint, trace jsonb)
```

All money columns are integer minor units (`bigint`). Rules are stored as validated JSON; there is no per-rule table because a version is only ever read whole.

## 4. Pricing algorithm

**Compile (once per version per replica).** Validate the rules with Zod, sort them by (priority desc, id asc), and build indexes `sku -> rules` and `category -> rules`. A cart only looks at rules reachable from its SKUs and categories, plus order-level rules, so 500 active rules usually shrink to a handful.

**Candidates.** Each matched rule becomes candidate applications. A candidate is a multiset of SKUs it consumes (for example "2 x shirt, 1 x cap") plus the saving. Units of the same SKU at the same price are interchangeable **[A1]**, so the solver tracks remaining *counts* per SKU instead of individual units. This removes symmetric branches, which is the biggest single pruning win. Unit labels like `shirt#1` are assigned in canonical order only when the trace is built.

- percent_off / fixed_off on an item or category: one candidate per eligible SKU, consuming 1 unit, usable repeatedly.
- buy_x_get_y: candidates are multisets of x+y eligible units; the cheapest unit in the multiset is free.
- bundle_price: one candidate consuming the bundle's SKUs; saving = sum of gross prices minus bundle price.
- order_threshold: does not consume units; applies to the order **[A2]**.
- nth_visit_in_month and once_per_customer_per_30_days: an eligibility condition wrapped around an inner benefit (one of the above) **[A3]**.

A candidate with saving <= 0 is dropped and traced as `not_matched`.

**Split into components.** Union-find over SKUs: two SKUs join if some candidate uses both, or if their candidates share an exclusivity group. Each component is solved on its own and the results are added. A typical cart splits into several small problems instead of one big one.

**Branch-and-bound per component.** Depth-first over candidates in canonical order; at each step, either apply the candidate once more (if units and group allow) or move on. State = remaining SKU counts + set of exclusivity groups used.

- *Bound:* current saving + for each remaining unit, the best saving any single candidate could give per unit. This is an optimistic upper bound on saving; prune when it cannot beat the incumbent.
- *Incumbent seed:* a greedy solution, so a valid answer exists from node one.
- *Memoisation:* best achievable saving from a given state, keyed by (counts, groups used).
- *Node budget:* 50,000 nodes per quote **[A4]**. On exhaustion return the best solution found so far and set `trace.budgetExhausted = true`. The budget counts nodes, not milliseconds, so an exhausted search is still deterministic and replays identically. A time-based cutoff would break replay.

**Stackable rules** do not consume units. Their saving is computed on the gross unit price and added, and a unit's final price is clamped at 0 **[A5]**. They still take part in exclusivity groups, so they are included in the search as group-only choices.

**Tie-break.** If two solutions give the same total, compare their applied-rule lists sorted by (priority desc, id asc) lexicographically; the better list wins. This is an explicit comparator, not an accident of search order, so it holds even after I change the pruning. Pruning only discards branches that are strictly worse, so tied branches are never lost.

**Trace.** `{applied:[{rule, units, saving}], rejected:[{rule, reason}], version, budgetExhausted}`. Reasons: `not_matched`, `worse_total`, `exclusive_with:<rule>`, `limit_reached`, `budget_exhausted`.

## 5. Spreading discounts (exact money)

Order-level discount D is split across lines in proportion to each line's amount after item discounts, using largest remainder: give each line `floor(D * w_i / W)`, then hand the leftover units one at a time to the lines with the largest fractional parts, ties going to the later line. All arithmetic is integer (`BigInt` for the products to avoid overflow). Example: 1000 over three lines of 1000 gives 333, 333, 334. The same function spreads a bundle's saving across its units.

Each line in the quote stores `gross`, `itemDiscount`, `orderShare` and `net`. A returned line refunds its `net`: 1000 - 334 = 666 in the brief's example. Invariants checked by property tests: shares sum exactly to D, no share is negative, no share exceeds its line.

## 6. Consistency model

**Rule versions.** Publishing is one transaction: `UPDATE active_version SET version = $1` followed by `NOTIFY rules_changed`. The pointer flip is atomic in the database. Each replica holds one compiled snapshot in a variable; a request reads that variable once at the start and uses only it, so a quote can never mix versions. Replicas pick up the new version on NOTIFY, with a 5 s poll as backstop for a missed notification. So the guarantee is: **each quote is internally consistent with exactly one version and records it; replicas converge on the new version within about one poll interval.** A truly simultaneous switch on every replica would need coordination on every request, which conflicts with "pricing must not block on the database", so I chose bounded convergence deliberately.

**Replay.** `GET /quotes/:id/replay` loads the stored cart, context and version, compiles that version (cached in a small map of recent versions) and calls the same pure engine. Because the engine is pure and versions are immutable, the result is identical.

**Quotes are read-only.** `POST /quotes` never reads or writes claims. It writes one row (the quote itself) after pricing is done; that is the only database touch on the hot path.

**Redemptions (once per 30 days).** `POST /redemptions {quoteId}` runs one transaction per limited rule in the quote:

1. `SELECT pg_advisory_xact_lock(hashtextextended(customer_id || ':' || rule_id, 0))`
2. Check for a live claim: `status = 'CONFIRMED' AND created_at > now() - interval '30 days'`, or `status = 'RESERVED' AND expires_at > now()`.
3. If none, insert a RESERVED claim with `expires_at = now() + interval '15 minutes'` **[A6]**.

If any limited rule is denied, the cart is repriced under the quote's own version with that rule excluded, and the trace records it as `limit_reached`. `POST /redemptions/:id/confirm` moves RESERVED to CONFIRMED only if not expired; otherwise it returns 409.

Why this is safe across replicas: the advisory lock is held in Postgres, not in either replica, so both replicas serialise on the same key. Expiry is lazy: an expired RESERVED row is simply ignored by the check, so abandoned orders free the offer without any sweeper job or API call. All times use the database clock (`now()`), so replica clock skew does not matter.

## 7. Failure modes

| Failure | Handling |
|---|---|
| Replica misses a NOTIFY (connection drop) | 5 s poll of `active_version` catches up |
| Bad rule JSON | Rejected by Zod at `POST /rule-sets`; publish compiles first and refuses to flip the pointer on error |
| Replica fails to compile a new version | Keeps serving the old snapshot, logs, retries on next poll |
| Adversarial cart blows up the search | Node budget caps work; best-so-far is returned and flagged |
| Database down | Quotes return 503 (they must be stored to be replayable). Redemptions fail closed: no offer is granted without a claim |
| Order abandoned after reserving | RESERVED expires after 15 min and stops counting |
| Confirm arrives after expiry | 409; client must redeem again |
| Client retries a redemption | `redemptions.quote_id` is UNIQUE, so the retry returns the existing result |
| App crashes mid-redemption | Transaction rolls back; `xact` advisory lock is released automatically |
| Advisory-lock hash collision | Two unrelated keys serialise briefly; correctness unaffected |

## 8. Assumptions

- **[A1]** Units of the same SKU in one cart have the same price and are interchangeable.
- **[A2]** `order_threshold` compares against the **gross** subtotal (before item discounts). This keeps components independent; comparing against the net subtotal would couple every component to the threshold. At most one non-stackable order-level rule applies; stackable ones add.
- **[A3]** `nth_visit_in_month`: the caller sends `visitNumberThisMonth` in the request context (the till or app knows the loyalty account). It is stored with the quote so replay is deterministic. Trade-off: the engine trusts the caller; in production this would come from a loyalty service cache. Pricing stays DB-free either way.
- **[A4]** Node budget is 50,000 per quote, to be tuned in step 8 against the 50 ms p95 target.
- **[A5]** Stackable savings are computed on the gross price and are additive, not compounding.
- **[A6]** RESERVED claims live 15 minutes. The 30-day window is measured from the claim's `created_at`.
- **[A7]** Single currency; at most 20 units per line (so at most about 600 units per cart).
- **[A8]** Time budget: not fixed yet. I plan as if this were the original 24-hour take-home and cut in the order in section 9 if time runs short.

## 9. Deliberately left out (and cut order)

Out of scope: authentication, tax, multi-currency, rule start/end dates, a returns API (refund amounts are derivable from stored line `net`), clawing back a threshold discount when a return drops the order below it, the Level 3 "rule simulation" feature, and a rule-editing UI.

If time runs short, cut in this order and record the cut here: (1) memoisation and component splitting (correctness stays, latency suffers), (2) the publish-mid-load harness, (3) nginx with 2 replicas (single replica still shows the advisory lock is DB-side). Level 1 (all rule types, exclusivity, golden carts, trace) is never cut.
