// Data ingestion: customers and orders enter the CRM here.
//
// Both endpoints accept a single object or a batch (array, ≤1000/request)
// and are idempotent so a source-system export can be re-POSTed safely:
//   - customers upsert on email (the natural key)
//   - orders dedupe on caller-supplied external_id when provided
// Batches are atomic — either every row lands or none do — so a partial
// failure never leaves the caller guessing what got in.
import { Hono } from "hono";
import { z } from "zod";
import { pool } from "../db/client.js";

export const ingestRoute = new Hono();

const MAX_BATCH = 1000;

const customerSchema = z.object({
  name: z.string().trim().min(1),
  email: z.string().trim().email(),
  phone: z.string().trim().min(5),
  age: z.number().int().min(13).max(120),
  city: z.string().trim().min(1),
  state: z.string().trim().min(1).optional(),
  country: z.string().trim().min(1).optional(),
  address: z.string().trim().min(1).optional(),
});

const orderSchema = z
  .object({
    customer_id: z.number().int().positive().optional(),
    customer_email: z.string().trim().email().optional(),
    amount: z.number().positive(),
    category: z.string().trim().min(1),
    order_date: z
      .string()
      .refine((s) => !Number.isNaN(Date.parse(s)), "order_date must be an ISO date")
      .optional(),
    external_id: z.string().trim().min(1).optional(),
  })
  .refine((o) => o.customer_id || o.customer_email, {
    message: "customer_id or customer_email is required",
  });

// Normalize "one object or an array" into a validated batch, or a 400 payload.
function parseBatch<T>(schema: z.ZodType<T>, body: unknown):
  | { ok: true; rows: T[] }
  | { ok: false; error: string } {
  const items = Array.isArray(body) ? body : [body];
  if (items.length === 0) return { ok: false, error: "empty batch" };
  if (items.length > MAX_BATCH) return { ok: false, error: `max ${MAX_BATCH} rows per request` };
  const rows: T[] = [];
  for (let i = 0; i < items.length; i++) {
    const r = schema.safeParse(items[i]);
    if (!r.success)
      return { ok: false, error: `row ${i}: ${r.error.issues[0]?.message ?? "invalid"}` };
    rows.push(r.data);
  }
  return { ok: true, rows };
}

// POST /ingest/customers — upsert on email.
ingestRoute.post("/customers", async (c) => {
  const body = await c.req.json().catch(() => null);
  const batch = parseBatch(customerSchema, body);
  if (!batch.ok) return c.json({ error: batch.error }, 400);

  // Last occurrence of a duplicated email within one batch wins (ON CONFLICT
  // can't touch the same row twice in a single statement).
  const byEmail = new Map(batch.rows.map((r) => [r.email.toLowerCase(), r]));
  const rows = [...byEmail.values()];

  const vals: string[] = [];
  const params: unknown[] = [];
  for (const r of rows) {
    const b = params.length;
    vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`);
    params.push(r.name, r.email.toLowerCase(), r.phone, r.age, r.city, r.state ?? null, r.country ?? null, r.address ?? null);
  }
  const res = await pool.query<{ inserted: boolean }>(
    `insert into customers (name,email,phone,age,city,state,country,address)
     values ${vals.join(",")}
     on conflict (email) do update set
       name=excluded.name, phone=excluded.phone, age=excluded.age,
       city=excluded.city, state=excluded.state, country=excluded.country,
       address=excluded.address
     returning (xmax = 0) as inserted`,
    params,
  );
  const created = res.rows.filter((r) => r.inserted).length;
  return c.json({ ingested: res.rowCount, created, updated: (res.rowCount ?? 0) - created }, 201);
});

// POST /ingest/orders — insert, deduping on external_id when supplied.
// Rows may reference the customer by id or by email; unknown customers
// reject the whole batch so bad data is surfaced, not silently dropped.
ingestRoute.post("/orders", async (c) => {
  const body = await c.req.json().catch(() => null);
  const batch = parseBatch(orderSchema, body);
  if (!batch.ok) return c.json({ error: batch.error }, 400);

  const client = await pool.connect();
  try {
    await client.query("begin");

    // Resolve emails → ids in one round trip.
    const emails = [...new Set(
      batch.rows.filter((r) => !r.customer_id && r.customer_email)
        .map((r) => r.customer_email!.toLowerCase()),
    )];
    const idByEmail = new Map<string, number>();
    if (emails.length > 0) {
      const found = await client.query<{ id: number; email: string }>(
        "select id, email from customers where email = any($1)",
        [emails],
      );
      for (const r of found.rows) idByEmail.set(r.email, Number(r.id));
    }

    const ids = batch.rows.filter((r) => r.customer_id).map((r) => r.customer_id!);
    const knownIds = new Set<number>();
    if (ids.length > 0) {
      const found = await client.query<{ id: number }>(
        "select id from customers where id = any($1)",
        [[...new Set(ids)]],
      );
      for (const r of found.rows) knownIds.add(Number(r.id));
    }

    const vals: string[] = [];
    const params: unknown[] = [];
    for (let i = 0; i < batch.rows.length; i++) {
      const r = batch.rows[i];
      const customerId = r.customer_id ?? idByEmail.get(r.customer_email!.toLowerCase());
      if (!customerId || (r.customer_id && !knownIds.has(r.customer_id))) {
        await client.query("rollback");
        return c.json(
          { error: `row ${i}: unknown customer ${r.customer_id ?? r.customer_email}` },
          400,
        );
      }
      const b = params.length;
      vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5})`);
      params.push(customerId, r.amount, r.category, r.order_date ?? new Date().toISOString(), r.external_id ?? null);
    }

    const res = await client.query(
      `insert into orders (customer_id, amount, category, order_date, external_id)
       values ${vals.join(",")}
       on conflict (external_id) where external_id is not null do nothing
       returning id`,
      params,
    );
    await client.query("commit");
    const ingested = res.rowCount ?? 0;
    return c.json({ ingested, deduplicated: batch.rows.length - ingested }, 201);
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
});
