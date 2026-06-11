// Receipt state machine: ingests engagement callbacks from the channel
// service and updates communication state. Built to survive what real
// provider webhooks do — duplicates and out-of-order arrival.
//
//   1. Insert the event with ON CONFLICT (idempotency_key) DO NOTHING.
//      A duplicate inserts nothing → we short-circuit (true idempotency).
//   2. Advance communications.status ONLY if the event's rank exceeds the
//      current rank (monotonic; late/out-of-order events can't downgrade).
//   3. On 'converted', record an attributed order — closing the
//      "this order came from this communication" loop exactly once.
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

export async function ingestReceipt(cb: Receipt): Promise<ReceiptResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");

    // 1. idempotent event insert
    const ins = await client.query(
      `insert into communication_events
         (communication_id, event_type, event_timestamp, idempotency_key)
       values ($1, $2, $3, $4)
       on conflict (idempotency_key) do nothing
       returning id`,
      [cb.communicationId, cb.eventType, cb.eventTimestamp, cb.idempotencyKey],
    );

    if (ins.rowCount === 0) {
      await bumpAnomaly(client, cb.communicationId, "duplicates");
      await client.query("commit");
      return { ok: true, duplicate: true, statusAdvanced: false };
    }

    // 2. monotonic status advance (guarded by rank in WHERE)
    const upd = await client.query(
      `update communications
         set status = $2,
             last_event_at = greatest(coalesce(last_event_at, to_timestamp(0)), $3::timestamptz)
       where id = $1
         and comm_status_rank($2) > comm_status_rank(status)
       returning id`,
      [cb.communicationId, cb.eventType, cb.eventTimestamp],
    );
    // A genuinely new event that could NOT advance status arrived after a
    // higher-ranked one — out-of-order delivery the rank guard absorbed.
    if (upd.rowCount === 0) await bumpAnomaly(client, cb.communicationId, "out_of_order");

    // 3. attribution on conversion (runs once: guarded by the unique event)
    let attributedOrderId: number | undefined;
    if (cb.eventType === "converted") {
      const comm = await client.query<{ customer_id: number }>(
        "select customer_id from communications where id = $1",
        [cb.communicationId],
      );
      if (comm.rowCount) {
        // Attributed order: a realistic basket value, linked to the comm.
        const amount = Math.round((300 + Math.random() * 2700) * 100) / 100;
        const order = await client.query<{ id: number }>(
          `insert into orders (customer_id, amount, category, order_date, attributed_communication_id)
           values ($1, $2, 'attributed', $3::timestamptz, $4) returning id`,
          [comm.rows[0].customer_id, amount, cb.eventTimestamp, cb.communicationId],
        );
        attributedOrderId = order.rows[0].id;
      }
    }

    await client.query("commit");
    return {
      ok: true,
      duplicate: false,
      statusAdvanced: (upd.rowCount ?? 0) > 0,
      attributedOrderId,
    };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

// Per-campaign counters of the webhook chaos we absorbed — surfaced in the
// dashboard's pipeline card. Runs inside the ingest transaction.
async function bumpAnomaly(
  client: { query: (q: string, p?: unknown[]) => Promise<unknown> },
  communicationId: number,
  kind: "duplicates" | "out_of_order",
) {
  await client.query(
    `insert into receipt_anomalies (campaign_id, ${kind})
     select campaign_id, 1 from communications where id = $1
     on conflict (campaign_id)
     do update set ${kind} = receipt_anomalies.${kind} + 1`,
    [communicationId],
  );
}

void query; // (re-exported db helper kept available)
