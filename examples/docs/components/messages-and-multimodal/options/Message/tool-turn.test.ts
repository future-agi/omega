// The tool call and its result are replayed in each wire format, paired by id; id, createdAt and
// metadata are not sent. providerMetadata goes back as extra_content on Chat Completions only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./tool-turn.ts";

test("Responses: a function_call item and a function_call_output item with the same call id", async () => {
  const { result, requests } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: "At 09:00." })] }, () => main());
  assert.equal(result.content, "At 09:00.");
  const input = requests[0]!.body.input as Record<string, unknown>[];
  assert.deepEqual(input[1], { type: "function_call", call_id: "call_7", name: "look_up_order", arguments: '{"orderId":"A-1001"}' });
  assert.deepEqual(input[2], { type: "function_call_output", call_id: "call_7", output: '{"status":"shipped","eta":"2026-09-26"}' });
  assert.equal(JSON.stringify(input).includes("c2lnLTc="), false, "providerMetadata is not sent on the Responses route");
  assert.equal(JSON.stringify(input).includes("orders-db"), false, "metadata is not sent");
  assert.equal(JSON.stringify(input).includes("2026-09-24T09:00Z"), false, "createdAt is not sent");
});

test("Chat Completions and Anthropic: the same pairing in their own shapes", async () => {
  const chat = await withReplay({ exchanges: [replyExchange(MODELS.google, { text: "ok" })] }, () => main(MODELS.google));
  const messages = chat.requests[0]!.body.messages as Record<string, unknown>[];
  const replayed = (messages[2]!.tool_calls as Record<string, unknown>[])[0]!;
  assert.equal(replayed.id, "call_7");
  assert.deepEqual(replayed.extra_content, { google: { thought_signature: "c2lnLTc=" } }, "providerMetadata is sent back unchanged");
  assert.deepEqual(messages[3], { role: "tool", tool_call_id: "call_7", content: '{"status":"shipped","eta":"2026-09-26"}' });

  const anthropic = await withReplay({ exchanges: [replyExchange(MODELS.anthropic, { text: "ok" })] }, () => main(MODELS.anthropic));
  const turns = anthropic.requests[0]!.body.messages as { role: string; content: { type: string; id?: string; tool_use_id?: string }[] }[];
  assert.deepEqual(
    turns[1]!.content.find((block) => block.type === "tool_use"),
    { type: "tool_use", id: "call_7", name: "look_up_order", input: { orderId: "A-1001" } },
    "Anthropic's route sends no other vendor's providerMetadata"
  );
  assert.equal(JSON.stringify(anthropic.requests[0]!.body).includes("c2lnLTc="), false);
  assert.equal(turns[2]!.content[0]!.tool_use_id, "call_7");
});
