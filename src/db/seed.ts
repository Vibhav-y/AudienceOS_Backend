// Seeds 1000 customers and 5000 orders with realistic distributions.
// Usage: npm run db:seed
//
// We deliberately spread last-order recency and spend so the agent's
// segments ("dormant high-value", etc.) and channel reasoning have
// real signal to work with — not a uniform blob.
import {
  type Faker,
  fakerEN_IN,
  fakerFR,
  fakerEN_US,
  fakerJA,
  fakerEN_GB,
  fakerDE,
  fakerEN_AU,
} from "@faker-js/faker";
import { pool } from "./client.js";

const CUSTOMERS = 2000;
const ORDERS = 5000;
const CATEGORIES = ["apparel", "footwear", "beauty", "accessories", "home"];

// City → { state, country, locale-faker }. AudienceOS is global: the base is
// India-heavy (it's the brand's home market) with a visible international tail
// so worldwide targeting and locale-aware copy have real data to work with.
// The locale faker gives each customer a name/phone/address that fits their
// country, not a one-size-fits-all set.
interface Geo { state: string; country: string; faker: Faker }
const GEO: Record<string, Geo> = {
  // ── India (home market) ──
  Mumbai: { state: "Maharashtra", country: "India", faker: fakerEN_IN },
  Pune: { state: "Maharashtra", country: "India", faker: fakerEN_IN },
  Nagpur: { state: "Maharashtra", country: "India", faker: fakerEN_IN },
  Nashik: { state: "Maharashtra", country: "India", faker: fakerEN_IN },
  Delhi: { state: "Delhi", country: "India", faker: fakerEN_IN },
  Bengaluru: { state: "Karnataka", country: "India", faker: fakerEN_IN },
  Hyderabad: { state: "Telangana", country: "India", faker: fakerEN_IN },
  Ahmedabad: { state: "Gujarat", country: "India", faker: fakerEN_IN },
  Surat: { state: "Gujarat", country: "India", faker: fakerEN_IN },
  Vadodara: { state: "Gujarat", country: "India", faker: fakerEN_IN },
  Chennai: { state: "Tamil Nadu", country: "India", faker: fakerEN_IN },
  Coimbatore: { state: "Tamil Nadu", country: "India", faker: fakerEN_IN },
  Kolkata: { state: "West Bengal", country: "India", faker: fakerEN_IN },
  Jaipur: { state: "Rajasthan", country: "India", faker: fakerEN_IN },
  Lucknow: { state: "Uttar Pradesh", country: "India", faker: fakerEN_IN },
  Kanpur: { state: "Uttar Pradesh", country: "India", faker: fakerEN_IN },
  Noida: { state: "Uttar Pradesh", country: "India", faker: fakerEN_IN },
  Indore: { state: "Madhya Pradesh", country: "India", faker: fakerEN_IN },
  Bhopal: { state: "Madhya Pradesh", country: "India", faker: fakerEN_IN },
  Patna: { state: "Bihar", country: "India", faker: fakerEN_IN },
  Kochi: { state: "Kerala", country: "India", faker: fakerEN_IN },
  Chandigarh: { state: "Chandigarh", country: "India", faker: fakerEN_IN },
  Gurugram: { state: "Haryana", country: "India", faker: fakerEN_IN },
  Visakhapatnam: { state: "Andhra Pradesh", country: "India", faker: fakerEN_IN },
  Ludhiana: { state: "Punjab", country: "India", faker: fakerEN_IN },
  // ── International tail ──
  Paris: { state: "Île-de-France", country: "France", faker: fakerFR },
  Lyon: { state: "Auvergne-Rhône-Alpes", country: "France", faker: fakerFR },
  Nice: { state: "Provence-Alpes-Côte d'Azur", country: "France", faker: fakerFR },
  "New York": { state: "New York", country: "USA", faker: fakerEN_US },
  Austin: { state: "Texas", country: "USA", faker: fakerEN_US },
  "San Francisco": { state: "California", country: "USA", faker: fakerEN_US },
  Chicago: { state: "Illinois", country: "USA", faker: fakerEN_US },
  Tokyo: { state: "Tokyo", country: "Japan", faker: fakerJA },
  Osaka: { state: "Osaka", country: "Japan", faker: fakerJA },
  Kyoto: { state: "Kyoto", country: "Japan", faker: fakerJA },
  London: { state: "England", country: "United Kingdom", faker: fakerEN_GB },
  Manchester: { state: "England", country: "United Kingdom", faker: fakerEN_GB },
  Berlin: { state: "Berlin", country: "Germany", faker: fakerDE },
  Munich: { state: "Bavaria", country: "Germany", faker: fakerDE },
  Sydney: { state: "New South Wales", country: "Australia", faker: fakerEN_AU },
  Melbourne: { state: "Victoria", country: "Australia", faker: fakerEN_AU },
};

