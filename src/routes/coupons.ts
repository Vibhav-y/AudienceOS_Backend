import { Hono } from "hono";
import { listCoupons, createCoupon, deleteCoupon } from "../coupons/store.js";

export const couponsRoute = new Hono();

couponsRoute.get("/", async (c) => c.json(await listCoupons()));

couponsRoute.post("/", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  try {
    return c.json(await createCoupon(body), 201);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

couponsRoute.delete("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "invalid id" }, 400);
  const gone = await deleteCoupon(id);
  return gone ? c.json({ deleted: true }) : c.json({ error: "not found" }, 404);
});
