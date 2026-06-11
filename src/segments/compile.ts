// Compiles a validated Filter into parameterized SQL.
//
// Field names only ever come from the FIELDS registry (never interpolated
// from input), and every value goes through a $N placeholder — so the output
// is injection-safe by construction.
import { FIELDS, type Filter, type Group, type Rule } from "./dsl.js";
import { validateFilter } from "./validate.js";

export interface CompiledQuery {
  /** Boolean WHERE expression, e.g. "(c.total_spent > $1 AND ...)" */
  where: string;
  params: unknown[];
}

function isGroup(node: Rule | Group): node is Group {
  return (node as Group).op === "and" || (node as Group).op === "or";
}

function compileNode(node: Rule | Group, params: unknown[]): string {
  if (isGroup(node)) {
    const joiner = node.op === "and" ? " AND " : " OR ";
    const parts = node.rules.map((r) => compileNode(r, params));
    return `(${parts.join(joiner)})`;
  }

  const def = FIELDS[node.field]; // guaranteed present post-validation
  const col = def.sql;

  if (node.op === "in") {
    const arr = node.value as Array<number | string>;
    const placeholders = arr.map((v) => {
      params.push(v);
      return `$${params.length}`;
    });
    return `${col} IN (${placeholders.join(", ")})`;
  }

  params.push(node.value);
  return `${col} ${node.op} $${params.length}`;
}

/** Compile (validating first). Throws ValidationError on bad input. */
export function compileFilter(input: unknown): CompiledQuery {
  const filter: Filter = validateFilter(input);
  const params: unknown[] = [];
  const where = compileNode(filter, params);
  return { where, params };
}

/** Full SELECT for a list of matching customers. */
export function customerSelect(input: unknown, columns = "c.*"): CompiledQuery {
  const { where, params } = compileFilter(input);
  return { where: `SELECT ${columns} FROM customers c WHERE ${where}`, params };
}

/** COUNT for audience sizing. */
export function customerCount(input: unknown): CompiledQuery {
  const { where, params } = compileFilter(input);
  return {
    where: `SELECT count(*)::int AS count FROM customers c WHERE ${where}`,
    params,
  };
}
