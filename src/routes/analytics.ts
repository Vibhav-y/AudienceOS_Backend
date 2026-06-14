import { Hono } from "hono";
import { getOverview } from "../analytics/overview.js";
import { getInsights } from "../analytics/insights.js";

export const analyticsRoute = new Hono();

analyticsRoute.get("/overview", async (c) => {
  return c.json(await getOverview());
});

// Deeper, slower-moving insights (trend, coupons, segments, heatmap) —
// polled by the dashboard on a ~30s cadence.
analyticsRoute.get("/insights", async (c) => {
  return c.json(await getInsights());
});
