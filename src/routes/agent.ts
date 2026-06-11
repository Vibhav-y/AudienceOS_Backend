import { Hono } from "hono";
import { runAgent } from "../agent/orchestrator.js";

export const agentRoute = new Hono();

// Marketer states a goal; the agent returns a proposal + reasoning trace.
// Nothing is persisted here — the human reviews before anything launches.
agentRoute.post("/propose", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const goal = typeof body.goal === "string" ? body.goal.trim() : "";
  if (!goal) return c.json({ error: "goal is required" }, 400);

  try {
    const run = await runAgent(goal);
    return c.json(run);
  } catch (e) {
    console.error("agent error:", e);
    return c.json({ error: "agent failed to produce a proposal" }, 502);
  }
});
