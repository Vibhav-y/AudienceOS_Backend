// Allowlist validation for the Filter DSL.
//
// Defense-in-depth: even though the LLM is schema-constrained at the API
// layer, anything reaching the compiler is validated here against the field
// registry. Unknown field, illegal operator for the field's type, or a
// value of the wrong type → reject. Fails closed.
import { z } from "zod";
import {
  FIELDS,
  MAX_DEPTH,
  MAX_RULES,
  type Filter,
  type Group,
  type Rule,
} from "./dsl.js";

const opSchema = z.enum([">", ">=", "<", "<=", "=", "!=", "in"]);

const ruleSchema: z.ZodType<Rule> = z.object({
  field: z.string(),
  op: opSchema,
  value: z.union([
    z.number(),
    z.string(),
    z.array(z.union([z.number(), z.string()])).min(1),
  ]),
});

const groupSchema: z.ZodType<Group> = z.lazy(() =>
  z.object({
    op: z.enum(["and", "or"]),
    rules: z.array(z.union([ruleSchema, groupSchema])).min(1),
  }),
);

export class ValidationError extends Error {}

function isGroup(node: Rule | Group): node is Group {
  return (node as Group).op === "and" || (node as Group).op === "or";
}

// Semantic pass over the structurally-valid tree: field allowlist,
// operator-for-type, value-type, and size/depth guardrails.
function checkNode(node: Rule | Group, depth: number, counter: { n: number }) {
  if (depth > MAX_DEPTH) throw new ValidationError("filter nested too deeply");

  if (isGroup(node)) {
    for (const child of node.rules) checkNode(child, depth + 1, counter);
    return;
  }

  if (++counter.n > MAX_RULES) throw new ValidationError("too many rules");

  const def = FIELDS[node.field];
  if (!def) throw new ValidationError(`unknown field: ${node.field}`);
  if (!def.ops.includes(node.op))
    throw new ValidationError(`operator ${node.op} not allowed on ${node.field}`);

  if (node.op === "in") {
    if (!Array.isArray(node.value))
      throw new ValidationError(`'in' requires an array for ${node.field}`);
    for (const v of node.value) assertType(node.field, def.type, v);
  } else {
    if (Array.isArray(node.value))
      throw new ValidationError(`${node.op} requires a scalar for ${node.field}`);
    assertType(node.field, def.type, node.value);
  }
}

function assertType(field: string, type: "number" | "string", v: unknown) {
  if (type === "number" && typeof v !== "number")
    throw new ValidationError(`${field} expects a number`);
  if (type === "string" && typeof v !== "string")
    throw new ValidationError(`${field} expects a string`);
}

export function validateFilter(input: unknown): Filter {
  const parsed = groupSchema.safeParse(input);
  if (!parsed.success)
    throw new ValidationError("malformed filter: " + parsed.error.message);
  checkNode(parsed.data, 1, { n: 0 });
  return parsed.data;
}
