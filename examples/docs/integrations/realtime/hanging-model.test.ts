import assert from "node:assert/strict";
import { test } from "node:test";
import { settle, withHangingModel } from "./hanging-model.ts";

test("a request stays open until its signal aborts, then rejects with the reason; fetch is put back", async () => {
  const before = globalThis.fetch;
  const { result, requests } = await withHangingModel(async () => {
    const controller = new AbortController();
    let settled = false;
    const pending = fetch("https://api.openai.com/v1/responses", { signal: controller.signal }).finally(() => { settled = true; });
    await settle();
    const stillOpen = !settled;
    controller.abort(new Error("stop"));
    const reason = await pending.then(() => "answered", (error: Error) => error.message);
    return { stillOpen, reason };
  });
  assert.deepEqual(result, { stillOpen: true, reason: "stop" });
  assert.equal(requests, 1);
  assert.equal(globalThis.fetch, before);
});
