import { Hono } from "hono";
import { getSettings, updateSettings } from "../settings/store.js";

export const settingsRoute = new Hono();

// Current thresholds (always returns a row; falls back to defaults).
settingsRoute.get("/", async (c) => {
  return c.json(await getSettings());
});

// Patch one or more thresholds. Validated + bounded in the store.
settingsRoute.put("/", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  try {
    return c.json(await updateSettings(body));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});
