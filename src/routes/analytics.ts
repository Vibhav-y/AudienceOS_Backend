import { Hono } from "hono";
import { getOverview } from "../analytics/overview.js";

export const analyticsRoute = new Hono();

analyticsRoute.get("/overview", async (c) => {
  return c.json(await getOverview());
});
