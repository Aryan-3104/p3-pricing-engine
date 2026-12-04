# P3 Promotion and Pricing Engine

Prices a cart against a versioned set of promotion rules and always returns the best price for the customer, with a trace explaining every rule that was or wasn't applied.

Work in progress. See [design.md](design.md) for the design.

## Running locally

```sh
docker compose up -d db   # postgres 16 on localhost:55432
npm install
npm start                 # API on :3000; applies migrations on boot
```

Configuration is by environment (or a `.env` file, see [.env.example](.env.example)): `DATABASE_URL`, `PORT`, `REPLICA_ID`, `RULES_POLL_MS`.

## API so far

| Method | Path | |
|---|---|---|
| POST | `/rule-sets` | store a rule set as a new immutable version (400 with issues if invalid) |
| GET | `/rule-sets/active` | the active version and its rules |
| GET | `/rule-sets/:version` | any stored version |
| POST | `/rule-sets/:version/publish` | make a version active (compiles first; 422 if it doesn't) |
| POST | `/quotes` | price `{ cart, context }` under the active version and store the quote |
| GET | `/quotes/:id` | a stored quote |
| GET | `/quotes/:id/replay` | price the stored cart again under the quote's own version and compare hashes |
| POST | `/redemptions` | redeem `{ quoteId }`: claim its once-per-30-days rules, repricing without any the customer already used (201; 200 with the same redemption on a retry) |
| GET | `/redemptions/:id` | a redemption: status, claims, denied rules, final lines and trace |
| POST | `/redemptions/:id/confirm` | RESERVED to CONFIRMED; 409 once the 15 minute reservation has lapsed |
| GET | `/health` | replica id, active version, database status |

Every response carries an `X-Replica` header.

## Tests

```sh
npm test                                                           # unit, property, golden and API tests
TEST_DATABASE_URL=postgres://p3:p3@localhost:55432/p3 npm test     # plus the postgres integration tests
```

## Layout

```
src/engine       pure pricing engine (no db / http imports)
src/store        postgres queries and migrations runner
src/api          express routes
src/snapshot.js  the replica's compiled rule sets (LISTEN + poll)
migrations       SQL migrations, applied in order on boot
scripts          data generator, benchmark and load scripts
test             unit, property, golden, API and integration tests
```
