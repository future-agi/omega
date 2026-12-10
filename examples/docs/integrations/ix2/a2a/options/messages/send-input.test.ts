// What each form of A2ASendMessageInput puts on the wire.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./send-input.ts";
import { main as output } from "./send-input-output.ts";

test("content, parts, message and the fields around them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines.length, 7);
  assert.match(lines[1]!, /"kind":"data","data":\{"name":"trip","payload":\{"id":"T-9"\}\}/);
  assert.match(lines[3]!, /^message: \{"messageId":"a2a_msg_…","role":"user"/, "a whole message is sent as given");
  assert.match(lines[4]!, /"messageId":"msg-2".*"contextId":"ctx-task-1","taskId":"task-1"/);
  assert.equal(lines[6], '  also: {"configuration":{"blocking":true,"acceptedOutputModes":["text/plain"]},"metadata":{"tenant":"acme"}}');
  assert.equal(typeof main, "function");
});
