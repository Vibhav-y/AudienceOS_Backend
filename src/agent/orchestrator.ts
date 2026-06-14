// The agent loop. Drives OpenAI function-calling until the model submits a
// proposal (or we hit the iteration cap). Returns a structured proposal plus
// a trace of what the agent did — the trace is surfaced in the UI so the
// marketer can see the agent's reasoning, not just its output.
import OpenAI from "openai";
import { SYSTEM_PROMPT } from "./prompts.js";
import { localContext, timingBrief } from "../personalization/context.js";
import {
  toolDefs,
  runResolveSegment,
  ValidationError,
  type SegmentStats,
} from "./tools.js";
import type { Filter } from "../segments/dsl.js";

const MODEL = process.env.OPENAI_MODEL ?? "gpt-4o-mini";
const MAX_ITERS = 6;

let _client: OpenAI | null = null;
function client() {
  if (!_client) _client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return _client;
}

export interface Proposal {
  segment_name: string;
  filter: Filter;
  channel: string;
  channel_reason: string;
  message: string;
  projected_reach_note: string;
  audience_count: number;
  projected_delivered: number;
}

export interface TraceStep {
  tool: string;
  args: unknown;
  result?: unknown;
}

export interface AgentRun {
  proposal: Proposal;
  trace: TraceStep[];
}

const DELIVERY_RATE = 0.9; // matches the channel simulator's delivered prob.

export async function runAgent(goal: string): Promise<AgentRun> {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: `${SYSTEM_PROMPT}\n\nTiming context for copy: ${timingBrief(localContext())}` },
    { role: "user", content: goal },
  ];
  const trace: TraceStep[] = [];
  let lastStats: SegmentStats | null = null;

  for (let i = 0; i < MAX_ITERS; i++) {
    const res = await client().chat.completions.create({
      model: MODEL,
      messages,
      tools: toolDefs,
      tool_choice: "auto",
      // GPT-5-family (reasoning) models reject temperature; only send it to
      // older models so OPENAI_MODEL can be swapped freely.
      ...(MODEL.startsWith("gpt-5") || MODEL.startsWith("o")
        ? {}
        : { temperature: 0.4 }),
    });

    const msg = res.choices[0].message;
    messages.push(msg);

    const calls = msg.tool_calls ?? [];
    if (calls.length === 0) {
      // Model replied without a tool call — nudge it to use the tools.
      messages.push({
        role: "user",
        content: "Use resolve_segment then submit_proposal. Do not reply in prose.",
      });
      continue;
    }

    for (const call of calls) {
      if (call.type !== "function") continue;
      const args = safeParse(call.function.arguments);

      if (call.function.name === "submit_proposal") {
        // Terminal. Validate the filter once more and finalize numbers.
        const filter = args.filter as Filter;
        const stats = await runResolveSegment(filter); // re-validates
        const proposal: Proposal = {
          segment_name: String(args.segment_name),
          filter,
          channel: String(args.channel),
          channel_reason: String(args.channel_reason),
          message: String(args.message),
          projected_reach_note: String(args.projected_reach_note),
          audience_count: stats.audience_count,
          projected_delivered: Math.round(stats.audience_count * DELIVERY_RATE),
        };
        trace.push({ tool: "submit_proposal", args, result: { audience_count: stats.audience_count } });
        return { proposal, trace };
      }

      if (call.function.name === "resolve_segment") {
        let result: unknown;
        try {
          lastStats = await runResolveSegment(args.filter as Filter);
          result = lastStats;
        } catch (e) {
          result =
            e instanceof ValidationError
              ? { error: e.message }
              : { error: "failed to resolve segment" };
        }
        trace.push({ tool: "resolve_segment", args, result });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(result),
        });
      }
    }
  }

  throw new Error("agent did not converge on a proposal");
}

function safeParse(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
