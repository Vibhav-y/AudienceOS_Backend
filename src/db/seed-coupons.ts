// Seed a realistic set of coupon codes for the agent to offer.
// Run: npm run db:seed-coupons  (idempotent — existing codes are skipped)
import { pool } from "./client.js";

const COUPONS: [code: string, kind: "percent" | "flat", value: number, description: string][] = [
  ["WELCOME10", "percent", 10, "first order welcome offer"],
  ["COMEBACK15", "percent", 15, "win-back for dormant customers"],
  ["COMEBACK20", "percent", 20, "stronger win-back for 6+ months dormant"],
  ["VIP25", "percent", 25, "VIP / high-value customer exclusive"],
  ["LOYAL12", "percent", 12, "thank-you for repeat customers"],
  ["WEEKEND15", "percent", 15, "weekend-only flash offer"],
  ["PAYDAY20", "percent", 20, "month-end payday push"],
  ["FESTIVE25", "percent", 25, "festive season headline offer"],
  ["DIWALI30", "percent", 30, "Diwali blockbuster"],
  ["SUMMER10", "percent", 10, "summer collection launch"],
  ["MONSOON15", "percent", 15, "monsoon sale"],
  ["BDAY20", "percent", 20, "customer birthday treat"],
  ["FLAT200", "flat", 200, "₹200 off small baskets"],
  ["FLAT500", "flat", 500, "₹500 off orders above ₹2,500"],
  ["FLAT1000", "flat", 1000, "₹1,000 off premium baskets"],
  ["FREESHIP", "flat", 99, "shipping fee waived (₹99)"],
  ["REFER15", "percent", 15, "referral reward"],
  ["NEWDROP10", "percent", 10, "new collection early access"],
];

async function main() {
  await pool.query(`
    create table if not exists coupons (
      id serial primary key,
      code text not null unique,
      kind text not null default 'percent' check (kind in ('percent','flat')),
      value numeric not null check (value > 0),
      description text,
      created_at timestamptz not null default now()
    )`);

  const vals: string[] = [];
  const params: unknown[] = [];
  for (const [code, kind, value, description] of COUPONS) {
    const b = params.length;
    vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4})`);
    params.push(code, kind, value, description);
  }
  const res = await pool.query(
    `insert into coupons (code, kind, value, description)
     values ${vals.join(",")}
     on conflict (code) do nothing
     returning code`,
    params,
  );
  console.log(
    `seeded ${res.rowCount} new coupon(s) (${COUPONS.length - (res.rowCount ?? 0)} already existed)`,
  );
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
