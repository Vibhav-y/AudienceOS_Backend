// The agent's tools. Two of them:
//
//   resolve_segment  — the model expresses an audience as a Filter DSL (the
//                      tool ARGUMENTS are the DSL, so OpenAI's structured
//                      function-calling enforces our schema). The backend
//                      validates + executes it and returns real audience
//                      stats so the model can ground its channel/message
//                      choices in actual data, not guesses.
//
//   submit_proposal  — terminal. The model returns the finished campaign
//                      proposal; its arguments ARE the proposal.
//
// The model never writes SQL and never sees the database directly.
import type { OpenAI } from "openai";
import { query } from "../db/client.js";
import { compileFilter } from "../segments/compile.js";
import { ValidationError } from "../segments/validate.js";
import type { Filter } from "../segments/dsl.js";

// JSON schema fragment for the Filter DSL, reused as tool-argument schema.
const filterSchema = {
  type: "object",
  description: "Audience filter. A group with a boolean op and rules.",
  properties: {
    op: { type: "string", enum: ["and", "or"] },
    rules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          field: {
            type: "string",
            enum: [
              "id",
              "email",
              "total_spent",
              "age",
              "city",
              "state",
              "country",
              "days_since_last_order",
              "order_count",
            ],
          },
          op: {
            type: "string",
            enum: [">", ">=", "<", "<=", "=", "!=", "in"],
          },
          value: {
            description:
              "number, string, or array of them (use array only with 'in')",
          },
        },
        required: ["field", "op", "value"],
      },
    },
  },
  required: ["op", "rules"],
} as const;

export const toolDefs: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "resolve_segment",
      description:
        "Resolve a natural-language audience into a concrete filter and get its size plus descriptive stats (age, spend, dormancy, top cities, top categories). Call this before proposing, and re-call to refine if the audience is too big or too small.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "short human label for the audience" },
          filter: filterSchema,
        },
        required: ["name", "filter"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "submit_proposal",
      description:
        "Submit the final campaign proposal once you are confident in the audience, channel and message.",
      parameters: {
        type: "object",
        properties: {
          segment_name: { type: "string" },
          filter: filterSchema,
          channel: { type: "string", enum: ["whatsapp", "sms", "email", "rcs"] },
          channel_reason: {
            type: "string",
            description:
              "1-2 sentences justifying the channel using the audience stats you observed.",
          },
          message: {
            type: "string",
            description:
              "The campaign copy. Use {{name}} for personalization. Keep it channel-appropriate.",
          },
          projected_reach_note: {
            type: "string",
            description: "short note on expected reach/impact",
          },
        },
        required: [
          "segment_name",
          "filter",
          "channel",
          "channel_reason",
          "message",
          "projected_reach_note",
        ],
      },
    },
  },
];

export interface SegmentStats {
  audience_count: number;
  avg_age: number | null;
  avg_spend: number | null;
  avg_days_since_last_order: number | null;
  top_cities: { city: string; n: number }[];
  top_categories: { category: string; n: number }[];
}

// Executes resolve_segment: validates the model's filter and returns stats.
export async function runResolveSegment(filter: Filter): Promise<SegmentStats> {
  const { where, params } = compileFilter(filter); // throws ValidationError if bad

  const agg = await query<{
    audience_count: number;
    avg_age: number | null;
    avg_spend: number | null;
    avg_dormancy: number | null;
  }>(
    `select count(*)::int audience_count,
            round(avg(c.age))::int avg_age,
            round(avg(c.total_spent))::int avg_spend,
            round(avg(coalesce(extract(epoch from (now()-c.last_order_date))/86400, 999999)))::int avg_dormancy
     from customers c where ${where}`,
    params,
  );

  const cities = await query<{ city: string; n: number }>(
    `select c.city, count(*)::int n from customers c where ${where}
     group by c.city order by n desc limit 3`,
    params,
  );

  const cats = await query<{ category: string; n: number }>(
    `select o.category, count(*)::int n
     from orders o where o.customer_id in (select c.id from customers c where ${where})
     group by o.category order by n desc limit 3`,
    params,
  );

  return {
    audience_count: agg.rows[0].audience_count,
    avg_age: agg.rows[0].avg_age,
    avg_spend: agg.rows[0].avg_spend,
    avg_days_since_last_order: agg.rows[0].avg_dormancy,
    top_cities: cities.rows,
    top_categories: cats.rows,
  };
}

export { ValidationError };
