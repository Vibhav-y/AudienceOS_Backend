import { Hono } from "hono";
import { query } from "../db/client.js";
import { ValidationError } from "../segments/validate.js";
import { customerCount, customerSelect } from "../segments/compile.js";

export const segmentsRoute = new Hono();

// Preview an audience without persisting — size + a small sample.
// This is what the agent's resolve_segment tool and the UI both call.
segmentsRoute.post("/preview", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  try {
    const cnt = customerCount(body.filter);
    const { rows } = await query<{ count: number }>(cnt.where, cnt.params);

    const sel = customerSelect(
      body.filter,
      "c.id, c.name, c.city, c.total_spent, c.last_order_date",
    );
    const sample = await query(sel.where + " ORDER BY c.total_spent DESC LIMIT 10", sel.params);

    return c.json({ audience_count: rows[0].count, sample: sample.rows });
  } catch (e) {
    if (e instanceof ValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

// Persist a named segment, storing its filter and a snapshot audience_count.
segmentsRoute.post("/", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!body.name) return c.json({ error: "name is required" }, 400);
  try {
    const cnt = customerCount(body.filter);
    const { rows } = await query<{ count: number }>(cnt.where, cnt.params);
    const inserted = await query(
      `insert into segments (name, filter_dsl, audience_count)
       values ($1, $2, $3) returning *`,
      [body.name, JSON.stringify(body.filter), rows[0].count],
    );
    return c.json(inserted.rows[0], 201);
  } catch (e) {
    if (e instanceof ValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

segmentsRoute.get("/", async (c) => {
  const { rows } = await query("select * from segments order by created_at desc");
  return c.json(rows);
});

segmentsRoute.get("/:id", async (c) => {
  const { rows } = await query("select * from segments where id = $1", [
    c.req.param("id"),
  ]);
  if (rows.length === 0) return c.json({ error: "not found" }, 404);
  return c.json(rows[0]);
});
