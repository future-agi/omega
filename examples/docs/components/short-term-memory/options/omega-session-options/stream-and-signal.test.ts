// onModelStreamEvent receives the answer as it streams; an aborted signal stops the run before any
// request is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./stream-and-signal.ts";

test("stream deltas add up to the answer; an aborted signal rejects with AbortError", async () => {
  const exchanges = [replyExchange(MODELS.openai, { id: "01", text: "Hello there, traveller." }, { stream: true })];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.streamed.content, "Hello there, traveller.");
  assert.ok(result.deltas.length > 1, "the answer arrives in more than one delta");
  assert.equal(result.deltas.join(""), "Hello there, traveller.");
  assert.equal(result.aborted, "AbortError");
  assert.equal(requests.length, 1, "the aborted run sent no request");
});
