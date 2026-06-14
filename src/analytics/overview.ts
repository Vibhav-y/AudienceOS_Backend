// Cross-campaign analytics for the global dashboard.
import { query } from "../db/client.js";

const CHANNEL_URL = process.env.CHANNEL_SERVICE_URL ?? "http://localhost:4000";

export interface Pipeline {
  events: number;        // engagement events accepted (source of truth rows)
  duplicates: number;    // callbacks dropped by the idempotency key
  out_of_order: number;  // late events the rank guard kept from downgrading
  channel_up: boolean;
  queue_depth: number;   // channel-service send queue
  dead_letters: number;  // callbacks the channel service gave up retrying
}

export interface Overview {
  pipeline: Pipeline;
  base: { customers: number; orders: number; campaigns: number };
  funnel: { stage: string; n: number }[];
  failed: number;
  attributed_orders: number;
  attributed_revenue: number;
  by_channel: {
    channel: string;
    sent: number;
    delivered: number;
    converted: number;
    revenue: number;
  }[];
  recent: {
    id: number;
    name: string;
    channel: string;
    status: string;
    audience_count: number;
    sent: number;
    delivered: number;
    converted: number;
    revenue: number;
  }[];
}

export async function getOverview(): Promise<Overview> {
  // All of these reads are independent, so they run in parallel — the
  // dashboard polls this endpoint every few seconds, and sequential
  // round-trips to a pooled remote DB were the dominant cost here.
  const baseQ = query<{ customers: number; orders: number; campaigns: number }>(
    `select (select count(*) from customers)::int customers,
            (select count(*) from orders)::int orders,
            (select count(*) from campaigns)::int campaigns`,
  );

  const fQ = query<{
    sent: number; delivered: number; opened: number;
    clicked: number; converted: number; failed: number;
  }>(
    `select
       count(*) filter (where comm_status_rank(status) >= 1)::int sent,
       count(*) filter (where comm_status_rank(status) >= 3)::int delivered,
       count(*) filter (where comm_status_rank(status) >= 4)::int opened,
       count(*) filter (where comm_status_rank(status) >= 6)::int clicked,
       count(*) filter (where comm_status_rank(status) >= 7)::int converted,
       count(*) filter (where status = 'failed')::int failed
     from communications`,
  );

  const revQ = query<{ orders: number; revenue: number }>(
    `select count(*)::int orders, coalesce(round(sum(amount)),0)::int revenue
     from orders where attributed_communication_id is not null`,
  );

  const byChannelQ = query(
    `select c.channel,
            count(distinct c.id) filter (where comm_status_rank(c.status) >= 1)::int sent,
            count(distinct c.id) filter (where comm_status_rank(c.status) >= 3)::int delivered,
            count(distinct c.id) filter (where comm_status_rank(c.status) >= 7)::int converted,
            coalesce(round(sum(o.amount)),0)::int revenue
     from communications c
     left join orders o on o.attributed_communication_id = c.id
     group by c.channel order by sent desc`,
  );

  const recentQ = query(
    `select cm.id, cm.name, cm.channel, cm.status, coalesce(s.audience_count,0)::int audience_count,
            count(distinct co.id) filter (where comm_status_rank(co.status) >= 1)::int sent,
            count(distinct co.id) filter (where comm_status_rank(co.status) >= 3)::int delivered,
            count(distinct co.id) filter (where comm_status_rank(co.status) >= 7)::int converted,
            coalesce(round(sum(o.amount)),0)::int revenue
     from campaigns cm
     left join segments s on s.id = cm.segment_id
     left join communications co on co.campaign_id = cm.id
     left join orders o on o.attributed_communication_id = co.id
     group by cm.id, s.audience_count
     order by cm.created_at desc limit 8`,
  );

  const anomaliesQ = query<{ events: number; duplicates: number; out_of_order: number }>(
    `select (select count(*) from communication_events)::int events,
            coalesce(sum(duplicates),0)::int duplicates,
            coalesce(sum(out_of_order),0)::int out_of_order
     from receipt_anomalies`,
  );

  // Channel-service health (queue depth, DLQ). Best-effort with a short
  // timeout — the dashboard must not hang if the channel service is down.
  const channelQ = (async () => {
    try {
      const res = await fetch(`${CHANNEL_URL}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const h = (await res.json()) as { queueDepth?: number; deadLetters?: number };
        return { up: true, queueDepth: h.queueDepth ?? 0, deadLetters: h.deadLetters ?? 0 };
      }
    } catch {
      // fall through
    }
    return { up: false, queueDepth: 0, deadLetters: 0 };
  })();

  const [base, f, rev, byChannel, recent, anomalies, channel] = await Promise.all([
    baseQ, fQ, revQ, byChannelQ, recentQ, anomaliesQ, channelQ,
  ]);
  const r = f.rows[0] ?? { sent: 0, delivered: 0, opened: 0, clicked: 0, converted: 0, failed: 0 };

  return {
    pipeline: {
      events: anomalies.rows[0].events,
      duplicates: anomalies.rows[0].duplicates,
      out_of_order: anomalies.rows[0].out_of_order,
      channel_up: channel.up,
      queue_depth: channel.queueDepth,
      dead_letters: channel.deadLetters,
    },
    base: base.rows[0],
    funnel: [
      { stage: "sent", n: r.sent },
      { stage: "delivered", n: r.delivered },
      { stage: "opened", n: r.opened },
      { stage: "clicked", n: r.clicked },
      { stage: "converted", n: r.converted },
    ],
    failed: r.failed,
    attributed_orders: rev.rows[0].orders,
    attributed_revenue: rev.rows[0].revenue,
    by_channel: byChannel.rows as Overview["by_channel"],
    recent: recent.rows as Overview["recent"],
  };
}
