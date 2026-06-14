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
  // 'approved' (ready to launch now) or 'draft' (saved for later). Defaults
  // to 'approved' to preserve the original approve-and-launch behaviour.
  status?: "approved" | "draft";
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
     values ($1, $2, $3, $4, $5, $6) returning *`,
    [
      input.name ?? input.segment_name,
      input.goal_text ?? null,
      seg.rows[0].id,
      input.channel,
      input.message,
      input.status ?? "approved",
    ],
  );
  return camp.rows[0];
}

// Insert or update a saved DRAFT campaign for a chat session. When the session
// already points at an unlaunched draft we UPDATE it in place (segment +
// campaign), so editing a proposal mid-conversation never spawns duplicates.
// Returns the campaign id (creating one if needed).
export async function upsertDraft(
  input: ApproveInput & { draftId?: number | null },
): Promise<number> {
  const sel = customerSelect(input.filter, "c.id"); // validates filter
  const count = await query<{ n: number }>(
    `select count(*)::int n from (${sel.where}) s`,
    sel.params,
  );
  const audience = count.rows[0].n;

  // If we have a draft that's still editable (draft/approved, not launched),
  // update it and its segment in place.
  if (input.draftId) {
    const existing = await query<{ segment_id: number; status: string }>(
      "select segment_id, status from campaigns where id=$1",
      [input.draftId],
    );
    const row = existing.rows[0];
    if (row && (row.status === "draft" || row.status === "approved")) {
      await query(
        `update segments set name=$1, filter_dsl=$2, audience_count=$3 where id=$4`,
        [input.segment_name, JSON.stringify(input.filter), audience, row.segment_id],
      );
      await query(
        `update campaigns set name=$1, channel=$2, message=$3, status='draft' where id=$4`,
        [input.name ?? input.segment_name, input.channel, input.message, input.draftId],
      );
      return input.draftId;
    }
  }

  // Otherwise create a fresh draft.
  const camp = await approveProposal({ ...input, status: "draft" });
  return camp.id as number;
}


// Launch is split into two phases so the HTTP request returns FAST:
//
//   launchCampaign()  — synchronous, cheap: validate the campaign, confirm the
//                       audience is non-empty, flip status to 'launched', and
//                       return. This is all the caller waits for.
//   fanOut()          — runs in the BACKGROUND (not awaited): materialises one
//                       communication per recipient and dispatches the batch to
//                       the channel service. The detail page's live funnel polls
//                       these rows in as they're created.
//
// Materialising 1000s of rows and the channel hand-off used to happen inside the
// request, so approving a campaign blocked the response (and, under a saturated
// connection pool, every other page). Moving it off the request path fixes that.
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

  // Cheap existence check so we can fail fast on an empty audience while still
  // in the request (the marketer gets an immediate error, not a silent no-op).
  const sel = customerSelect(filter_dsl, "c.id");
  const sized = await query<{ n: number }>(
    `select count(*)::int n from (${sel.where}) s`,
    sel.params,
  );
  const audienceCount = sized.rows[0].n;
  if (audienceCount === 0)
    throw new Error("audience is empty — no customers match this segment");

  // Claim the launch synchronously. The status flip is the commit point: once
  // it's 'launched', the request can return and the fan-out proceeds in the
  // background. Clearing the draft pointer here too keeps chat state correct.
  await query("update campaigns set status='launched' where id=$1", [campaignId]);
  await query("update chat_sessions set draft_campaign_id=null where draft_campaign_id=$1", [campaignId]);

  // Fire-and-forget the heavy work. Any failure rolls the campaign back to
  // 'approved' so it can be retried; we never leave it stuck mid-launch.
  void fanOut(campaignId, channel, message, filter_dsl).catch((e) => {
    console.error(`[launch ${campaignId}] fan-out failed:`, e);
    void unlaunch(campaignId);
  });

  return { launched: audienceCount, async: true };
}

// Background: materialise communications and hand the batch to the channel
// service. Inserts are chunked so a large campaign doesn't build one giant
// statement; the channel service returns 202 immediately and delivers async.
async function fanOut(campaignId: number, channel: string, message: string, filter_dsl: Filter) {
  const sel = customerSelect(filter_dsl, "c.id, c.name, c.city, c.state");
  const audience = await query<{ id: number; name: string; city: string | null; state: string | null }>(
    sel.where,
    sel.params,
  );

  const client = await pool.connect();
  const messages: { communicationId: number; customerId: number; channel: string; message: string }[] = [];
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
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    client.release();
    throw e;
  }
  client.release();

  // Hand off to the channel service. It returns 202 instantly; if it's
  // unreachable we throw so the caller rolls the launch back.
  const res = await fetch(`${CHANNEL_URL}/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaignId, messages }),
  });
  if (!res.ok) throw new Error(`channel service rejected send (${res.status})`);
}

// Revert a launch whose dispatch never made it to the channel service.
// Only queued comms exist at this point (callbacks haven't started).
async function unlaunch(campaignId: number) {
  await query("delete from communications where campaign_id=$1 and status='queued'", [campaignId]);
  await query("update campaigns set status='approved' where id=$1", [campaignId]);
}
