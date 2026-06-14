import { Hono } from "hono";
import { parseReceipt } from "../campaigns/receipt.js";
import { enqueueReceipt, receiptQueueStats } from "../campaigns/receipt-queue.js";

export const receiptRoute = new Hono();

// Webhook target for the channel service. Validates, enqueues, and returns
// 202 immediately — the receipt queue drains against the DB with bounded
// concurrency so callback storms can't starve the connection pool.
// (Receipts are idempotent, so accept-then-process is safe.)
receiptRoute.post("/", async (c) => {
  let cb;
  try {
    cb = parseReceipt(await c.req.json());
  } catch {
    return c.json({ error: "invalid callback payload" }, 400);
  }
  enqueueReceipt(cb);
  return c.json({ accepted: true, ...receiptQueueStats() }, 202);
});

// Queue introspection for dashboards/debugging.
receiptRoute.get("/stats", (c) => c.json(receiptQueueStats()));
