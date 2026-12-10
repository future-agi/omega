// admissionGate's effect: the model sees a 2,383-character pointer instead of the 9,634-character
// result, can expand it with omega_expand, and the run's own tool result keeps the full content.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./admission-gate.ts";
import { answer, toolCall } from "./replies.ts";

test("a large result is admitted as a pointer and expanded on request", async () => {
  const exchanges = [
    toolCall("01", "read_appendix", {}),
    toolCall("02", "omega_expand", { id: "x1" }),
    answer("03", "The total is 1,240.")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(requests[0]!.view.tools, ["read_page", "read_appendix", "omega_expand"]);
  const pointer = requests[1]!.view.toolResults[0]!.output;
  assert.equal(pointer.length, 2383);
  assert.ok(pointer.startsWith(
    "[STORED OUTPUT x1 — 9634 chars total; showing first 1600 + last 600. " +
      'If (and only if) the elided middle is truly needed, call omega_expand {"id":"x1"}.]'
  ));
  assert.ok(pointer.endsWith('Total: 1,240."}'));
  const expanded = requests[2]!.view.toolResults[1]!.output;
  assert.equal(expanded.length, 9634);
  assert.equal(JSON.stringify(result.toolResults[0]!.content).length, 9634);
  assert.equal(result.content, "The total is 1,240.");
});
