// Personalization context.
//
// This is deliberately location-agnostic: AudienceOS can hold customers from
// anywhere, so we do NOT hardcode cities, landmarks, seasons or a currency.
// Local colour (a famous spot in the customer's city, the local season, a
// nearby holiday) comes from the model's own world knowledge when it drafts
// copy. This module only supplies:
//   • universal calendar timing (weekday / weekend / month-end), and
//   • per-recipient token expansion used at send time.

export interface LocalContext {
  date: string;        // e.g. "12 June 2026"
  weekday: string;     // e.g. "Friday"
  monthName: string;   // e.g. "June"
  isWeekend: boolean;
  isMonthEnd: boolean; // last 3 days of the month
  isMonthStart: boolean; // first 5 days — many people are freshly paid
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

/** Universal calendar facts from a reference instant (no timezone assumptions). */
export function localContext(now: Date = new Date()): LocalContext {
  const day = now.getDate();
  const month = now.getMonth(); // 0–11
  const dow = now.getDay();     // 0 Sun – 6 Sat
  const daysInMonth = new Date(now.getFullYear(), month + 1, 0).getDate();
  return {
    date: `${day} ${MONTHS[month]} ${now.getFullYear()}`,
    weekday: WEEKDAYS[dow],
    monthName: MONTHS[month],
    isWeekend: dow === 0 || dow === 6,
    isMonthEnd: day > daysInMonth - 3,
    isMonthStart: day <= 5,
  };
}

/**
 * A short brief the agent reads to time an offer well. Only universal facts —
 * the agent layers on the right SEASON and any local HOLIDAY itself, from each
 * customer's city/country, because those differ by hemisphere and region.
 */
export function timingBrief(ctx: LocalContext = localContext()): string {
  const bits = [`Today is ${ctx.weekday}, ${ctx.date}.`];
  if (ctx.isWeekend) bits.push("It's the weekend — weekend plans are a natural hook.");
  if (ctx.isMonthEnd) bits.push("It's month-end — good for a last-chance or wrap-up offer.");
  if (ctx.isMonthStart) bits.push("It's the start of the month — many people have just been paid.");
  bits.push("Adapt the season and any nearby holiday to each customer's own city and country.");
  return bits.join(" ");
}

// ─── render-time token expansion (per recipient) ─────────────────────
export interface Recipient {
  name: string;
  city?: string | null;
  state?: string | null;
  country?: string | null;
}

/**
 * Fill personalization tokens in a campaign template for one recipient, so a
 * group send still feels local to each person. Supported tokens:
 *   {{name}} / {{first_name}}  → first name
 *   {{city}} {{state}} {{country}} → their location (missing parts fall back)
 * Case-insensitive, tolerant of inner spaces. Unknown or empty tokens are left
 * as-is so a half-filled message never goes out with a blank hole.
 */
export function renderTokens(template: string, r: Recipient): string {
  const first = (r.name?.split(" ")[0] ?? r.name) || "there";
  const repl: Record<string, string> = {
    name: first,
    first_name: first,
    city: r.city ?? "",
    state: r.state ?? "",
    country: r.country ?? "",
  };
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => {
    const v = repl[key.toLowerCase()];
    return v ? v : m;
  });
}
