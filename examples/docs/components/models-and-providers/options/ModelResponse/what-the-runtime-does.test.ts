// Pins the "What happens" table for ModelResponse: tool calls run and are answered on a second call,
// usage is summed field by field, a blank answer gets one retry with tools and thinking off, a decline
// ends the run as it is and runs none of its tool calls, a turn cut at the output limit runs none of its
// tool calls and asks again, a handoff is reported, and learning signals become learning items.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaFinalResponseRequiredError, type ModelRequest } from "@omega/core";
import { main, whatHappens } from "./what-the-runtime-does.ts";

test("what the run does with each response", async () => {
  assert.deepEqual(await whatHappens(), [
    "content and usage",
    "  calls: 1",
    '  content "Lisbon.", usage {"inputTokens":40,"outputTokens":3,"totalTokens":43}',
    "toolCalls, then an answer",
    "  calls: 2",
    '  content "Lisbon.", usage {"inputTokens":70,"outputTokens":8,"totalTokens":78}, ' +
      'learning item "Tool capital_of succeeded for arguments linked to call call_1."',
    "blank, then an answer",
    '  calls: 2 (call 2: toolChoice none, reasoningEffort "")',
    '  content "Lisbon.", usage {"inputTokens":40,"outputTokens":3,"totalTokens":43}',
    "blank twice",
    '  calls: 2 (call 2: toolChoice none, reasoningEffort "")',
    "  threw OmegaFinalResponseRequiredError (OMEGA_FINAL_RESPONSE_REQUIRED)",
    "decline: classifier_refusal",
    "  calls: 1",
    '  content "I can\'t help with that.", decline classifier_refusal/refusal',
    "decline: content_blocked",
    "  calls: 1",
    '  content "", decline content_blocked/SAFETY',
    "decline beside toolCalls",
    "  calls: 1",
    '  content "", decline content_blocked/SAFETY, capital_of "not run: the provider declined this turn", ' +
      'learning item "Tool capital_of failed with error: not run: the provider declined this turn."',
    "toolCalls at the output limit, then an answer",
    "  calls: 2",
    '  content "Lisbon.", usage {"inputTokens":40,"outputTokens":3,"totalTokens":43}, ' +
      'capital_of "not run: the provider stopped this turn at its output limit (length), so its tool calls may be cut short; ' +
      'send them again, fewer or smaller", learning item "Tool capital_of failed with error: not run: the provider stopped ' +
      'this turn at its output limit (length), so its tool calls may be cut short; send them again, fewer or smaller."',
    "handoff",
    "  calls: 1",
    '  content "", handoff to billing',
    "learningSignals",
    "  calls: 1",
    '  content "Lisbon.", usage {"inputTokens":40,"outputTokens":3,"totalTokens":43}, learning item "Answer in one word."'
  ]);
});

test("the tool result reaches the second call, paired with the call's id", async () => {
  const seen: ModelRequest[] = [];
  const call = { id: "call_1", name: "capital_of", arguments: { country: "Portugal" } };
  const result = await main([{ content: "", toolCalls: [call] }, { content: "Lisbon." }], seen);
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0]!.ok, true);
  const tool = seen[1]!.messages.find((message) => message.role === "tool");
  assert.equal(tool?.toolCallId, "call_1");
  assert.equal(tool?.content, JSON.stringify({ country: "Portugal", capital: "Lisbon" }));
});

test("a decline beside toolCalls runs no tool and calls the model once; the result records each call as not run", async () => {
  const seen: ModelRequest[] = [];
  const call = { id: "call_1", name: "capital_of", arguments: { country: "Portugal" } };
  const decline = { kind: "classifier_refusal", providerReason: "refusal" } as const;
  const result = await main([{ content: "I can't.", toolCalls: [call], decline }, { content: "Lisbon." }], seen);
  assert.equal(seen.length, 1);
  assert.deepEqual(result.decline, decline);
  assert.equal(result.content, "I can't.");
  assert.deepEqual(result.toolResults, [{
    id: "call_1",
    name: "capital_of",
    ok: false,
    content: null,
    error: "not run: the provider declined this turn",
    metadata: { runtimeNotRun: "provider_declined", providerReason: "refusal" }
  }]);
});

test("a second blank answer throws, naming the reason and the turn", async () => {
  await assert.rejects(main([{ content: "" }, { content: [] }]), (error: unknown) => {
    assert.ok(error instanceof OmegaFinalResponseRequiredError);
    assert.equal(error.reason, "empty_response");
    return true;
  });
});

test("usage fields a provider leaves out stay out; the run derives the total from the parts it reported", async () => {
  const result = await main([
    { content: "", toolCalls: [{ id: "c1", name: "capital_of", arguments: { country: "Portugal" } }] },
    { content: "Lisbon.", usage: { outputTokens: 2, reasoningTokens: 7 } }
  ]);
  assert.deepEqual(result.usage, { outputTokens: 2, reasoningTokens: 7, totalTokens: 9 });
});

test("raw.finishReason names the provider's ending in the error", async () => {
  const blank = { content: "", raw: { finishReason: "MAX_TOKENS" } };
  await assert.rejects(main([blank, blank, blank, blank]), (error: unknown) => {
    assert.ok(error instanceof OmegaFinalResponseRequiredError);
    assert.equal(error.providerFinishReason, "MAX_TOKENS");
    assert.match(error.message, /The provider ended it with "MAX_TOKENS"\./);
    return true;
  });
});
