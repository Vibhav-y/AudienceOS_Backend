// Receipt state machine: ingests engagement callbacks from the channel
// service and updates communication state. Built to survive what real
// provider webhooks do — duplicates and out-of-order arrival.
//
//   1. Insert the event with ON CONFLICT (idempotency_key) DO NOTHING.
//      A duplicate inserts nothing → short-circuit (true idempotency).
//   2. Advance communications.status ONLY if the event's rank exceeds the
//      current rank (monotonic; late/out-of-order events can't downgrade).
//   3. On 'converted', record an attributed order — closing the
//      "this order came from this communication" loop exactly once.
//
// PERFORMANCE: a campaign launch produces a storm of these callbacks. The
// whole state machine therefore runs as ONE data-modifying CTE statement —
// a single round trip on a single pooled connection. (The previous
// begin/insert/update/commit version held a connection for 5-7 round trips
// per callback, which saturated the pool during launches and starved every
// page query — the "app freezes while sending" bug.)
import { z } from "zod";
import { pool, query } from "../db/client.js";

const callbackSchema = z.object({
  communicationId: z.coerce.number().int(),
  customerId: z.coerce.number().int().optional(),
  channel: z.string().optional(),
  eventType: z.enum([
    "sent",
    "delivered",
    "failed",
    "opened",
    "read",
    "clicked",
    "converted",
  ]),
  eventTimestamp: z.string(),
  idempotencyKey: z.string(),
});

export type Receipt = z.infer<typeof callbackSchema>;

export interface ReceiptResult {
  ok: true;
  duplicate: boolean;
  statusAdvanced: boolean;
  attributedOrderId?: number;
}

export function parseReceipt(input: unknown): Receipt {
  return callbackSchema.parse(input);
}

// $1 communication_id · $2 event_type · $3 event_timestamp
// $4 idempotency_key  · $5 attributed order amount (used only on 'converted')
const INGEST_SQL = `
with ins as (
  -- 1. idempotent event insert: a duplicate inserts nothing
  insert into communication_events
    (communication_id, event_type, event_timestamp, idempotency_key)
  values ($1, $2, $3, $4)
  on conflict (idempotency_key) do nothing
  returning id
),
upd as (
  -- 2. monotonic status advance, only for genuinely new events
  update communications
     set status = $2,
         last_event_at = greatest(coalesce(last_event_at, to_timestamp(0)), $3::timestamptz)
   where id = $1
     and exists (select 1 from ins)
     and comm_status_rank($2) > comm_status_rank(status)
  returning id
),
anom as (
  -- per-campaign counters of the webhook chaos we absorbed
  insert into receipt_anomalies (campaign_id, duplicates, out_of_order)
  select campaign_id,
         case when not exists (select 1 from ins) then 1 else 0 end,
         case when exists (select 1 from ins) and not exists (select 1 from upd) then 1 else 0 end
    from communications
   where id = $1
     and (not exists (select 1 from ins) or not exists (select 1 from upd))
  on conflict (campaign_id) do update
    set duplicates   = receipt_anomalies.duplicates   + excluded.duplicates,
        out_of_order = receipt_anomalies.out_of_order + excluded.out_of_order
  returning campaign_id
),
conv as (
  -- 3. attribution on conversion (once: guarded by the unique event insert)
  insert into orders (customer_id, amount, category, order_date, attributed_communication_id)
  select customer_id, $5, 'attributed', $3::timestamptz, $1
    from communications
   where id = $1
     and $2 = 'converted'
     and exists (select 1 from ins)
  returning id
)
select exists(select 1 from ins) as inserted,
       exists(select 1 from upd) as advanced,
       (select id from conv)     as order_id`;

export async function ingestReceipt(cb: Receipt): Promise<ReceiptResult> {
  // Attributed order: a realistic basket value, linked to the comm.
  const amount = Math.round((300 + Math.random() * 2700) * 100) / 100;

  const res = await pool.query<{
    inserted: boolean;
    advanced: boolean;
    order_id: number | null;
  }>(INGEST_SQL, [
    cb.communicationId,
    cb.eventType,
    cb.eventTimestamp,
    cb.idempotencyKey,
    amount,
  ]);

  const r = res.rows[0];
  return {
    ok: true,
    duplicate: !r.inserted,
    statusAdvanced: r.advanced,
    attributedOrderId: r.order_id ?? undefined,
  };
}

void query; // (re-exported db helper kept available)
