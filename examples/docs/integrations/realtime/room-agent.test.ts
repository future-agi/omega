import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeRealtimeDataChannelCommand } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { FakeRoom } from "./fake-room.ts";
import { main as client } from "./room-agent-client.ts";
import { main as output, RECORDED } from "./room-agent-output.ts";
import { joinRoom } from "./room-agent.ts";
import { connect } from "./room-client.ts";

test("start, append and commit are acknowledged, every session step is published, and the answer arrives", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.view.messages.map((m) => m.text), ["Where is order 88?"]);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "realtime.event realtime.session.started",
    "realtime.command.ack c1",
    "realtime.event realtime.input.appended",
    "realtime.command.ack c2",
    "realtime.event realtime.turn.committed",
    "realtime.event realtime.response.started",
    "realtime.event realtime.response.delta",
    "realtime.event realtime.response.delta",
    "realtime.event realtime.response.completed",
    "realtime.turn.result c3",
    "answer: Order 88 is packed and ships tomorrow."
  ]);
  assert.ok(result.room.published.some((m) => m.event?.kind === "realtime.response.model_stream"), "model stream events are published too");
  const options = result.room.publishOptions;
  assert.ok(options.every((o) => o?.reliable === true && o.topic === "omega.realtime"), "reliable, on the adapter's topic");
  assert.ok(options.every((o) => JSON.stringify([o?.destinationIdentities, (o as { destination_identities?: unknown })?.destination_identities]) === '[["caller"],["caller"]]'),
    "to the caller only, in both SDK spellings");
});

test("data on another topic is ignored; data with no topic is handled", async () => {
  await withReplay({ exchanges: [] }, async () => {
    const room = new FakeRoom();
    joinRoom(room);
    await room.send({ id: "x", kind: "realtime.session.start" }, "caller", "chat");
    assert.equal(room.published.length, 0);
    await room.send({ id: "y", kind: "realtime.session.start" }, "caller", undefined);
    assert.ok(room.published.some((m) => m.kind === "realtime.command.ack" && m.requestId === "y"));
  });
});

test("stop() detaches the listener", async () => {
  const room = new FakeRoom();
  const adapter = joinRoom(room);
  assert.equal(room.listenerCount("dataReceived"), 1);
  adapter.stop();
  assert.equal(room.listenerCount("dataReceived"), 0);
});

test("a malformed command, or a commit with nothing appended, comes back as realtime.command.error", async () => {
  const room = new FakeRoom();
  joinRoom(room);
  await room.sendRaw('{"kind":"realtime.dance"}');
  await room.send({ id: "c9", kind: "realtime.turn.commit" });
  const errors = room.published.filter((m) => m.kind === "realtime.command.error").map((m) => [m.requestId, m.error?.code, m.error?.message]);
  assert.deepEqual(errors, [
    [undefined, "invalid_realtime_data_channel_command", "Unsupported realtime data-channel command kind: realtime.dance."],
    ["c9", "realtime_command_failed", "Cannot commit an empty realtime turn for session call-1."]
  ]);
});

test("the client example runs as shown", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, client);
  assert.equal(result.room.listenerCount("dataReceived"), 0, "the example stops the adapter");
  assert.deepEqual(result.clientRoom.sentOptions, [1, 2, 3].map(() => ({ reliable: true, topic: "omega.realtime" })));
  assert.deepEqual(result.answers.map((m) => m.id), result.room.published.map((m) => m.id), "the client reads every answer, in order");
  const answer = result.answers.find((m) => m.kind === "realtime.turn.result");
  assert.equal((answer?.result?.output as { content: string }).content, "Order 88 is packed and ships tomorrow.");
});

test("a room without on and off: start() attaches nothing, and handleData takes the data instead", async () => {
  const { createRealtimeRoomDataChannelAdapter, decodeRealtimeDataChannelOutgoingMessage, encodeRealtimeDataChannelCommand } =
    await import("@omega/core");
  const published: string[] = [];
  const room = {
    localParticipant: {
      publishData: (data: Uint8Array) => { published.push(decodeRealtimeDataChannelOutgoingMessage(data).kind); }
    }
  };
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["caller"],
    agent: { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" },
    topic: "omega.realtime"
  });
  adapter.start();
  assert.deepEqual(published, []);
  const bytes = encodeRealtimeDataChannelCommand({ id: "s1", kind: "realtime.session.start" });
  assert.deepEqual(await adapter.handleData(bytes, { topic: "omega.realtime" }), [], "data with no sender is dropped");
  const answers = await adapter.handleData(bytes, { topic: "omega.realtime", participant: { identity: "caller" } });
  assert.deepEqual(answers.map((m) => m.kind), ["realtime.event", "realtime.command.ack"]);
  assert.deepEqual(published, ["realtime.event", "realtime.command.ack"]);
});

test("the client ignores data on other topics and publishes reliably on the agent's topic", async () => {
  const agentRoom = new FakeRoom();
  const clientRoom = agentRoom.connectClient("caller");
  const answers: string[] = [];
  const send = connect(clientRoom, "agent", (message) => answers.push(message.kind));
  await clientRoom.deliver(new TextEncoder().encode("{}"), "chat");
  assert.deepEqual(answers, [], "another topic's data never reaches onAnswer");
  // Another client's command on the agent's topic, as a real LiveKit room delivers it: it is not
  // an answer, and decoding it would throw, so the client skips anything the agent did not send.
  await clientRoom.emitFrom("bystander", encodeRealtimeDataChannelCommand({ id: "b1", kind: "realtime.session.start" }), "omega.realtime");
  assert.deepEqual(answers, [], "another participant's data never reaches onAnswer");
  await withReplay({ exchanges: [] }, async () => {
    joinRoom(agentRoom);
    await send({ id: "s1", kind: "realtime.session.start" });
  });
  assert.deepEqual(answers, ["realtime.event", "realtime.command.ack"]);
  assert.deepEqual(clientRoom.sentOptions, [{ reliable: true, topic: "omega.realtime" }]);
});
