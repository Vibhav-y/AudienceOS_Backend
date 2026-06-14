// App settings: the marketer-configurable thresholds that define what
// "dormant", "high-value" and "loyal" mean. Stored as a single row
// (app_settings.id = 1). The agent reads these so plain-language segments
// resolve to the marketer's numbers instead of hardcoded guesses.
import { query } from "../db/client.js";

export interface AppSettings {
  dormant_days: number;
  high_value_spend: number;
  loyal_order_count: number;
  updated_at?: string;
}

export const DEFAULTS: AppSettings = {
  dormant_days: 90,
  high_value_spend: 20000,
  loyal_order_count: 5,
};

// Reasonable guard rails so a typo can't poison the agent prompt.
const BOUNDS = {
  dormant_days: { min: 1, max: 3650 },
  high_value_spend: { min: 0, max: 100_000_000 },
  loyal_order_count: { min: 1, max: 10_000 },
} as const;

export async function getSettings(): Promise<AppSettings> {
  const { rows } = await query<AppSettings>(
    "select dormant_days, high_value_spend, loyal_order_count, updated_at from app_settings where id = 1",
  );
  if (!rows[0]) return { ...DEFAULTS };
  // pg returns numeric as string; coerce to number for the API + prompt.
  return {
    dormant_days: Number(rows[0].dormant_days),
    high_value_spend: Number(rows[0].high_value_spend),
    loyal_order_count: Number(rows[0].loyal_order_count),
    updated_at: rows[0].updated_at,
  };
}

/** Validate a partial patch, returning the cleaned values or an error message. */
export function validate(
  patch: Partial<AppSettings>,
): { ok: true; value: Partial<AppSettings> } | { ok: false; error: string } {
  const out: Partial<AppSettings> = {};
  for (const key of ["dormant_days", "high_value_spend", "loyal_order_count"] as const) {
    if (patch[key] === undefined) continue;
    const n = Number(patch[key]);
    if (!Number.isFinite(n)) return { ok: false, error: `${key} must be a number` };
    const b = BOUNDS[key];
    if (n < b.min || n > b.max)
      return { ok: false, error: `${key} must be between ${b.min} and ${b.max}` };
    out[key] = key === "high_value_spend" ? n : Math.round(n);
  }
  return { ok: true, value: out };
}

export async function updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const v = validate(patch);
  if (!v.ok) throw new Error(v.error);
  const fields = Object.keys(v.value);
  if (fields.length) {
    const sets = fields.map((f, i) => `${f} = $${i + 1}`).join(", ");
    const vals = fields.map((f) => (v.value as Record<string, number>)[f]);
    await query(
      `update app_settings set ${sets}, updated_at = now() where id = 1`,
      vals,
    );
  }
  return getSettings();
}
