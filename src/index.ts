import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { segmentsRoute } from "./routes/segments.js";
import { receiptRoute } from "./routes/receipt.js";
import { agentRoute } from "./routes/agent.js";
import { campaignsRoute } from "./routes/campaigns.js";
import { analyticsRoute } from "./routes/analytics.js";
import { chatRoute } from "./routes/chat.js";
import { ingestRoute } from "./routes/ingest.js";

const app = new Hono();

app.use(
  "*",
  cors({
    origin: process.env.CORS_ORIGIN?.split(",") ?? "*",
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  }),
);

app.get("/health", (c) => c.json({ ok: true, service: "backend" }));

app.route("/ingest", ingestRoute);
app.route("/segments", segmentsRoute);
app.route("/receipt", receiptRoute);
app.route("/agent", agentRoute);
app.route("/campaigns", campaignsRoute);
app.route("/analytics", analyticsRoute);
app.route("/chat", chatRoute);

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port }, () =>
  console.log(`backend listening on :${port}`),
);

export { app };
