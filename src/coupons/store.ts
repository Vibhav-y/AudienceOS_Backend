// Coupon codes the marketer maintains. The chat agent is given the active
// list every turn so any discount it offers uses a REAL code — it must never
// invent one. CRUD is deliberately tiny: list, create, delete.
import { query } from "../db/client.js";

export interface Coupon {
  id: number;
  code: string;
  kind: "percent" | "flat";
  value: number;
  description: string | null;
  created_at?: string;
}

// Lazy one-time table creation so existing deployments pick the feature up
// without a manual migration step.
let ready: Promise<unknown> | null = null;
const ensure = () =>
  (ready ??= query(`
    create table if not exists coupons (
      id serial primary key,
      code text not null unique,
      kind text not null default 'percent' check (kind in ('percent','flat')),
      value numeric not null check (value > 0),
      description text,
      created_at timestamptz not null default now()
    )`));

const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;

export function validateCoupon(input: {
  code?: unknown;
  kind?: unknown;
  value?: unknown;
  description?: unknown;
}):
  | { ok: true; value: { code: string; kind: "percent" | "flat"; value: number; description: string | null } }
  | { ok: false; error: string } {
  const code = String(input.code ?? "").trim().toUpperCase();
  if (!CODE_RE.test(code))
    return { ok: false, error: "code must be 2–32 chars: letters, numbers, - or _" };
  const kind = input.kind === "flat" ? "flat" : "percent";
  const value = Number(input.value);
  if (!Number.isFinite(value) || value <= 0)
    return { ok: false, error: "value must be a positive number" };
  if (kind === "percent" && value > 100)
    return { ok: false, error: "percent discount cannot exceed 100" };
  const description = String(input.description ?? "").trim() || null;
  return { ok: true, value: { code, kind, value, description } };
}

export async function listCoupons(): Promise<Coupon[]> {
  await ensure();
  const { rows } = await query<Coupon>(
    "select id, code, kind, value::float as value, description, created_at from coupons order by created_at desc",
  );
  return rows;
}

export async function createCoupon(input: unknown): Promise<Coupon> {
  await ensure();
  const v = validateCoupon((input ?? {}) as Record<string, unknown>);
  if (!v.ok) throw new Error(v.error);
  const { rows } = await query<Coupon>(
    `insert into coupons (code, kind, value, description)
     values ($1,$2,$3,$4)
     on conflict (code) do nothing
     returning id, code, kind, value::float as value, description, created_at`,
    [v.value.code, v.value.kind, v.value.value, v.value.description],
  );
  if (!rows[0]) throw new Error(`coupon "${v.value.code}" already exists`);
  return rows[0];
}

export async function deleteCoupon(id: number): Promise<boolean> {
  await ensure();
  const r = await query("delete from coupons where id=$1", [id]);
  return (r.rowCount ?? 0) > 0;
}

/** One-line brief of available codes for the agent's system prompt. */
export function couponBrief(coupons: Coupon[]): string {
  if (coupons.length === 0)
    return (
      "Coupon codes: NONE are configured. If you offer a discount, describe it " +
      "in words only — NEVER invent or mention a coupon code."
    );
  const list = coupons
    .map(
      (c) =>
        `${c.code} (${c.kind === "percent" ? `${c.value}% off` : `₹${c.value} off`}${c.description ? ` — ${c.description}` : ""})`,
    )
    .join("; ");
  return (
    `Coupon codes available (the ONLY codes you may use when offering a ` +
    `discount — never invent others): ${list}. Pick the one that best fits ` +
    `the offer, and make the discount in your copy match the code's value.`
  );
}
