import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  createSession,
  listSessions,
  getMessages,
  runChat,
} from "../agent/chat.js";

export const chatRoute = new Hono();

chatRoute.get("/sessions", async (c) => c.json(await listSessions()));

chatRoute.post("/sessions", async (c) => c.json(await createSession(), 201));

chatRoute.get("/sessions/:id", async (c) =>
  c.json(await getMessages(Number(c.req.param("id")))),
);

chatRoute.post("/sessions/:id/messages", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const text = typeof body.content === "string" ? body.content.trim() : "";
  if (!text) return c.json({ error: "content is required" }, 400);
  try {
    const turn = await runChat(Number(c.req.param("id")), text);
    return c.json(turn);
  } catch (e) {
    console.error("chat error:", e);
    return c.json({ error: "assistant failed to respond" }, 502);
  }
});

// Streaming variant: emits each tool step live, then the final turn.
chatRoute.post("/sessions/:id/stream", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json().catch(() => ({}));
  const text = typeof body.content === "string" ? body.content.trim() : "";
  return streamSSE(c, async (stream) => {
    if (!text) {
      await stream.writeSSE({ event: "error", data: "content is required" });
      return;
    }
    try {
      const turn = await runChat(id, text, async (step) => {
        await stream.writeSSE({ event: "step", data: JSON.stringify(step) });
      });
      await stream.writeSSE({ event: "done", data: JSON.stringify(turn) });
    } catch (e) {
      console.error("chat stream error:", e);
      await stream.writeSSE({ event: "error", data: "assistant failed to respond" });
    }
  });
});
