// A signature the model sent is replayed as it came; a call with none gets the placeholder only
// when thoughtSignatureFallback is on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./gemini.ts";

type Replayed = { role: string; tool_calls?: { extra_content?: unknown }[] }[];

function exchanges(extraContent?: unknown) {
  const call = { id: "call_01", name: "get_weather", arguments: { city: "Lisbon" }, ...(extraContent ? { extraContent } : {}) };
  return [
    replyExchange(MODELS.google, { id: "01", toolCalls: [call] }),
    replyExchange(MODELS.google, { id: "02", text: "Sunny and 24 degrees." })
  ];
}

async function replayedExtra(fallback: boolean, extraContent?: unknown) {
  const { requests } = await withReplay({ exchanges: exchanges(extraContent) }, () => main(fallback));
  const assistant = (requests[1]!.body.messages as Replayed).find((m) => m.role === "assistant");
  return assistant!.tool_calls![0]!.extra_content;
}

test("an unsigned call gets the placeholder with the fallback on, and nothing with it off", async () => {
  assert.deepEqual(await replayedExtra(true), { google: { thought_signature: "skip_thought_signature_validator" } });
  assert.equal(await replayedExtra(false), undefined);
});

test("a signature the model sent is replayed unchanged", async () => {
  const signed = { google: { thought_signature: "c2lnbmF0dXJl" } };
  assert.deepEqual(await replayedExtra(true, signed), signed);
  assert.deepEqual(await replayedExtra(false, signed), signed);
});
