// Tools for the conversational agent. Each tool's arguments are validated and
// executed server-side; results are returned to the model AND surfaced to the
// UI as structured "artifacts" (tables, proposal cards, analytics).
import type { OpenAI } from "openai";
import { query } from "../db/client.js";
import { compileFilter } from "../segments/compile.js";
import { ValidationError } from "../segments/validate.js";
import { getOverview } from "../analytics/overview.js";
import type { Filter } from "../segments/dsl.js";

const filterSchema = {
  type: "object",
  description: "Audience filter: a boolean group of rules.",
  properties: {
    op: { type: "string", enum: ["and", "or"] },
    rules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          field: {
            type: "string",
            enum: ["id", "email", "total_spent", "age", "city", "state", "country", "days_since_last_order", "order_count"],
          },
          op: { type: "string", enum: [">", ">=", "<", "<=", "=", "!=", "in"] },
          value: { description: "number, string, or array (array only with 'in')" },
        },
        required: ["field", "op", "value"],
      },
    },
  },
  required: ["op", "rules"],
} as const;

export const chatToolDefs: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "find_customers",
      description:
        "Find/search customers matching attributes or behaviour (spend, recency, city, state, country, age, order count). Returns the audience size and a sample table. Use for questions like 'who are my high spenders in Paris', 'customers in Germany', or 'how many haven't ordered in 90 days'.",
      parameters: {
        type: "object",
        properties: { filter: filterSchema },
        required: ["filter"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "lookup_customer",
      description:
        "Look up a specific customer by name or email and return their profile and recent orders.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "name or email to search" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_sales",
      description:
        "Report sales (orders + revenue) over a time window. Use for questions about revenue/orders 'today', 'this week', 'this month', or all-time. Returns totals and a category breakdown.",
      parameters: {
        type: "object",
        properties: {
          period: { type: "string", enum: ["today", "7d", "30d", "all"] },
        },
        required: ["period"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_analytics",
      description:
        "Get performance analytics. scope 'overview' for the whole account (funnel, revenue, by-channel); scope 'campaign' with campaign_id for one campaign.",
      parameters: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["overview", "campaign"] },
          campaign_id: { type: "number" },
        },
        required: ["scope"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_campaign",
      description:
        "Propose a campaign for the user to review and launch (rendered as an editable, approvable card; it does NOT send anything by itself). IMPORTANT: when proposing for an audience you already found with find_customers, OMIT the filter — it will reuse that exact audience so the numbers match. Only pass a filter when defining a brand-new audience that has not been resolved yet.",
      parameters: {
        type: "object",
        properties: {
          segment_name: { type: "string" },
          filter: { ...filterSchema, description: "OPTIONAL. Omit to reuse the last found audience." },
          channel: { type: "string", enum: ["whatsapp", "sms", "email", "rcs"] },
          channel_reason: { type: "string" },
          message: {
            type: "string",
            description:
              "Ready-to-send copy that sounds like a real person wrote it — warm, specific, never a template. SINGLE person (audience of one): write it bespoke — greet them, nod to their actual recent purchase or favourite category, and add ONE genuine local touch from their own city/country (a place, team, dish, or the local season — you know these worldwide). GROUP: write one message that localises per recipient with tokens {{name}}, {{city}}, {{country}}, filled at send time; anchor it to a shared, universal hook (the weekend, month-end, a season you can phrase locally) rather than any one person's history. Either way: one clear offer, plain language, no corporate buzzwords, and only quote a number if it genuinely helps.",
          },
        },
        required: ["segment_name", "channel", "channel_reason", "message"],
      },
    },
  },
];

// ─── executors ──────────────────────────────────────────────────────
// Each returns { forModel, artifact } — forModel is JSON the LLM reasons over;
// artifact is what the UI renders (or null).

export interface ToolOutput {
  forModel: unknown;
  artifact: { type: string; [k: string]: unknown } | null;
}

