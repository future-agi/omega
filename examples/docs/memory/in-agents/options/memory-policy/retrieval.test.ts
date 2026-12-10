// retrieval reaches the recall search (minScore drops the weaker match), and a quoted input is an
// exact lookup that ignores the policy: its match scores 3.00, under minScore 4, and is still recalled.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./retrieval.ts";

test("the policy filters normal recall; a quoted input bypasses it", async () => {
  const exchanges = [answer("01", "Gate B12."), answer("02", "Gate B12."), answer("03", "Gate B12.")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.plain.memoriesRecalled?.map((r) => r.content), [
    "Flight TP123 boards at gate B12.",
    "Gate B14 is closed for repairs."
  ]);
  assert.deepEqual(result.filtered.memoriesRecalled?.map((r) => r.content), ["Flight TP123 boards at gate B12."]);
  assert.deepEqual(result.quoted.memoriesRecalled?.map((r) => r.content), ["Flight TP123 boards at gate B12."]);
  assert.match(requests[0]!.view.system, /score=5\.50 [^\n]*TP123[\s\S]*score=3\.50 [^\n]*B14/);
  assert.match(requests[2]!.view.system, /score=3\.00 [^\n]*Flight TP123 boards at gate B12\./);
});
