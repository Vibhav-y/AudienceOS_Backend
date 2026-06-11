// The Segment Filter DSL.
//
// This is the ONLY shape the agent (or a human) can express an audience in.
// The LLM emits this JSON under an OpenAI Structured-Outputs schema; the
// backend then allowlist-validates it (validate.ts) and compiles it to
// parameterized SQL (compile.ts). The model never produces SQL.

export type FieldType = "number" | "string";

export type ComparisonOp = ">" | ">=" | "<" | "<=" | "=" | "!=" | "in";

export interface Rule {
  field: string;
  op: ComparisonOp;
  value: number | string | Array<number | string>;
}

export interface Group {
  op: "and" | "or";
  rules: Array<Rule | Group>;
}

// A filter is always a top-level group.
export type Filter = Group;

// ─── Field registry ────────────────────────────────────────────────
// Maps an allowlisted field name to the SQL expression it compiles to,
// its type, and the operators legal for it. `customers c` is the base
// relation in compile.ts; expressions reference `c`.
export interface FieldDef {
  sql: string;
  type: FieldType;
  ops: ComparisonOp[];
}

const NUMERIC_OPS: ComparisonOp[] = [">", ">=", "<", "<=", "=", "!="];
const STRING_OPS: ComparisonOp[] = ["=", "!=", "in"];
const ID_OPS: ComparisonOp[] = ["=", "!=", "in"]; // target specific people

export const FIELDS: Record<string, FieldDef> = {
  // Identity fields — used to target one or a few specific customers.
  id: { sql: "c.id", type: "number", ops: ID_OPS },
  email: { sql: "c.email", type: "string", ops: STRING_OPS },
  total_spent: { sql: "c.total_spent", type: "number", ops: NUMERIC_OPS },
  age: { sql: "c.age", type: "number", ops: NUMERIC_OPS },
  city: { sql: "c.city", type: "string", ops: STRING_OPS },
  state: { sql: "c.state", type: "string", ops: STRING_OPS },
  country: { sql: "c.country", type: "string", ops: STRING_OPS },
  // Never-ordered customers are treated as maximally dormant so they fall
  // into "haven't ordered in N days" segments rather than silently vanishing.
  days_since_last_order: {
    sql: "coalesce(extract(epoch from (now() - c.last_order_date)) / 86400, 999999)",
    type: "number",
    ops: NUMERIC_OPS,
  },
  order_count: {
    sql: "(select count(*) from orders o where o.customer_id = c.id)",
    type: "number",
    ops: NUMERIC_OPS,
  },
};

// Guardrails against pathological / adversarial filters.
export const MAX_DEPTH = 5;
export const MAX_RULES = 25;
