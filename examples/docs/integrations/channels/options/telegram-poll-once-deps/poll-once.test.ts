import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./poll-once.ts";

test("each call asks from the offset, dispatches text messages, and returns one past the highest update id", async () => {
  const updates = [
    { update_id: 700, message: { message_id: 3, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "hi" } },
    { update_id: 701, message: { message_id: 4, from: { id: 42 }, chat: { id: 42, type: "private" } } }
  ];
  const urls: URL[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    urls.push(url);
    const offset = Number(url.searchParams.get("offset"));
    return Response.json({ ok: true, result: updates.filter((u) => u.update_id >= offset) });
  }) as typeof fetch;
  try {
    const { offsets, received } = await main("123456:demo-token");
    assert.deepEqual(offsets, [702, 702], "an empty batch returns the offset it was given");
    assert.deepEqual(received.map((event) => event.text), ["hi"], "the update with no text is skipped");
    assert.deepEqual(urls.map((url) => url.searchParams.get("offset")), ["0", "702"]);
    assert.equal(urls[0]!.searchParams.get("timeout"), "0");
    assert.equal(urls[0]!.pathname, "/bot123456:demo-token/getUpdates");
  } finally {
    globalThis.fetch = previous;
  }
});

test("an ok: false answer throws, and nothing is dispatched", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ ok: false, error_code: 401, description: "Unauthorized" })) as typeof fetch;
  try {
    await assert.rejects(main("bad"), /telegram getUpdates failed \(401\): Unauthorized/);
  } finally {
    globalThis.fetch = previous;
  }
});
