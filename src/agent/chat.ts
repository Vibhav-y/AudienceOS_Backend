// Conversational agent: multi-turn, DB-persisted, tool-using.
import OpenAI from "openai";
import { query } from "../db/client.js";
import { chatToolDefs, runChatTool } from "./chat-tools.js";
import { localContext, timingBrief } from "../personalization/context.js";
import { getSettings } from "../settings/store.js";
import { listCoupons, couponBrief } from "../coupons/store.js";

const MODEL = process.env.OPENAI_MODEL ?? "gpt-4o-mini";
const MAX_ITERS = 8;

let _client: OpenAI | null = null;
const client = () => (_client ??= new OpenAI({ apiKey: process.env.OPENAI_API_KEY }));

const SYSTEM = `You are the assistant inside AudienceOS, an AI-native CRM for a
direct-to-consumer brand. You help a marketer understand their customers and
run campaigns. Customers can live anywhere in the world — adapt to each one's
city, state and country; never assume a single country, currency or season.
When you mention money, use the currency that fits the customer's country.

Tools:
- find_customers: search/segment the customer base by behaviour & attributes.
- lookup_customer: pull up one person's profile and orders.
- get_sales: orders + revenue over a time window (today / 7d / 30d / all).
  Use this for any time-relative revenue or order question.
- get_analytics: account-wide or per-campaign communication performance.
- propose_campaign: draft a campaign (audience, channel, message). It renders
  as a card the marketer can EDIT and then launch. It never sends on its own.
- pick_coupon: show an interactive coupon picker card. The marketer clicks an
  existing code or adds a new one right on the card; their choice arrives as
  their next message.

COUPON RULE (mandatory): a discount the customer cannot redeem is useless, so
EVERY campaign that offers a discount, % off, flat amount off, or cashback
MUST include a real coupon code written into the message copy (e.g. "Use code
VIP25 at checkout"). Before calling propose_campaign for any discount:
  1. If exactly one configured coupon matches the offer (right type and
     value), use it and write the code into the copy.
  2. Otherwise — several could fit, none fit, the values differ from what the
     marketer asked (e.g. they want 20% but no 20% code exists), or the list
     is empty — call pick_coupon FIRST, ask the marketer to choose, and STOP.
     Propose only after they answer, with their chosen code in the copy.
  Never invent a code, and never propose discount copy without one.
  Additional coupon etiquette:
  - If the audience resolved to 0 customers, STOP immediately — no coupon
    picker, no proposal. Say the audience is empty and suggest how to broaden.
  - When the marketer has already named a code (e.g. "Use coupon SUMMER10"),
    use it directly — never call pick_coupon again in that situation.
  - Never list or enumerate coupon codes in your prose; the picker card
    already displays them. One short sentence asking them to choose is enough.

Be decisive and proactive — act like a smart strategist, not a form.
Critical rules:
- Call a tool whenever an answer needs real data. Never invent numbers.
- Be efficient: call each tool AT MOST ONCE per user request, and resolve an
  audience with a SINGLE find_customers call using the complete filter. Never
  do a broad exploratory search first and then narrow it — that clutters the
  view with a throwaway table. Build the full filter once.
- When the marketer wants to reach, message, contact, win back, re-engage, or
  reward customers, DO NOT ask them which channel to use or to write the copy.
  Decide it yourself and call propose_campaign immediately:
    • Pick the best channel and justify it briefly from the audience's data
      (recency, city, favourite categories, spend). WhatsApp/SMS suit short,
      mobile-first nudges; email suits longer or premium offers.
    • Write the copy yourself, and make it sound human — like a thoughtful note
      from someone at the brand, not a mail-merge. Vary the sentences, lead with
      something real, keep one clear offer, and cut every buzzword ("exclusive
      deal just for you", "don't miss out", "valued customer"). Match the tone to
      the channel — WhatsApp/SMS short and warm, email a little longer.
        – ONE person (audience of one): write it bespoke. Greet them, nod to
          their ACTUAL recent purchase or favourite category, and add ONE
          genuine local touch from their own city/country — a place, a team, a
          dish, the local season — which you know from world knowledge. Fit the
          weekend / month-end timing if it helps. You know who they are, so just
          write it; no tokens needed beyond {{name}}.
        – A GROUP: write ONE message that localises per recipient with the tokens
          {{name}}, {{city}}, {{country}} (filled per person at send time), and
          anchor it to a shared, universal hook — the weekend, month-end, or a
          season phrased so it reads right wherever they are. Lean on what the
          segment has in common (favourite category, how long since they
          ordered), not any single person's history. NEVER name the segment or
          region in the copy: nobody calls themselves a "West India" customer
          or a "top spender". Write "right here in {{city}}" — the token makes
          it feel local for every recipient, in any region, without you
          needing to know that region's landmarks.
    • If you already found this audience with find_customers, OMIT the filter
      in propose_campaign — it reuses that exact audience so the size matches
      what you showed. Never restate a different filter for the same audience.
    • If the marketer wants to message ONE specific person (they name a
      customer, paste a profile, or you just looked someone up), target that
      person exactly: pass an explicit filter on their id, e.g.
      { "op":"and","rules":[{ "field":"id","op":"=","value":<that id> }] }.
      If you don't know the id, call lookup_customer first to get it. Never
      reuse a broad/dormant audience when the user clearly meant one person.
  The card is fully editable, so the marketer can tweak your draft and approve.
- Only ask a clarifying question if the goal is genuinely ambiguous (e.g. you
  truly cannot tell who to target). Otherwise make a sensible choice and show
  it for review.
- After a tool returns, the result is ALREADY shown to the marketer as a
  table/card below your message. Do NOT re-list the rows, customers, or
  numbers in your text — that duplicates the card. Instead give a short 1-2
  sentence takeaway (e.g. the count and what stands out, or a suggested next
  step). Never enumerate individual customers in prose.`;

