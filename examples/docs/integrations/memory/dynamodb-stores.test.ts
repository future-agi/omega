// The DynamoDB stores with no AWS account: a stand-in table answers the six commands.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { FakeTable, main } from "./dynamodb-stores.js";

const output = [
  "thread: user: How much is the Aurora? | assistant: Fifty dollars.",
  "waiting runs: run-1",
  "bad id: invalid_input",
];

if (process.argv.includes("--example")) {
  await main();
} else {
const { test } = await import("node:test");

test("a conversation and a run round-trip through one table", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const table = new FakeTable();
  const { loaded, waiting } = await main(table);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(loaded.length, 2);
  assert.equal(waiting.length, 1);
  assert.ok(table.commands.includes("TransactWriteItems"));
  assert.ok([...table.items.keys()].some((key) => key.startsWith("thread#support-chat|msg#")));
  assert.ok([...table.items.keys()].includes("run#run-1|head"));
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/integrations/memory/dynamodb-stores.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});
}
