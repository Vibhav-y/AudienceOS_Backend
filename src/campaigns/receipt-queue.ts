// In-process receipt queue: the webhook handler enqueues and returns 202
// immediately; a small fixed crew of workers drains the queue against the
// database.
//
// Why: during a launch the channel service fires callbacks far faster than a
// remote pooled Postgres can absorb them one-connection-each. Without a
// queue, every callback competes for the shared pool and page queries starve.
// With it, receipts consume AT MOST `CONCURRENCY` connections no matter how
// hard the webhook is hammered — the rest of the pool stays free for the app.
//
// Durability: receipts are idempotent (unique idempotency_key), so retrying
// is always safe. Each receipt gets RETRIES attempts with backoff; only then
// is it counted as dropped (surfaced via stats()).
import { ingestReceipt, type Receipt } from "./receipt.js";

// 5 workers = half the 10-connection pool; the other 5 connections always
// stay free for page queries, chat, and launch fan-out.
const CONCURRENCY = Number(process.env.RECEIPT_CONCURRENCY ?? 5);
const RETRIES = 3;
const BACKOFF_MS = 500;

const queue: Receipt[] = [];
let active = 0; // workers currently running
let processed = 0;
let dropped = 0;

export function enqueueReceipt(cb: Receipt) {
  queue.push(cb);
  // spin up workers as needed, never exceeding the cap
  while (active < CONCURRENCY && active < queue.length) void worker();
}

export function receiptQueueStats() {
  return { depth: queue.length, active, processed, dropped };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function worker() {
  active++;
  try {
    for (;;) {
      const cb = queue.shift();
      if (!cb) break;
      let done = false;
      for (let attempt = 1; attempt <= RETRIES && !done; attempt++) {
        try {
          await ingestReceipt(cb);
          done = true;
          processed++;
        } catch (e) {
          if (attempt === RETRIES) {
            dropped++;
            console.error(
              `[receipt-queue] dropped ${cb.idempotencyKey} after ${RETRIES} attempts:`,
              (e as Error).message,
            );
          } else {
            await sleep(BACKOFF_MS * attempt);
          }
        }
      }
    }
  } finally {
    active--;
  }
}
