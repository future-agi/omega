// auto: a streaming request and events. off: a plain JSON request and no events. required: runs on
// a provider with stream(), and refuses one without it before any call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./streaming-modes.ts";

const answer = () => replyExchange(MODELS.openai, { text: "Lisbon is the capital of Portugal." });

test('"auto" (the default) streams from a provider that can', async () => {
  const { result, requests } = await withReplay({ exchanges: [answer()] }, () => main("auto"));
  assert.equal(requests[0]!.body.stream, true);
  assert.ok(result.kinds.includes("model.stream.delta"));
});

test('"off" sends a non-streaming request, and the callback receives nothing', async () => {
  const { result, requests } = await withReplay({ exchanges: [answer()] }, () => main("off"));
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.equal("stream" in requests[0]!.body, false);
  assert.deepEqual(result.kinds, []);
});

test('"required" streams from OpenAI and refuses echo, which has no stream()', async () => {
  const { result } = await withReplay({ exchanges: [answer()] }, () => main("required"));
  assert.ok(result.kinds.includes("model.stream.completed"));
  await assert.rejects(main("required", "echo"), { message: "Model provider echo does not support streaming." });
  const auto = await main("auto", "echo");
  assert.deepEqual(
    auto.kinds,
    ["model.stream.started", "model.stream.delta", "model.stream.completed"],
    "echo under auto: the synthetic sequence, the whole answer in one delta"
  );
});
