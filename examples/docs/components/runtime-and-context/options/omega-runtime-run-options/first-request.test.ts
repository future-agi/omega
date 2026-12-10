// initialToolChoice sets tool_choice on the first request only; strictToolAllowlist removes the
// forge controls the runtime otherwise offers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./first-request.ts";

const lookupCall = (id: string) =>
  replyExchange(MODELS.openai, { id, toolCalls: [{ id: `call_${id}`, name: "lookup", arguments: {} }] });

test("the first request is forced to call a tool; the strict run is offered only lookup", async () => {
  const exchanges = [
    lookupCall("01"),
    replyExchange(MODELS.openai, { id: "02", text: "It shipped." }),
    replyExchange(MODELS.openai, { id: "03", text: "Let me check." }),
    lookupCall("04"),
    replyExchange(MODELS.openai, { id: "05", text: "It shipped." })
  ];
  const { requests } = await withReplay({ exchanges }, main);
  assert.deepEqual(requests.slice(0, 3).map((r) => r.body.tool_choice ?? "auto"), ["required", "auto", "auto"]);
  assert.deepEqual(requests[0]!.view.tools, ["lookup", "forge_tool"]);
  assert.deepEqual(requests[2]!.view.tools, ["lookup"]);
});

test("initialReasoningEffort sets the reasoning effort of the first request only", async () => {
  const exchanges = [
    lookupCall("01"),
    replyExchange(MODELS.openai, { id: "02", text: "It shipped." }),
    replyExchange(MODELS.openai, { id: "03", text: "Let me check." }),
    lookupCall("04"),
    replyExchange(MODELS.openai, { id: "05", text: "It shipped." })
  ];
  const { requests } = await withReplay({ exchanges }, main);
  assert.deepEqual(requests.map((r) => r.body.reasoning ?? null), [null, null, null, { effort: "high", summary: "auto" }, null]);
});
