import express from "express";
import { z } from "zod";
import { parseRuleSet, priceCart, quoteRequestSchema, RuleSetError } from "../engine/index.js";
import { silentLogger } from "../log.js";
import { confirm, redeem } from "../redemptions.js";
import { isUnavailable } from "../store/db.js";
import { getQuote, insertQuote } from "../store/quotes.js";
import { getRedemption } from "../store/redemptions.js";
import { getActiveRuleSet, getRuleSet, insertRuleSet, publish } from "../store/ruleSets.js";
import { sha256 } from "./canonical.js";

export class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const notFound = (what) => new HttpError(404, "not_found", { message: `${what} not found` });
const issuesOf = (zodError) => zodError.issues.map((i) => ({ path: i.path.join("."), message: i.message }));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function versionParam(raw) {
  if (!/^[1-9][0-9]{0,9}$/.test(raw) || Number(raw) > 2 ** 31 - 1) throw notFound(`rule set ${raw}`);
  return Number(raw);
}

function idParam(raw, what) {
  if (!UUID.test(raw)) throw notFound(`${what} ${raw}`);
  return raw.toLowerCase();
}

const redemptionRequestSchema = z.strictObject({ quoteId: z.string().regex(UUID, "must be a uuid") });

// A RESERVED redemption past its expiry is EXPIRED, whether or not anything has marked it yet.
const redemptionBody = (r) => ({
  id: r.id,
  quoteId: r.quoteId,
  status: r.lapsed ? "EXPIRED" : r.status,
  customerId: r.customerId,
  claims: r.claims,
  denied: r.denied,
  createdAt: r.createdAt,
  expiresAt: r.expiresAt,
  confirmedAt: r.confirmedAt,
  ...r.result,
});

/**
 * The HTTP API. Everything it needs comes in, so tests can run several
 * "replicas" side by side against one database.
 *
 * @param {{ pool: import("pg").Pool, snapshots: import("../snapshot.js").RuleSnapshots, replica: string, log?: object }} deps
 */
export function createApp({ pool, snapshots, replica, log = silentLogger }) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set("X-Replica", replica); // shows which replica behind the load balancer answered
    next();
  });
  app.use(express.json({ limit: "2mb" }));

  app.get("/health", async (req, res) => {
    let db = "up";
    try {
      await pool.query("SELECT 1");
    } catch {
      db = "down";
    }
    res.status(db === "up" ? 200 : 503).json({
      status: db === "up" ? "ok" : "degraded",
      replica,
      version: snapshots.current?.version ?? null,
      db,
    });
  });

  // ---- rule sets ------------------------------------------------------------

  app.post("/rule-sets", async (req, res) => {
    const rules = parseRuleSet(req.body); // throws RuleSetError -> 400
    const { version, createdAt } = await insertRuleSet(pool, rules);
    res.status(201).location(`/rule-sets/${version}`).json({ version, createdAt, active: false, ruleCount: rules.length });
  });

  app.get("/rule-sets/active", async (req, res) => {
    const rs = await getActiveRuleSet(pool);
    if (rs === null) throw new HttpError(404, "no_active_rule_set");
    res.json(rs);
  });

  app.get("/rule-sets/:version", async (req, res) => {
    const version = versionParam(req.params.version);
    const rs = await getRuleSet(pool, version);
    if (rs === null) throw notFound(`rule set ${version}`);
    res.json(rs);
  });

  // Compile first: a version that doesn't compile never becomes active.
  app.post("/rule-sets/:version/publish", async (req, res) => {
    const version = versionParam(req.params.version);
    let rs;
    try {
      rs = await snapshots.compiled(version);
    } catch (err) {
      if (err instanceof RuleSetError) throw new HttpError(422, "rule_set_does_not_compile", { issues: err.issues });
      throw err;
    }
    if (rs === null) throw notFound(`rule set ${version}`);
    const { publishedAt } = await publish(pool, version);
    await snapshots.refresh(); // this replica switches now, the others on NOTIFY
    log.info("published rule set", { version });
    res.json({ version, active: true, publishedAt });
  });

  // ---- quotes ---------------------------------------------------------------

  app.post("/quotes", async (req, res) => {
    const parsed = quoteRequestSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "invalid_request", { issues: issuesOf(parsed.error) });
    const { cart, context } = parsed.data;

    const snapshot = snapshots.current; // read once: the whole quote uses this one version
    if (snapshot === null) throw new HttpError(503, "no_active_rule_set");
    const result = priceCart(snapshot.rs, cart, context);

    // The only database touch on this path. No row, no quote: it must be replayable.
    const { id, createdAt } = await insertQuote(pool, { version: snapshot.version, cart, context, result });
    res.status(201).location(`/quotes/${id}`).json({ id, createdAt, ...result });
  });

  app.get("/quotes/:id", async (req, res) => {
    const q = await getQuote(pool, idParam(req.params.id, "quote"));
    if (q === null) throw notFound(`quote ${req.params.id}`);
    res.json({ id: q.id, createdAt: q.createdAt, cart: q.cart, context: q.context, ...q.result });
  });

  // Prices the stored cart again under the quote's own version and compares.
  app.get("/quotes/:id/replay", async (req, res) => {
    const q = await getQuote(pool, idParam(req.params.id, "quote"));
    if (q === null) throw notFound(`quote ${req.params.id}`);
    const rs = await snapshots.compiled(q.version);
    const replayed = priceCart(rs, q.cart, q.context);
    const storedHash = sha256(q.result);
    const replayHash = sha256(replayed);
    res.json({ id: q.id, version: q.version, identical: storedHash === replayHash, storedHash, replayHash, result: replayed });
  });

  // ---- redemptions ----------------------------------------------------------

  // 201 for a new redemption, 200 with the existing one on a retry.
  app.post("/redemptions", async (req, res) => {
    const parsed = redemptionRequestSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "invalid_request", { issues: issuesOf(parsed.error) });
    const quoteId = parsed.data.quoteId.toLowerCase();
    const out = await redeem({ pool, snapshots, quoteId });
    if (out === null) throw notFound(`quote ${quoteId}`);
    res
      .status(out.created ? 201 : 200)
      .location(`/redemptions/${out.redemption.id}`)
      .json(redemptionBody(out.redemption));
  });

  app.get("/redemptions/:id", async (req, res) => {
    const id = idParam(req.params.id, "redemption");
    const r = await getRedemption(pool, id);
    if (r === null) throw notFound(`redemption ${id}`);
    res.json(redemptionBody(r));
  });

  app.post("/redemptions/:id/confirm", async (req, res) => {
    const id = idParam(req.params.id, "redemption");
    const out = await confirm({ pool, redemptionId: id });
    if (out === null) throw notFound(`redemption ${id}`);
    if (out.outcome === "expired") {
      throw new HttpError(409, "reservation_expired", { redemption: redemptionBody(out.redemption) });
    }
    res.json(redemptionBody(out.redemption));
  });

  // ---- errors ---------------------------------------------------------------

  app.use((req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  // Four arguments is what makes this an error handler for express.
  app.use((err, req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, ...err.extra });
    if (err instanceof RuleSetError) return res.status(400).json({ error: "invalid_rule_set", issues: err.issues });
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "invalid_json" });
    if (err.type === "entity.too.large") return res.status(413).json({ error: "too_large" });
    if (isUnavailable(err)) {
      log.warn("database unavailable", { path: req.path, err: err.message });
      return res.status(503).json({ error: "database_unavailable" });
    }
    log.error("unhandled error", { path: req.path, err: err.stack ?? String(err) });
    return res.status(500).json({ error: "internal" });
  });

  return app;
}
