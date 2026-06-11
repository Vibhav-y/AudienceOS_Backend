// Persisting an approved proposal and launching it.
//
// approveProposal: stores the segment + campaign (status 'approved').
// launchCampaign: materializes one communication per audience member
//   (personalizing the copy), flips the campaign to 'launched', and hands
//   the batch to the channel service. Delivery/engagement come back async
//   via /receipt.
import { pool, query } from "../db/client.js";
import { customerSelect } from "../segments/compile.js";
import { renderTokens } from "../personalization/context.js";
import type { Filter } from "../segments/dsl.js";

const CHANNEL_URL = process.env.CHANNEL_SERVICE_URL ?? "http://localhost:4000";

export interface ApproveInput {
  name?: string;
  goal_text?: string;
  segment_name: string;
  filter: Filter;
  channel: string;
  message: string;
}

export async function approveProposal(input: ApproveInput) {
  const sel = customerSelect(input.filter, "c.id"); // validates filter
  const count = await query<{ n: number }>(
    `select count(*)::int n from (${sel.where}) s`,
    sel.params,
  );

  const seg = await query<{ id: number }>(
    `insert into segments (name, filter_dsl, audience_count)
     values ($1, $2, $3) returning id`,
    [input.segment_name, JSON.stringify(input.filter), count.rows[0].n],
  );

  const camp = await query(
    `insert into campaigns (name, goal_text, segment_id, channel, message, status)
     values ($1, $2, $3, $4, $5, 'approved') returning *`,
    [
      input.name ?? input.segment_name,
      input.goal_text ?? null,
      seg.rows[0].id,
      input.channel,
      input.message,
    ],
  );
  return camp.rows[0];
}


export async function launchCampaign(campaignId: number) {
  const camp = await query<{
    id: number;
    channel: string;
    message: string;
    status: string;
    filter_dsl: Filter;
  }>(
    `select c.id, c.channel, c.message, c.status, s.filter_dsl
     from campaigns c join segments s on s.id = c.segment_id
     where c.id = $1`,
    [campaignId],
  );
  if (camp.rowCount === 0) throw new Error("campaign not found");
  if (camp.rows[0].status === "launched" || camp.rows[0].status === "done")
    throw new Error("campaign already launched");

  const { channel, message, filter_dsl } = camp.rows[0];
  const sel = customerSelect(filter_dsl, "c.id, c.name, c.city, c.state");
  const audience = await query<{ id: number; name: string; city: string | null; state: string | null }>(
    sel.where,
    sel.params,
  );
  if (audience.rowCount === 0)
    throw new Error("audience is empty — no customers match this segment");

  // Materialize communications in one bulk insert.
  const client = await pool.connect();
  let messages: { communicationId: number; customerId: number; channel: string; message: string }[] = [];
  try {
    await client.query("begin");
    for (let i = 0; i < audience.rows.length; i += 500) {
      const batch = audience.rows.slice(i, i + 500);
      const vals: string[] = [];
      const params: unknown[] = [];
      for (const cust of batch) {
        const b = params.length;
        vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4})`);
        params.push(campaignId, cust.id, channel, renderTokens(message, cust));
      }
      const ins = await client.query<{ id: number; customer_id: number; message: string }>(
        `insert into communications (campaign_id, customer_id, channel, message)
         values ${vals.join(",")} returning id, customer_id, message`,
        params,
      );
      messages.push(
        ...ins.rows.map((r) => ({
          communicationId: Number(r.id),
          customerId: Number(r.customer_id),
          channel,
          message: r.message,
        })),
      );
    }
    await client.query("update campaigns set status='launched' where id=$1", [campaignId]);
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }

  // Hand off to the channel service (fire the batch; delivery is async).
  // If the dispatch fails, undo the launch so the campaign can be retried
  // cleanly instead of sitting in 'launched' with orphaned queued comms.
  let res: Response;
  try {
    res = await fetch(`${CHANNEL_URL}/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ campaignId, messages }),
    });
  } catch {
    await unlaunch(campaignId);
    throw new Error("channel service unreachable — launch rolled back, try again");
  }
  if (!res.ok) {
    await unlaunch(campaignId);
    throw new Error(`channel service rejected send (${res.status}) — launch rolled back, try again`);
  }

  return { launched: messages.length };
}

// Revert a launch whose dispatch never made it to the channel service.
// Only queued comms exist at this point (callbacks haven't started).
async function unlaunch(campaignId: number) {
  await query("delete from communications where campaign_id=$1 and status='queued'", [campaignId]);
  await query("update campaigns set status='approved' where id=$1", [campaignId]);
}
