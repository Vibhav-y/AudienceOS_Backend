// Run: node --env-file=.env --import tsx --test src/campaigns/receipt.test.ts
// Exercises the receipt state machine against the live DB with a throwaway
// campaign/communication, then cleans up.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../db/client.js";
import { ingestReceipt } from "./receipt.js";

let custId: number;
let campId: number;
let commId: number;

before(async () => {
  const cust = await pool.query<{ id: number }>(
    "insert into customers (name,email,phone,age,city) values ('Test User',$1,'+910000000000',30,'Pune') returning id",
    [`receipt-test-${Date.now()}@example.com`],
  );
  custId = cust.rows[0].id;
  const camp = await pool.query<{ id: number }>(
    "insert into campaigns (name,channel,message) values ('Receipt Test','whatsapp','hi') returning id",
  );
  campId = camp.rows[0].id;
  const comm = await pool.query<{ id: number }>(
    "insert into communications (campaign_id,customer_id,channel,message) values ($1,$2,'whatsapp','hi') returning id",
    [campId, custId],
  );
  commId = comm.rows[0].id;
});

after(async () => {
  await pool.query("delete from campaigns where id = $1", [campId]);
  await pool.query("delete from customers where id = $1", [custId]);
  await pool.end();
});

const ev = (eventType: string, secs: number) => ({
  communicationId: commId,
  eventType: eventType as never,
  eventTimestamp: new Date(1_700_000_000_000 + secs * 1000).toISOString(),
  idempotencyKey: `${commId}:${eventType}`,
});

test("first event inserts and advances status", async () => {
  const r = await ingestReceipt(ev("sent", 0));
  assert.equal(r.duplicate, false);
  assert.equal(r.statusAdvanced, true);
});

test("duplicate callback is a no-op", async () => {
  const r = await ingestReceipt(ev("sent", 0));
  assert.equal(r.duplicate, true);
  assert.equal(r.statusAdvanced, false);
});

test("out-of-order: late 'delivered' after 'clicked' does not downgrade", async () => {
  await ingestReceipt(ev("delivered", 1));
  await ingestReceipt(ev("clicked", 4)); // arrives before some earlier ones
  // now a stale 'opened' shows up late — must not pull status back
  await ingestReceipt(ev("opened", 2));
  const { rows } = await pool.query<{ status: string }>(
    "select status from communications where id = $1",
    [commId],
  );
  assert.equal(rows[0].status, "clicked");
});

test("conversion records exactly one attributed order", async () => {
  const r1 = await ingestReceipt(ev("converted", 5));
  assert.equal(r1.duplicate, false);
  assert.ok(r1.attributedOrderId, "should attribute an order");

  // duplicate converted must NOT create a second order
  const r2 = await ingestReceipt(ev("converted", 5));
  assert.equal(r2.duplicate, true);

  const { rows } = await pool.query<{ n: string }>(
    "select count(*) n from orders where attributed_communication_id = $1",
    [commId],
  );
  assert.equal(rows[0].n, "1");

  const { rows: s } = await pool.query<{ status: string }>(
    "select status from communications where id = $1",
    [commId],
  );
  assert.equal(s[0].status, "converted");
});
