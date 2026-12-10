// inputSchema is enforced before execute (validateToolInput, on by default), and a tool written with
// an OpenAI-style `parameters` field is refused when it is registered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, registerWithParameters } from "./input-schema.ts";

const MODEL = "openai:gpt-4o-mini";
const call = (id: string, percent: number) => replyExchange(MODEL, {
  id,
  toolCalls: [{ id: `call_${id}`, name: "set_discount", arguments: { percent } }]
});

test("a call that breaks the schema never runs; the model reads why and retries", async () => {
  const { result, requests } = await withReplay(
    { exchanges: [call("01", 80), call("02", 50), replyExchange(MODEL, { id: "03", text: "50% is the most I can give." })] },
    () => main()
  );

  assert.deepEqual(result.applied, [50]);
  assert.equal(result.result.toolResults[0]!.ok, false);
  assert.equal(
    result.result.toolResults[0]!.error,
    "Invalid input for set_discount: input.percent must be <= 50. Fix the arguments and call the tool again."
  );
  assert.match(requests[1]!.view.toolResults[0]!.output, /must be <= 50/);
});

test("validateToolInput: false sends the call to execute unchecked", async () => {
  const { result } = await withReplay(
    { exchanges: [call("01", 80), replyExchange(MODEL, { id: "02", text: "Done: 80% off." })] },
    () => main({ validateToolInput: false })
  );
  assert.deepEqual(result.applied, [80]);
});

test("registering a tool with parameters instead of inputSchema throws", () => {
  assert.equal(registerWithParameters(), "Tool lookup has no inputSchema (did you mean inputSchema instead of parameters?)");
});
