// Applies schema.sql to the database in DATABASE_URL.
// Usage: npm run db:schema
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pool } from "./client.js";

const here = dirname(fileURLToPath(import.meta.url));
const sql = readFileSync(join(here, "schema.sql"), "utf8");

const result = await pool.query(sql);
void result;
console.log("✓ schema applied");
await pool.end();
