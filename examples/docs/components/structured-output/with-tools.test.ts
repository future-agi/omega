// A tool-calling agent with an output contract: the tool turn is not parsed, the tool runs, and the
// final reply is parsed and checked. Both requests carry the tool and the contract.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { callTools, reply } from "./replies.ts";
import { main } from "./with-tools.ts";

const lookup = callTools([{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]);

test("runJson returns the checked value after the tool turn", async () => {
  const exchanges = [lookup, reply('{"orderId":"A-1042","status":"shipped","eta":"2 October"}', "02")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.value, { orderId: "A-1042", status: "shipped", eta: "2 October" });
  assert.equal(result.validation.passed, true);
  assert.deepEqual(result.run.toolResults.map((toolResult) => [toolResult.name, toolResult.ok]), [
    ["lookup_order", true]
  ]);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.deepEqual(request.view.tools, ["lookup_order"], "the tool is offered on every request");
    assert.match(request.view.system, /Structured output contract:/, "and the contract is in the system message");
  }
  assert.equal(requests[1]!.view.toolResults[0]!.output, '{"orderId":"A-1042","status":"shipped","eta":"2 October"}');
});

test("the final reply is still checked: a status outside the enum gets a repair turn, then throws", async () => {
  const lost = '{"orderId":"A-1042","status":"lost","eta":"2 October"}';
  const exchanges = [lookup, reply(lost, "02"), reply(lost, "03")];
  await assert.rejects(
    withReplay({ exchanges }, main),
    /^OmegaStructuredOutputError: Structured output failed validation: .*status/
  );
});