export async function execFindCustomers(
  args: { filter: Filter },
  sessionId?: number,
): Promise<ToolOutput> {
  const { where, params } = compileFilter(args.filter);
  // The per-customer rows feed the UI table only. We deliberately do NOT hand
  // them to the model — given a list, it tends to re-type every name into the
  // chat, duplicating the card. Instead the model gets aggregate stats and
  // writes a short takeaway.
  const sample = await query(
    `select c.id, c.name, c.city, c.state, c.country, c.total_spent::float,
            c.last_order_date,
            (select count(*) from orders o where o.customer_id=c.id)::int order_count
     from customers c where ${where} order by c.total_spent desc limit 10`,
    params,
  );
  const stats = await query<{
    n: number; avg_spent: number; max_spent: number; avg_days_dormant: number | null; never_ordered: number;
  }>(
    `select count(*)::int n,
            coalesce(round(avg(c.total_spent)),0)::int avg_spent,
            coalesce(round(max(c.total_spent)),0)::int max_spent,
            -- average dormancy among those who HAVE ordered, so never-ordered
            -- customers don't blow the number up to six digits
            round(avg(extract(epoch from (now()-c.last_order_date))/86400)
                  filter (where c.last_order_date is not null))::int avg_days_dormant,
            count(*) filter (where c.last_order_date is null)::int never_ordered
     from customers c where ${where}`,
    params,
  );
  const topCities = await query<{ city: string; n: number }>(
    `select c.city, count(*)::int n from customers c where ${where}
     group by c.city order by n desc limit 3`,
    params,
  );
  // Remember this audience so a follow-up propose_campaign reuses it exactly.
  if (sessionId)
    await query("update chat_sessions set last_filter=$2 where id=$1", [
      sessionId,
      JSON.stringify(args.filter),
    ]);
  const s = stats.rows[0];
  return {
    forModel: {
      audience_count: s.n,
      avg_spent: s.avg_spent,
      max_spent: s.max_spent,
      avg_days_since_order: s.avg_days_dormant,
      never_ordered: s.never_ordered,
      top_cities: topCities.rows,
      note: "The full audience is already shown to the marketer as a table. Summarise it in 1-2 sentences; do NOT list individual customers.",
    },
    artifact: { type: "customers", count: s.n, rows: sample.rows },
  };
}

export async function execLookupCustomer(args: { query: string }): Promise<ToolOutput> {
  const q = `%${args.query}%`;
  const matches = await query(
    `select id, name, email, city, state, country, address, age, total_spent::float, last_order_date
     from customers where name ilike $1 or email ilike $1
     order by total_spent desc limit 5`,
    [q],
  );
  if (matches.rowCount === 0)
    return { forModel: { found: false }, artifact: { type: "customer_profile", found: false, query: args.query } };

  const top = matches.rows[0] as { id: number };
  const orders = await query(
    `select id, amount::float, category, order_date
     from orders where customer_id=$1 order by order_date desc limit 8`,
    [top.id],
  );
  return {
    forModel: { found: true, matches: matches.rows, recent_orders: orders.rows },
    artifact: {
      type: "customer_profile",
      found: true,
      profile: matches.rows[0],
      others: matches.rows.slice(1),
      orders: orders.rows,
    },
  };
}

const PERIOD_WHERE: Record<string, string> = {
  today: "order_date >= date_trunc('day', now())",
  "7d": "order_date >= now() - interval '7 days'",
  "30d": "order_date >= now() - interval '30 days'",
  all: "true",
};

export async function execGetSales(args: { period: string }): Promise<ToolOutput> {
  const where = PERIOD_WHERE[args.period] ?? "true";
  const totals = await query<{ orders: number; revenue: number }>(
    `select count(*)::int orders, coalesce(round(sum(amount)),0)::int revenue
     from orders where ${where}`,
  );
  const byCat = await query(
    `select category, count(*)::int orders, coalesce(round(sum(amount)),0)::int revenue
     from orders where ${where} group by category order by revenue desc`,
  );
  const data = {
    period: args.period,
    orders: totals.rows[0].orders,
    revenue: totals.rows[0].revenue,
    by_category: byCat.rows,
  };
  return { forModel: data, artifact: { type: "sales", ...data } };
}

