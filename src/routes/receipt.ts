import { Hono } from "hono";
import { ingestReceipt, parseReceipt } from "../campaigns/receipt.js";

export const receiptRoute = new Hono();

// Webhook target for the channel service. Idempotent + order-independent.
receiptRoute.post("/", async (c) => {
  let cb;
  try {
    cb = parseReceipt(await c.req.json());
  } catch {
    return c.json({ error: "invalid callback payload" }, 400);
  }
  const result = await ingestReceipt(cb);
  return c.json(result);
});
