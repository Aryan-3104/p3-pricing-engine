/** Stores a priced quote: what was asked, under which version, and the full answer. */
export async function insertQuote(db, { version, cart, context, result }) {
  const { rows } = await db.query(
    `INSERT INTO quotes (version, cart, context, subtotal, item_discount, order_discount, total, lines, trace)
     VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
     RETURNING id, created_at`,
    [
      version,
      JSON.stringify(cart),
      JSON.stringify(context),
      result.subtotal,
      result.itemDiscount,
      result.orderDiscount,
      result.total,
      JSON.stringify(result.lines),
      JSON.stringify(result.trace),
    ],
  );
  return { id: rows[0].id, createdAt: rows[0].created_at };
}

/** The stored quote, with `result` shaped exactly like the engine's output. */
export async function getQuote(db, id) {
  const { rows } = await db.query("SELECT * FROM quotes WHERE id = $1", [id]);
  const q = rows[0];
  if (!q) return null;
  return {
    id: q.id,
    createdAt: q.created_at,
    version: q.version,
    cart: q.cart,
    context: q.context,
    result: {
      version: q.version,
      subtotal: q.subtotal,
      itemDiscount: q.item_discount,
      orderDiscount: q.order_discount,
      total: q.total,
      lines: q.lines,
      trace: q.trace,
    },
  };
}