export async function execGetAnalytics(args: { scope: string; campaign_id?: number }): Promise<ToolOutput> {
  if (args.scope === "campaign" && !args.campaign_id)
    return { forModel: { error: "campaign_id is required when scope is 'campaign'" }, artifact: null };
  if (args.scope === "campaign" && args.campaign_id) {
    const camp = await query(`select id, name, channel, status from campaigns where id=$1`, [args.campaign_id]);
    if (camp.rowCount === 0) return { forModel: { error: "campaign not found" }, artifact: null };
    const f = await query<{ stage: string; n: number }>(
      `select unnest(array['sent','delivered','opened','clicked','converted']) stage,
              unnest(array[
                count(*) filter (where comm_status_rank(status)>=1),
                count(*) filter (where comm_status_rank(status)>=3),
                count(*) filter (where comm_status_rank(status)>=4),
                count(*) filter (where comm_status_rank(status)>=6),
                count(*) filter (where comm_status_rank(status)>=7)])::int n
       from communications where campaign_id=$1`,
      [args.campaign_id],
    );
    const rev = await query<{ orders: number; revenue: number }>(
      `select count(*)::int orders, coalesce(round(sum(o.amount)),0)::int revenue
       from orders o join communications c on c.id=o.attributed_communication_id
       where c.campaign_id=$1`,
      [args.campaign_id],
    );
    const data = { campaign: camp.rows[0], funnel: f.rows, ...rev.rows[0] };
    return { forModel: data, artifact: { type: "analytics", scope: "campaign", data } };
  }
  const ov = await getOverview();
  return { forModel: ov, artifact: { type: "analytics", scope: "overview", data: ov } };
}

const DELIVERY_RATE = 0.9;
export async function execProposeCampaign(
  args: {
    segment_name: string;
    filter?: Filter;
    channel: string;
    channel_reason: string;
    message: string;
  },
  sessionId?: number,
): Promise<ToolOutput> {
  // Prefer the audience the user already saw: reuse the session's last
  // resolved filter unless the model is defining a brand-new audience.
  let filter = args.filter;
  if (!filter && sessionId) {
    const r = await query<{ last_filter: Filter }>(
      "select last_filter from chat_sessions where id=$1",
      [sessionId],
    );
    filter = r.rows[0]?.last_filter ?? undefined;
  }
  if (!filter)
    return {
      forModel: { error: "no audience resolved yet — call find_customers first" },
      artifact: null,
    };

  const { where, params } = compileFilter(filter);
  const count = await query<{ n: number }>(
    `select count(*)::int n from customers c where ${where}`,
    params,
  );
  const proposal = {
    segment_name: args.segment_name,
    filter,
    channel: args.channel,
    channel_reason: args.channel_reason,
    message: args.message,
    audience_count: count.rows[0].n,
    projected_delivered: Math.round(count.rows[0].n * DELIVERY_RATE),
  };
  return {
    forModel: { audience_count: count.rows[0].n },
    artifact: { type: "proposal", proposal },
  };
}

export async function runChatTool(
  name: string,
  args: Record<string, unknown>,
  sessionId?: number,
): Promise<ToolOutput> {
  try {
    switch (name) {
      case "find_customers": return await execFindCustomers(args as { filter: Filter }, sessionId);
      case "lookup_customer": return await execLookupCustomer(args as { query: string });
      case "get_sales": return await execGetSales(args as { period: string });
      case "get_analytics": return await execGetAnalytics(args as { scope: string; campaign_id?: number });
      case "propose_campaign": return await execProposeCampaign(args as never, sessionId);
      default: return { forModel: { error: `unknown tool ${name}` }, artifact: null };
    }
  } catch (e) {
    if (e instanceof ValidationError) return { forModel: { error: e.message }, artifact: null };
    throw e;
  }
}
