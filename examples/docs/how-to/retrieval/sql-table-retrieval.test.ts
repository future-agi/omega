// Table retrieval for text-to-SQL with no key and no network: a scripted model stands in for a
// real one, and the database is an in-memory node:sqlite file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { scriptedModel } from "@omega/core/testing";
import { createSqlQuestionAnswerer } from "@omega/core";
import { createShopEngine, main, openLargeShop, sqliteClient } from "./sql-table-retrieval.js";

const TOP_SPENDER = "SELECT c.name, SUM(o.total) AS spent FROM customers c JOIN orders o ON o.customer_id = c.id " +
  "GROUP BY c.name ORDER BY spent DESC LIMIT 1";

/** The two replies a real model would give: the statement in a fence, then the answer. */
const replies = () => scriptedModel({
  turns: [`\`\`\`sql\n${TOP_SPENDER}\n\`\`\``, "Grace has spent the most: 99."],
});

async function example() {
  return main(replies());
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  "tables: orders, customers",
  `sql: ${TOP_SPENDER}`,
  "answer: Grace has spent the most: 99.",
];

test("the engine retrieves the shop tables and answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(result.rows, [["Grace", 99]]);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/sql-table-retrieval.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("the SQL prompt holds only the retrieved tables, and the whole schema is too large", async () => {
  const model = replies();
  await createShopEngine(openLargeShop(), model).ask("Which customer has spent the most?");
  const prompt = String(model.requests[0]?.messages[0]?.content);
  assert.match(prompt, /Table customers \(table\)/);
  assert.match(prompt, /Table orders \(table\)/);
  assert.doesNotMatch(prompt, /warehouse_zone/);
  const whole = createSqlQuestionAnswerer({
    client: sqliteClient(openLargeShop()), dialect: "sqlite", model: replies(), maxSchemaChars: 1_500,
  });
  await assert.rejects(whole.ask("Which customer has spent the most?"), { code: "schema_too_large" });
});
}
