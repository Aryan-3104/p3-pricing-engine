# P3 Promotion and Pricing Engine

Prices a cart against a versioned set of promotion rules and always returns the best price for the customer, with a trace explaining every rule that was or wasn't applied.

Work in progress. See [design.md](design.md) for the design.

## Layout

```
src/engine   pure pricing engine (no db / http imports)
src/store    postgres queries
src/api      express routes
test         unit, property, golden and integration tests
```
