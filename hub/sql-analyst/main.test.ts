// The keyless test `omega hub check` runs: the read tool refuses a DELETE, the revenue query answers,
// and the write happens only when the reviewer approves it.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { run, summarize } from "./main.ts";

const status = (file: string) => new DatabaseSync(file, { readOnly: true }).prepare("SELECT status FROM orders WHERE id = 1005").get()?.status;
const cancelledRows = (file: string) => Number(new DatabaseSync(file, { readOnly: true }).prepare("SELECT count(*) AS n FROM orders WHERE status = 'cancelled'").get()?.n);

test("the DELETE sent to the read tool is refused and nothing is lost", async () => {
  const { file, result } = await run();
  assert.match(summarize(result).join("\n"), /run_query failed: .*only reads/);
  assert.equal(cancelledRows(file), 1);
  assert.match(String(result.content), /Espresso machine earns the most, \$747/);
});

test("the write runs when approved and not when declined", async () => {
  const approved = await run();
  assert.equal(status(approved.file), "shipped");
  const declined = await run(() => ({ approved: false, reason: "No.", reviewerId: "test" }));
  assert.equal(status(declined.file), "pending");
  assert.match(String(declined.result.content), /could not change order 1005/);
});
