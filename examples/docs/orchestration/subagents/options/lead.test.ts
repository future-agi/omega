// The scripted lead asks for its tool calls once, then answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { scriptedLead } from "./lead.ts";

test("one turn of tool calls, then the answer", async () => {
  const lead = scriptedLead([{ name: "t", arguments: { a: 1 } }], "ok");
  const request = {} as Parameters<typeof lead.generate>[0];
  const first = await lead.generate(request);
  assert.deepEqual(first.toolCalls, [{ id: "call_1", name: "t", arguments: { a: 1 } }]);
  assert.equal((await lead.generate(request)).content, "ok");
});