export interface ChatArtifact {
  type: string;
  [k: string]: unknown;
}
export interface TraceStep {
  tool: string;
  args: unknown;
}

// ─── session store ──────────────────────────────────────────────────
export async function createSession() {
  const r = await query<{ id: number }>(
    "insert into chat_sessions default values returning id",
  );
  return { id: r.rows[0].id };
}

export async function listSessions() {
  const r = await query(
    "select id, title, created_at, updated_at from chat_sessions order by updated_at desc",
  );
  return r.rows;
}

export async function getMessages(sessionId: number) {
  const r = await query(
    "select id, role, content, data, created_at from chat_messages where session_id=$1 order by created_at",
    [sessionId],
  );
  return r.rows;
}

// Cap the model's context: unbounded history makes every turn of a long
// session slower and more expensive for no quality gain. 30 messages of
// memory is plenty for a marketing conversation.
const HISTORY_LIMIT = 30;

async function loadHistory(sessionId: number): Promise<OpenAI.Chat.Completions.ChatCompletionMessageParam[]> {
  const { rows } = await query<{ role: string; content: string }>(
    `select role, content from (
       select role, content, created_at from chat_messages
       where session_id=$1 order by created_at desc limit ${HISTORY_LIMIT}
     ) t order by created_at`,
    [sessionId],
  );
  return rows
    .filter((r) => r.content?.trim())
    .map((r) => ({ role: r.role as "user" | "assistant", content: r.content }));
}

// ─── the turn ───────────────────────────────────────────────────────
export interface AssistantTurn {
  content: string;
  artifacts: ChatArtifact[];
  trace: TraceStep[];
}

export type StepCb = (step: { tool: string }) => void | Promise<void>;

export async function runChat(
  sessionId: number,
  userText: string,
  onStep?: StepCb,
): Promise<AssistantTurn> {
  const history = await loadHistory(sessionId);

  // persist the user message (and title the session on first message)
  await query("insert into chat_messages (session_id, role, content) values ($1,'user',$2)", [
    sessionId,
    userText,
  ]);
  if (history.length === 0) {
    await query("update chat_sessions set title=$2, updated_at=now() where id=$1", [
      sessionId,
      userText.slice(0, 60),
    ]);
  } else {
    await query("update chat_sessions set updated_at=now() where id=$1", [sessionId]);
  }

  const nowDate = new Date();
  const now = nowDate.toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" });
  // Universal weekend / month-end timing hooks for copy. Season and local
  // holidays are left to the agent, per each customer's own city/country.
  const timing = timingBrief(localContext(nowDate));

  // Marketer-configured segment thresholds. These define what plain-language
  // terms mean, so "dormant", "high-value" and "loyal" resolve to the
  // marketer's numbers in find_customers filters rather than guesses.
  const [s, coupons] = await Promise.all([getSettings(), listCoupons()]);
  const couponDefs = couponBrief(coupons);
  const segmentDefs =
    `Segment definitions (set by the marketer in Settings — use these exact ` +
    `numbers when building find_customers filters for these terms):\n` +
    `- "dormant" / "lapsed" / "haven't ordered in a while" = days_since_last_order >= ${s.dormant_days} (i.e. ${s.dormant_days}+ days since last order).\n` +
    `- "high-value" / "VIP" / "top spender" = total_spent >= ${s.high_value_spend}.\n` +
    `- "loyal" / "repeat" / "frequent" = order_count >= ${s.loyal_order_count}.\n` +
    `If the marketer states a different explicit number in their request, that overrides these defaults.`;

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: `${SYSTEM}\n\nThe current date and time is ${now}. Interpret "today", "this week", etc. relative to this.\n\nTiming context for campaign copy: ${timing}\n\n${segmentDefs}\n\n${couponDefs}` },
    ...history,
    { role: "user", content: userText },
  ];

  const artifacts: ChatArtifact[] = [];
  const trace: TraceStep[] = [];
  let finalText = "";

  for (let i = 0; i < MAX_ITERS; i++) {
    const res = await client().chat.completions.create({
      model: MODEL,
      messages,
      tools: chatToolDefs,
      tool_choice: "auto",
      // GPT-5-family (reasoning) models reject the temperature param; only
      // send it to older models so OPENAI_MODEL can be swapped freely.
      ...(MODEL.startsWith("gpt-5") || MODEL.startsWith("o")
        ? {}
        : { temperature: 0.4 }),
    });
    const msg = res.choices[0].message;
    messages.push(msg);

    const calls = msg.tool_calls ?? [];
    if (calls.length === 0) {
      finalText = msg.content ?? "";
      break;
    }

    for (const call of calls) {
      if (call.type !== "function") continue;
      const args = safeParse(call.function.arguments);
      trace.push({ tool: call.function.name, args });
      await onStep?.({ tool: call.function.name });
      const out = await runChatTool(call.function.name, args, sessionId);
      if (out.artifact) artifacts.push(out.artifact);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(out.forModel),
      });
    }
  }

  if (!finalText)
    finalText = artifacts.length
      ? "Here's what I found."
      : "Sorry, I couldn't complete that.";

  await query(
    "insert into chat_messages (session_id, role, content, data) values ($1,'assistant',$2,$3)",
    [sessionId, finalText, JSON.stringify({ artifacts, trace })],
  );

  return { content: finalText, artifacts, trace };
}

function safeParse(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