const INDIA_CITIES = Object.keys(GEO).filter((c) => GEO[c].country === "India");
const INTL_CITIES = Object.keys(GEO).filter((c) => GEO[c].country !== "India");

// One master RNG drives city selection (reproducible); every locale faker is
// seeded too so names/addresses are deterministic across runs.
const faker = fakerEN_IN;
for (const f of [fakerEN_IN, fakerFR, fakerEN_US, fakerJA, fakerEN_GB, fakerDE, fakerEN_AU]) f.seed(42);

// Roughly 1-in-11 customers is international — a clear, visible tail.
const INTL_SHARE = 9; // percent

async function main() {
  const client = await pool.connect();
  try {
    await client.query("begin");
    // skip the rollup trigger during bulk load; we recompute once at the end
    await client.query("set local session_replication_role = replica");
    await client.query(
      "truncate communication_events, communications, campaigns, segments, orders, customers restart identity cascade",
    );

    // ── customers ──
    const custValues: string[] = [];
    const custParams: unknown[] = [];
    for (let i = 0; i < CUSTOMERS; i++) {
      const base = custParams.length;
      custValues.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8})`,
      );
      const intl = faker.number.int({ min: 0, max: 99 }) < INTL_SHARE;
      const city = faker.helpers.arrayElement(intl ? INTL_CITIES : INDIA_CITIES);
      const geo = GEO[city];
      const lf = geo.faker; // locale-appropriate name / phone / address
      const fullName = lf.person.fullName();
      // Clean, unique email derived from the name + index (handles non-Latin
      // names by falling back to a generic handle — the index keeps it unique).
      const handle = fullName.toLowerCase().replace(/[^a-z]/g, "").slice(0, 12) || "shopper";
      custParams.push(
        fullName,
        `${handle}${i}@gmail.com`,
        lf.phone.number(),
        faker.number.int({ min: 18, max: 70 }),
        city,
        geo.state,
        geo.country,
        lf.location.streetAddress(),
      );
    }
    await client.query(
      `insert into customers (name,email,phone,age,city,state,country,address) values ${custValues.join(",")}`,
      custParams,
    );

    // ── orders ──
    // Skew: ~20% of customers are "high frequency" and get more orders;
    // recency spread across the last 180 days so dormancy windows work.
    for (let start = 0; start < ORDERS; start += 500) {
      const batch = Math.min(500, ORDERS - start);
      const vals: string[] = [];
      const params: unknown[] = [];
      for (let j = 0; j < batch; j++) {
        // Power-law customer assignment: a minority of "whales" (low ids)
        // receive most orders, the long tail gets few or none. This yields
        // realistic spend tiers instead of everyone looking premium.
        const customerId =
          1 + Math.floor(CUSTOMERS * Math.pow(Math.random(), 2.2));
        const daysAgo = faker.number.int({ min: 0, max: 180 });
        const orderDate = new Date(Date.now() - daysAgo * 864e5);
        const base = params.length;
        vals.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4})`);
        params.push(
          customerId,
          faker.number.float({ min: 150, max: 2500, fractionDigits: 2 }),
          faker.helpers.arrayElement(CATEGORIES),
          orderDate.toISOString(),
        );
      }
      await client.query(
        `insert into orders (customer_id,amount,category,order_date) values ${vals.join(",")}`,
        params,
      );
    }

    // ── one-shot rollup of derived columns ──
    await client.query(`
      update customers c set
        total_spent     = coalesce(o.sum_amt, 0),
        last_order_date = o.max_date
      from (
        select customer_id, sum(amount) sum_amt, max(order_date) max_date
        from orders group by customer_id
      ) o
      where o.customer_id = c.id
    `);

    await client.query("commit");

    const { rows } = await client.query<{ c: string; o: string }>(
      "select (select count(*) from customers) c, (select count(*) from orders) o",
    );
    console.log(`✓ seeded ${rows[0].c} customers, ${rows[0].o} orders`);
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
}

main();
