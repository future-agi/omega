// ContextRotDetectorOptions: `interactive` relabels the stop, `dispositions` can turn it into a log
// entry, `kinds` and `flagEmptyResults` switch the empty-result check off. `dangling_reference`
// needs inputs a run does not pass, so it never fires inside runAgent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContextRotDetector, runAgent, tool } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./detector.ts";

const ANSWER = "I found no orders for ana@example.com.";
const searchThenAnswer = () => [
  callTools([{ id: "call_01", name: "search_orders", arguments: { email: "ana@example.com" } }]),
  answer(ANSWER, "02")
];
const signalsOf = (result: Awaited<ReturnType<typeof main>>) =>
  result.contextRot?.map((signal) => [signal.kind, signal.disposition]);

test("interactive: true stops the run the same way, labelled pause", async () => {
  const { result, requests } = await withReplay({ exchanges: searchThenAnswer().slice(0, 1) }, () =>
    main("attended")
  );
  assert.equal(requests.length, 1, "no second model call");
  assert.equal(result.content, "");
  assert.deepEqual(signalsOf(result), [["empty_result_consumed", "pause"]]);
});

test("a continue_logged disposition keeps the signal and lets the run reach its answer", async () => {
  const { result, requests } = await withReplay({ exchanges: searchThenAnswer() }, () => main("logOnly"));
  assert.equal(requests.length, 2, "the model was called again with the empty result");
  assert.equal(requests[1]!.view.toolResults[0]!.output, "[]");
  assert.equal(result.content, ANSWER);
  assert.deepEqual(signalsOf(result), [["empty_result_consumed", "continue_logged"]]);
});

test("kinds without empty_result_consumed, or flagEmptyResults: false, flag nothing", async () => {
  for (const detector of ["shapeOnly", "emptyIsFine"] as const) {
    const { result, requests } = await withReplay({ exchanges: searchThenAnswer() }, () => main(detector));
    assert.equal(requests.length, 2, `${detector}: the run goes on`);
    assert.equal(result.content, ANSWER);
    assert.equal(result.contextRot, undefined, `${detector}: no signal`);
  }
});

test("dangling_reference fires on a direct inspect, but never inside a run", async () => {
  const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
  const getOrder = tool({
    name: "get_order",
    description: "Get an order by id.",
    inputSchema: { order_id: "string" },
    execute: () => ({ status: "shipped" })
  });
  const support = { name: "Support", instructions: "Answer.", model: "openai:gpt-4o-mini", tools: [getOrder] };
  const exchanges = [
    callTools([{ id: "call_01", name: "get_order", arguments: { order_id: "ORD-99999" } }]),
    answer("It has shipped.", "02")
  ];
  const { result, requests } = await withReplay({ exchanges }, () =>
    runAgent(support, "Where is ORD-99999?", { rotDetector: detector })
  );
  assert.equal(requests.length, 2);
  assert.equal(result.contextRot, undefined, "the run passes no call arguments to the detector");

  const signal = detector.inspect({
    toolResult: result.toolResults[0]!,
    toolCallId: "call_01",
    turn: 1,
    toolCallArguments: { order_id: "ORD-99999" },
    priorSuccessfulOutputs: new Map([["call_00", { orders: [] }]])
  });
  assert.equal(signal?.kind, "dangling_reference");
  assert.equal(signal?.disposition, "halt_needs_review");
});
