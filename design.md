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

## 10. As built

Notes added after building, to record where the implementation departs from the draft above and what was measured. Sections 1 to 9 are left as written.

### Amendments

- **Tie-break.** The draft compares applied-rule lists. The comparator (`compareSolutions` in `src/engine/price.js`) uses these keys in order:
  1. lower total;
  2. *if both totals are 0, the larger item saving*;
  3. more applications of better-ranked rules, compared rank by rank (the same as comparing the sorted lists; an order rule with nothing left to take doesn't count);
  4. fewer group-only choices, then better-ranked ones;
  5. the multiplicity vector.

  Key 2 is new. When an order discount covers whatever is left, many item solutions tie at 0. Without key 2 a weaker, better-ranked item deal plus the voucher would beat a stronger deal that makes the voucher unnecessary. With key 2, within one choice of group-only rules, keys 1 and 2 reduce to "largest item saving". That keeps each search a plain maximisation that splits into components.
- **[A2], percent orders.** A percent `order_threshold` is also taken of the gross subtotal.
- **Stackable** is accepted only on `percent_off`, `fixed_off` and `order_threshold`, or a wrapper around one of them. A stackable bundle or buy-x-get-y would still have to consume units.
- **Group-only choices.** A stackable or order-level rule whose exclusivity group no other matched rule uses is simply on (or, for non-stackable order rules, simply a candidate). The ones that share a group become choices:
  - A config is a subset of the contested stackables, times "no group for an order rule, or one of the groups that contested order rules are in". Each config runs one search.
  - Every order rule that leaves the same item problem is scored on that search's result: the free ones on the config with no group taken, and those of the chosen group on its config.
  - An order rule that saves no more than a better-ranked one in the same set is dropped, since it can never win.
  - Configs are searched best-first by a lower bound on their total, and the loop stops once the next bound is above the best total found. Ties are still searched, so this is exact.
  - At most 256 configs. Past that, the lowest-ranked stackables stay off and the result is flagged.
- **Search details.**
  - The memo stores an upper bound per state (position, counts, group owners), not an exact best: a pruned subtree has no exact best.
  - Among candidates using exactly the same units without a group, only the best one is kept.
  - A group only one rule uses is dropped from the search.
  - Component answers are cached per quote by signature, so parts that don't change between configs are solved once.
- **buy_x_get_y.** At most 500 multisets per rule. Past that, the rule uses price-ordered windows (sort and group) and the result is flagged in `trace.budgetExhausted`, which means "not proven optimal" whatever the cause. On adversarial single-category carts the totals matched those from a 2000 cap, at 3 to 20 times less latency.
- **Data model.**
  - `quotes` also stores subtotal and both discounts.
  - `active_version` exists from the start with a NULL version, and quotes answer 503 until the first publish.
  - A trigger refuses UPDATE and DELETE on `rule_sets`.
  - `claims` has `redemption_id` and an `EXPIRED` status.
  - `redemptions` stores the final lines, the denied rules and `expires_at`.
- **Redemptions are one transaction, not one per limited rule.**
  - Lock the quote, then every limited rule the cart can reach (not just the ones the quote used, because a reprice can switch to another), in ascending lock-key order so concurrent redemptions can't deadlock. Then check, reprice if needed, and insert.
  - Confirm takes the same locks. Otherwise a claim could be confirmed just after it lapsed, while someone else was claiming the rule.
  - Liveness uses `clock_timestamp()`, not `now()`: `now()` is the transaction start, which can be well before a lock was granted.
  - Instead of `UNIQUE (quote_id)`, a partial unique index allows one *live* redemption per quote. A retry still gets the same redemption, and a quote whose reservation lapsed can be redeemed again.
- **Publish** answers 422 for a stored version that doesn't compile, and leaves the pointer alone. Rolling back is publishing an older version.

### Measured [A4]

On a 12-core laptop, with generated data (`scripts/generate.js`: 200 skus, 20 categories, a mix of every rule type, 20% of rules in 25 groups, 12% of eligible rules stackable), 5000 carts and the default seed (42) unless noted:

| | |
|---|---|
| engine, 500 rules | p50 0.16 ms, p95 1.3 ms, p99 3.3 ms, max 15 ms; largest search 20,358 nodes (p99 621); none flagged |
| engine, 1000 rules | p95 25 ms; 35% flagged, all by the 256-config cap |
| engine, 2000 rules | p95 109 ms; 89% flagged, all by the 256-config cap: every group is crowded |
| engine, seed 7 | 500 rules: 9 carts flagged, all by the node budget; 1000 rules: p95 69 ms, 7% flagged (264 carts by the node budget, 98 by the config cap) |
| stack through nginx, 4 clients | 439 quotes/s, p50 6.3 ms, p95 23 ms, p99 50 ms |
| stack, 32 clients | 580 to 630 quotes/s over two runs, both replicas CPU-bound |
| publish mid-load | the second replica switched within 10 ms (300 ms with both replicas saturated), by NOTIFY; every quote replayed identically |
| redemption race | 50 of 50 cross-replica races gave the offer to exactly one redemption |

The node budget stays at 50,000. At the 500-rule target, p95 is far below 50 ms and the budget rarely runs out: never with the default seed, for 9 of 5000 carts with seed 7. Larger rule sets flag more carts, and how many depends heavily on the rule set: with the default seed every flagged cart at 1000 and 2000 rules hit the config cap, while with seed 7 at 1000 rules most ran out of nodes instead. Folding the group-only choices into the search would be the next step for the cap.

### Cuts

None of the section 9 list was cut: memoisation and component splitting, the publish-mid-load harness and nginx with two replicas are all in.
