import { Hono } from "hono";
import { query } from "../db/client.js";
import { approveProposal, launchCampaign } from "../campaigns/launch.js";
import { ValidationError } from "../segments/validate.js";

export const campaignsRoute = new Hono();

// Approve a proposal → persist segment + campaign (status 'approved').
campaignsRoute.post("/", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!body.filter || !body.channel || !body.message || !body.segment_name)
    return c.json({ error: "segment_name, filter, channel, message required" }, 400);
  try {
    const camp = await approveProposal(body);
    return c.json(camp, 201);
  } catch (e) {
    if (e instanceof ValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

// Launch → materialize communications + dispatch to the channel service.
campaignsRoute.post("/:id/launch", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "invalid campaign id" }, 400);
  try {
    const r = await launchCampaign(id);
    return c.json(r);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

campaignsRoute.get("/", async (c) => {
  const { rows } = await query(
    `select c.*, s.audience_count
     from campaigns c left join segments s on s.id = c.segment_id
     order by c.created_at desc`,
  );
  return c.json(rows);
});

// Detail + live funnel (analytics expand on this on Day 5).
campaignsRoute.get("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "not found" }, 404);
  const camp = await query("select * from campaigns where id=$1", [id]);
  if (camp.rowCount === 0) return c.json({ error: "not found" }, 404);

  const funnel = await query<{ stage: string; n: number }>(
    `select unnest(array['sent','delivered','opened','clicked','converted']) as stage,
            unnest(array[
              count(*) filter (where comm_status_rank(status) >= 1),
              count(*) filter (where comm_status_rank(status) >= 3),
              count(*) filter (where comm_status_rank(status) >= 4),
              count(*) filter (where comm_status_rank(status) >= 6),
              count(*) filter (where comm_status_rank(status) >= 7)
            ])::int as n
     from communications where campaign_id=$1`,
    [id],
  );
  const failed = await query<{ n: number }>(
    `select count(*)::int n from communications where campaign_id=$1 and status='failed'`,
    [id],
  );
  const revenue = await query<{ orders: number; revenue: number }>(
    `select count(*)::int orders, coalesce(round(sum(o.amount)),0)::int revenue
     from orders o join communications c on c.id=o.attributed_communication_id
     where c.campaign_id=$1`,
    [id],
  );
  const anomalies = await query<{ duplicates: number; out_of_order: number }>(
    `select coalesce(duplicates,0)::int duplicates, coalesce(out_of_order,0)::int out_of_order
     from receipt_anomalies where campaign_id=$1`,
    [id],
  );

  return c.json({
    ...camp.rows[0],
    funnel: funnel.rows,
    failed: failed.rows[0].n,
    attributed_orders: revenue.rows[0].orders,
    attributed_revenue: revenue.rows[0].revenue,
    duplicates: anomalies.rows[0]?.duplicates ?? 0,
    out_of_order: anomalies.rows[0]?.out_of_order ?? 0,
  });
});
