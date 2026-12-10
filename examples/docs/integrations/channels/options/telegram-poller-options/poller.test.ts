import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlatformFetch, eventually } from "../../platform-fake.ts";
import { main } from "./poller.ts";

test("two 409 answers are each followed by errorBackoffMs through sleep, then the update is answered", async () => {
  const update = { update_id: 5, message: { message_id: 9, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "ping" } };
  const previous = globalThis.fetch;
  const fake = createPlatformFetch(previous, { telegramConflicts: 2, telegramUpdates: [update] });
  globalThis.fetch = fake.fetch;
  try {
    const { polls, waits } = await main("123456:demo-token");
    await eventually(() => fake.calls.some((c) => c.api === "sendMessage"));
    assert.deepEqual(waits, [5000, 5000]);
    assert.equal(polls, 3, "two refused polls and the one that returned the update");
    const poll = fake.calls.find((c) => c.api === "getUpdates")!;
    assert.equal(new URL(poll.url).searchParams.get("timeout"), "50");
    assert.equal(new URL(poll.url).searchParams.get("allowed_updates"), '["message"]');
    const sent = fake.calls.find((c) => c.api === "sendMessage")!;
    assert.equal(sent.body.text, "You said: ping");
  } finally {
    globalThis.fetch = previous;
  }
});
