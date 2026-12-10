import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { FakeRoom } from "../../fake-room.ts";
import { main } from "./append.ts";

test("source and metadata are recorded on realtime.input.appended; the source defaults to user", async () => {
  const exchanges = [replyExchange("openai:gpt-4o-mini", { id: "01", text: "Sorry: a replacement for order 88 is on its way." })];
  const { result } = await withReplay({ exchanges }, main);
  assert.deepEqual(result.recorded, [
    { source: "user", metadata: undefined },
    { source: "frontend", metadata: { form: "order-picker", orderId: "88" } }
  ]);
});

test("the model sees both parts as one user message, with no source and no metadata", async () => {
  const exchanges = [replyExchange("openai:gpt-4o-mini", { id: "01", text: "Sorry: a replacement for order 88 is on its way." })];
  const { requests } = await withReplay({ exchanges }, main);
  const messages = requests[0]!.view.messages;
  assert.deepEqual(messages.map((m) => [m.role, m.text]), [["user", "My order arrived broken.\nOrder 88, placed on the web shop."]]);
  assert.doesNotMatch(JSON.stringify(requests[0]!.body), /frontend|order-picker/);
});

test("over the data channel, a missing or unknown source is recorded as transport", async () => {
  const room = new FakeRoom();
  const adapter = createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], agent: { id: "a", name: "A", instructions: "x", model: "m" } }).start();
  await room.send({ kind: "realtime.input.append", input: "one" });
  await room.send({ kind: "realtime.input.append", input: "two", source: "caller" });
  await room.send({ kind: "realtime.input.append", input: "three", source: "system" });
  const sources = (await adapter.bridge.session.events())
    .filter((e) => e.kind === "realtime.input.appended")
    .map((e) => e.data.source);
  assert.deepEqual(sources, ["transport", "transport", "system"]);
});
