// Run: node --import tsx --test src/segments/compile.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { compileFilter, customerCount } from "./compile.js";
import { validateFilter, ValidationError } from "./validate.js";

test("compiles a simple AND with parameterized values", () => {
  const { where, params } = compileFilter({
    op: "and",
    rules: [
      { field: "total_spent", op: ">", value: 5000 },
      { field: "days_since_last_order", op: ">", value: 60 },
    ],
  });
  assert.match(where, /c\.total_spent > \$1/);
  assert.match(where, /\$2/);
  assert.deepEqual(params, [5000, 60]);
});

test("compiles nested OR within AND", () => {
  const { where, params } = compileFilter({
    op: "and",
    rules: [
      { field: "total_spent", op: ">=", value: 1000 },
      {
        op: "or",
        rules: [
          { field: "city", op: "=", value: "Mumbai" },
          { field: "city", op: "=", value: "Delhi" },
        ],
      },
    ],
  });
  assert.match(where, /\(.*AND.*\(.* OR .*\)\)/s);
  assert.deepEqual(params, [1000, "Mumbai", "Delhi"]);
});

test("compiles a state filter (string ops, IN)", () => {
  const { where, params } = compileFilter({
    op: "and",
    rules: [
      { field: "state", op: "in", value: ["Maharashtra", "Gujarat"] },
      { field: "total_spent", op: ">", value: 2000 },
    ],
  });
  assert.match(where, /c\.state IN \(\$1, \$2\)/);
  assert.deepEqual(params, ["Maharashtra", "Gujarat", 2000]);
});

test("numeric ops are rejected on state", () => {
  assert.throws(
    () => validateFilter({ op: "and", rules: [{ field: "state", op: ">", value: "Kerala" }] }),
    ValidationError,
  );
});

test("compiles IN with one placeholder per element", () => {
  const { where, params } = compileFilter({
    op: "and",
    rules: [{ field: "city", op: "in", value: ["Pune", "Jaipur", "Kochi"] }],
  });
  assert.match(where, /c\.city IN \(\$1, \$2, \$3\)/);
  assert.deepEqual(params, ["Pune", "Jaipur", "Kochi"]);
});

test("count query selects count(*)", () => {
  const { where } = customerCount({
    op: "and",
    rules: [{ field: "age", op: "<", value: 30 }],
  });
  assert.match(where, /SELECT count\(\*\)::int AS count FROM customers c WHERE/);
});

// ─── injection / abuse safety ───────────────────────────────────────

test("rejects unknown field", () => {
  assert.throws(
    () =>
      validateFilter({
        op: "and",
        rules: [{ field: "password", op: "=", value: "x" }],
      }),
    ValidationError,
  );
});

test("rejects illegal operator for field type", () => {
  assert.throws(
    () =>
      validateFilter({
        op: "and",
        rules: [{ field: "city", op: ">", value: "Mumbai" }],
      }),
    ValidationError,
  );
});

test("rejects type mismatch", () => {
  assert.throws(
    () =>
      validateFilter({
        op: "and",
        rules: [{ field: "total_spent", op: ">", value: "lots" }],
      }),
    ValidationError,
  );
});

test("injection attempt is treated as a literal value, never SQL", () => {
  const { where, params } = compileFilter({
    op: "and",
    rules: [{ field: "city", op: "=", value: "'; DROP TABLE customers; --" }],
  });
  // the malicious string is a bound parameter, not part of the SQL text
  assert.match(where, /c\.city = \$1/);
  assert.deepEqual(params, ["'; DROP TABLE customers; --"]);
  assert.doesNotMatch(where, /DROP/);
});
