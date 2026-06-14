// Deeper dashboard insights: revenue trend, coupon performance, top
// customers, live segment counts (using the marketer's Settings thresholds),
// and a send-time engagement heatmap. All reads are independent and run in
// parallel; the dashboard polls this endpoint on a slow cadence (~30s).
import { query } from "../db/client.js";
import { getSettings } from "../settings/store.js";
import { listCoupons } from "../coupons/store.js";

export interface Insights {
  trend: { day: string; orders: number; revenue: number; attributed_revenue: number }[];
  coupons: {
    code: string;
    kind: "percent" | "flat";
    value: number;
    sent: number;
    converted: number;
    revenue: number;
  }[];
  top_customers: {
    id: number;
    name: string;
    city: string | null;
    total_spent: number;
    order_count: number;
    last_order_date: string | null;
  }[];
  segments: {
    thresholds: { dormant_days: number; high_value_spend: number; loyal_order_count: number };
    dormant: number;
    high_value: number;
    loyal: number;
    never_ordered: number;
  };
  heatmap: { dow: number; hour: number; n: number }[]; // engagement events
}

export async function getInsights(): Promise<Insights> {
  const trendQ = query<{
    day: string;
    orders: number;
    revenue: number;
    attributed_revenue: number;
  }>(
    `select to_char(d.day, 'YYYY-MM-DD') as day,
            count(o.id)::int as orders,
            coalesce(round(sum(o.amount)), 0)::int as revenue,
            coalesce(round(sum(o.amount) filter (where o.attributed_communication_id is not null)), 0)::int as attributed_revenue
       from generate_series(current_date - interval '29 days', current_date, '1 day') as d(day)
       left join orders o on o.order_date >= d.day and o.order_date < d.day + interval '1 day'
      group by d.day order by d.day`,
  );

  // Coupon performance: communications whose rendered copy carries the code.
  // (One scan per coupon would be N round trips; a single lateral join keeps
  // it to one.)
  const couponsQ = (async () => {
    const coupons = await listCoupons();
    if (coupons.length === 0) return [];
    const { rows } = await query<{
      code: string;
      sent: number;
      converted: number;
      revenue: number;
    }>(
      `select cp.code,
              count(c.id)::int as sent,
              count(c.id) filter (where comm_status_rank(c.status) >= 7)::int as converted,
              coalesce(round(sum(o.amount)), 0)::int as revenue
         from unnest($1::text[]) as cp(code)
         left join communications c on c.message ilike '%' || cp.code || '%'
         left join orders o on o.attributed_communication_id = c.id
        group by cp.code`,
      [coupons.map((c) => c.code)],
    );
    const byCode = new Map(rows.map((r) => [r.code, r]));
    return coupons.map((c) => ({
      code: c.code,
      kind: c.kind,
      value: c.value,
      sent: byCode.get(c.code)?.sent ?? 0,
      converted: byCode.get(c.code)?.converted ?? 0,
      revenue: byCode.get(c.code)?.revenue ?? 0,
    }));
  })();

  const topCustomersQ = query<Insights["top_customers"][number]>(
    `select id, name, city, total_spent::float, last_order_date,
            (select count(*) from orders o where o.customer_id = c.id)::int as order_count
       from customers c
      order by total_spent desc nulls last
      limit 8`,
  );

  const segmentsQ = (async () => {
    const s = await getSettings();
    const { rows } = await query<{
      dormant: number;
      high_value: number;
      loyal: number;
      never_ordered: number;
    }>(
      `select
         count(*) filter (where last_order_date is not null
           and extract(epoch from (now() - last_order_date))/86400 >= $1)::int as dormant,
         count(*) filter (where total_spent >= $2)::int as high_value,
         count(*) filter (where (select count(*) from orders o where o.customer_id = c.id) >= $3)::int as loyal,
         count(*) filter (where last_order_date is null)::int as never_ordered
       from customers c`,
      [s.dormant_days, s.high_value_spend, s.loyal_order_count],
    );
    return {
      thresholds: {
        dormant_days: s.dormant_days,
        high_value_spend: s.high_value_spend,
        loyal_order_count: s.loyal_order_count,
      },
      ...rows[0],
    };
  })();

  const heatmapQ = query<{ dow: number; hour: number; n: number }>(
    `select extract(dow from event_timestamp)::int as dow,
            extract(hour from event_timestamp)::int as hour,
            count(*)::int as n
       from communication_events
      where event_type in ('opened', 'read', 'clicked', 'converted')
      group by 1, 2`,
  );

  const [trend, coupons, top, segments, heatmap] = await Promise.all([
    trendQ,
    couponsQ,
    topCustomersQ,
    segmentsQ,
    heatmapQ,
  ]);

  return {
    trend: trend.rows,
    coupons,
    top_customers: top.rows,
    segments,
    heatmap: heatmap.rows,
  };
}
