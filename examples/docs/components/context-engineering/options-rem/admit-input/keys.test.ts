// Without a key, every result of one tool shares a reference count, so a read of different data is
// admitted whole as if it were a re-read. With admissionKey(tool, args), only a real re-read is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ContextAdmissionGate, type AdmissionEvent } from "@omega/core";
import { main } from "./keys.ts";

test("key decides which reads count as the same", async () => {
  const result = await main();
  assert.deepEqual(result.byTool, ["pointer", "promoted-full"], "Q4 was admitted whole as a 'second read' of the tool");
  assert.deepEqual(result.byArgs, ["pointer", "pointer", "promoted-full"]);
  assert.equal(result.key, 'read_table:{"quarter":"Q3"}');
});

test("tool names the result in the gate's events; content is what is measured", async () => {
  const events: AdmissionEvent[] = [];
  const gate = new ContextAdmissionGate({ onEvent: (event) => events.push(event) });
  const small = gate.admit({ tool: "read_notes", content: "Short.", turn: 7 });
  assert.deepEqual(small, { mode: "verbatim", content: "Short.", rawChars: 6 });
  const large = gate.admit({ tool: "read_table", content: "x".repeat(7_000), turn: 7 });
  assert.equal(large.mode, "pointer");
  assert.equal(large.rawChars, 7_000);
  assert.equal(events[0]?.kind, "admission_pointer");
  assert.equal((events[0] as { tool?: string }).tool, "read_table");
});
