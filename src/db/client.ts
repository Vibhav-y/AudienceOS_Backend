import pg from "pg";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not set");
}

// Supabase's pooler terminates TLS but presents a cert chain Node doesn't
// bundle; rejectUnauthorized:false is the standard setting for the pooled
// connection string in this kind of throwaway/demo deployment.
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  // A launch fans out a burst of receipt callbacks (the channel service drains
  // ~25 jobs every 500ms, each POSTing /receipt), all competing with the
  // dashboard/campaigns/chat pages that poll every few seconds. With too few
  // connections, ordinary page loads queue behind the callback storm and the
  // whole app feels frozen during a send. More headroom + a statement timeout
  // (so no single query can hold a connection indefinitely) keeps reads snappy.
  // NOTE: Supabase's pooler in SESSION mode (port 5432) hard-caps clients at
  // pool_size (15 by default) across ALL connections to the project — so our
  // pool max must stay safely under it, or bursts throw EMAXCONNSESSION.
  // (Transaction mode on port 6543 multiplexes and doesn't have this issue.)
  max: Number(process.env.PG_POOL_MAX ?? 10),
  // Return idle clients to the pooler quickly so we don't sit on the cap.
  idleTimeoutMillis: 10_000,
  statement_timeout: 15_000,
});

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params as never[]);
}
