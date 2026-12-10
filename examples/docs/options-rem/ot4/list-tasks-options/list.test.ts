// What taskIds, limit and datasetPath do to the list the built-in adapters return.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAdapter } from "@omega/agent-harness";
import { main } from "./list.ts";

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-list-tasks-"));
  return { dir, result: await main(dir) };
}

test("taskIds keeps the listed ids in the adapter's own order; unknown ids are skipped", async (t) => {
  const { dir, result } = await run();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const order = result.all;
  assert.deepEqual(result.picked, order.filter((id) => id === "write-file" || id === "answer-pong"));
  assert.ok(order.indexOf("answer-pong") < order.indexOf("write-file"));
  assert.deepEqual(result.picked, ["answer-pong", "write-file"]);
});

test("limit keeps the first n, after taskIds", async (t) => {
  const { dir, result } = await run();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(result.firstTwo, result.all.slice(0, 2));
  assert.deepEqual(result.pickedThenCut, ["answer-pong"]);
});

test("datasetPath replaces the bundled tasks with the file's; a bad line throws with its number", async (t) => {
  const { dir, result } = await run();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(result.ownDataset, ["order-status"]);
  const bad = join(dir, "bad.jsonl");
  writeFileSync(bad, '{"taskId":"x","goal":"y","tools":[],"expected":[]}\n');
  await assert.rejects(createAdapter("toolcall").listTasks({ datasetPath: bad }), /bad\.jsonl:1: tools must be a non-empty array/);
});

test("the smoke adapter ignores datasetPath", async () => {
  const smoke = createAdapter("smoke");
  assert.deepEqual(
    (await smoke.listTasks({ datasetPath: "/no/such/file.jsonl" })).map((task) => task.id),
    (await smoke.listTasks()).map((task) => task.id)
  );
});
