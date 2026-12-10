// Text-to-SQL with no key and no network: a scripted model stands in for a real one, and the
// database is an in-memory node:sqlite file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { scriptedModel } from "@omega/core/testing";
import { SqlQuestionError } from "@omega/core";
import { createShopAnswerer, main, openShop } from "./answer-questions-from-a-sql-database.js";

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
  `sql: ${TOP_SPENDER}`,
  'rows: [["Grace",99]]',
  "answer: Grace has spent the most: 99.",
  "attempts: 1",
];

test("the chain writes one query, runs it and answers from the rows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(result.columns, ["name", "spent"]);
  assert.equal(result.truncated, false);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/answer-questions-from-a-sql-database.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("the schema prompt shows the tables, their columns and sample rows", async () => {
  const model = replies();
  await createShopAnswerer(openShop(), model).ask("Which customer has spent the most?");
  const prompt = String(model.requests[0]?.messages[0]?.content);
  assert.match(prompt, /Table customers \(table\)/);
  assert.match(prompt, /Columns: id INTEGER primary key; name TEXT not null; country TEXT not null/);
  assert.match(prompt, /\[1,"Ada","UK"\]/);
});

test("a write is refused, never runs, and the retry's prompt carries only the reason code", async () => {
  const db = openShop();
  const model = scriptedModel({ turns: ["DELETE FROM orders", "DROP TABLE orders"] });
  await assert.rejects(createShopAnswerer(db, model).ask("Clear the orders"), (error: unknown) => {
    assert.ok(error instanceof SqlQuestionError);
    assert.equal(error.code, "attempts_exhausted");
    assert.equal(error.lastFailure, "refused");
    return true;
  });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM orders").get() as { n: number }).n, 4);
  assert.match(String(model.requests[1]?.messages.at(-1)?.content), /reason: not_read_only/);
});

test("a failed statement is retried with the error code, and the retry fixes it", async () => {
  const model = scriptedModel({ turns: ["SELECT nme FROM customers", "SELECT name FROM customers ORDER BY id", "Ada, Grace and Linus."] });
  const result = await createShopAnswerer(openShop(), model).ask("Who are the customers?");
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.rows, [["Ada"], ["Grace"], ["Linus"]]);
  const retry = String(model.requests[1]?.messages.at(-1)?.content);
  assert.match(retry, /error code: database_error/);
  assert.doesNotMatch(retry, /no such column/);
});
}
