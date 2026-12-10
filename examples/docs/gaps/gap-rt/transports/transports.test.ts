import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import {
  WebSocketRealtimeTransport,
  bindRealtimeTransport,
  createLoopbackRealtimeTransportPair,
  createRealtimeDuplexRoom,
  createRealtimeLoopbackChannelPair,
  createRealtimeMediaFrameFanout,
  createWebRtcRealtimeTransport,
  describeRealtimeTransport,
  type RealtimeRoomMediaFrame
} from "@omega/core";
import { startLoopbackWebSocketServer } from "../shared/ws-server.ts";
import { main as channels } from "./channels.ts";
import { MessagePortTransport, main as custom } from "./custom.ts";
import { main as describe } from "./describe.ts";
import { MODEL, main as roomOutput, orderDeskModel } from "./duplex-room-output.ts";
import { serveOrderDesk } from "./duplex-room.ts";
import { main as fanout } from "./fanout.ts";
import { main as loopback } from "./loopback.ts";
import { createFakePeerPair } from "./webrtc-fakes.ts";
import { main as webrtcOutput } from "./webrtc-output.ts";
import { connect } from "./webrtc.ts";
import { main as websocketOutput } from "./websocket-output.ts";
import { serveDesk } from "./websocket.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => c.arguments[0]);

test("loopback: four frames arrive in order with sequence, MIME type and the final flag", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await loopback();
  assert.deepEqual(lines(log), [
    "#1 text/plain Order",
    "#2 text/plain 88",
    "#3 text/plain ships",
    "#4 text/plain tomorrow. (final)",
    "sent 4, received 4"
  ]);
  assert.equal(result.agentStats.kind, "loopback");
  assert.equal(result.agentStats.droppedFraction, 0, "the loopback transport never reports drops");
});

test("describe: every kind has a descriptor; webrtc, sip and pstn are marked as needing your driver", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await describe();
  assert.deepEqual(lines(log), [
    "loopback   data-channel  audio+text+data        server",
    "websocket  websocket     audio+text+data        browser,server",
    "webrtc     webrtc        audio+video+data       browser,mobile,server",
    "sip        sip           audio                  server,telephony",
    "pstn       pstn          audio                  server,telephony",
    "custom     custom        audio+video+text+data  browser,mobile,server,telephony,embedded,custom"
  ]);
  for (const kind of ["webrtc", "sip", "pstn"] as const) {
    assert.equal(describeRealtimeTransport(kind).metadata?.seam, true, `${kind} says a driver must be passed in`);
  }
  assert.equal(describeRealtimeTransport("loopback").metadata, undefined);
});

test("websocket: a real WebSocket on loopback carries the question and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await websocketOutput();
  assert.deepEqual(lines(log), ["negotiated: websocket", "answer: Order 88 ships tomorrow.", "sent 1, received 1"]);
  assert.equal(result.stats.kind, "websocket");
});

test("websocket: with the default Blob binaryType, binary frames are read and arrive in order", async () => {
  const server = await startLoopbackWebSocketServer((socket) => void serveDesk(socket));
  try {
    const socket = new WebSocket(server.url); // binaryType stays "blob"
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    assert.equal(socket.binaryType, "blob", "Node's global WebSocket hands binary messages over as a Blob");
    const transport = new WebSocketRealtimeTransport(socket);
    const answers: Array<{ text: string; sequence: number | undefined }> = [];
    const bothAnswered = new Promise<void>((resolve) => {
      transport.onReceive((frame) => {
        answers.push({ text: new TextDecoder().decode(frame.data), sequence: frame.sequence });
        if (answers.length === 2) resolve();
      });
    });
    await transport.negotiate({});
    transport.send({ data: new TextEncoder().encode("Where is order 88?"), sequence: 1 });
    transport.send({ data: new TextEncoder().encode("And order 12?"), sequence: 2 });
    await Promise.race([
      bothAnswered,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`only ${answers.length} of 2 answers arrived`)), 2000))
    ]);
    assert.deepEqual(answers, [
      { text: "Order 88 ships tomorrow.", sequence: 1 },
      { text: "Which order?", sequence: 2 }
    ]);
    assert.equal(socket.binaryType, "blob", "the transport reads the Blob; it does not change the socket");
    assert.equal(transport.stats().framesReceived, 2);
    transport.close();
  } finally {
    await server.close();
  }
});

test("websocket: negotiate does not wait for the socket to open; sending while it connects throws", async () => {
  const server = await startLoopbackWebSocketServer(() => {});
  try {
    const socket = new WebSocket(server.url);
    const transport = new WebSocketRealtimeTransport(socket);
    await transport.negotiate({});
    assert.throws(() => transport.send({ data: new Uint8Array([1]) }), /CONNECTING|InvalidStateError|still/i);
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    transport.close();
  } finally {
    await server.close();
  }
});

test("loopback: send before negotiate and after close throw; close twice is safe; negotiate after close rejects", async () => {
  const [a, b] = createLoopbackRealtimeTransportPair();
  assert.throws(() => a.send({ data: new Uint8Array([1]) }), /loopback transport: negotiate\(\) must be called before send\(\)\./);
  await a.negotiate({});
  a.close();
  a.close();
  assert.throws(() => a.send({ data: new Uint8Array([1]) }), /loopback transport is closed; cannot send\./);
  await assert.rejects(a.negotiate({}), /loopback transport is closed; cannot negotiate\./);
  a.interrupt();
  b.close();
});

test("webrtc: offerer and answerer negotiate over signaling, frames and the interrupt frame cross", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await webrtcOutput();
  assert.deepEqual(lines(log), [
    "answerer: omega-rt-webrtc-answerer-omega-media, remote offer",
    "offerer: omega-rt-webrtc-offerer-omega-media, remote answer",
    "agent heard: audio/pcm 320 bytes",
    "agent heard: application/omega-interrupt 0 bytes",
    "caller stats: webrtc, sent 2"
  ]);
  assert.equal(result.interrupted, true);
});

test("webrtc: a failed peer fails negotiate; a failure mid-handshake rejects it and fires onConnectionFailure", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const before = createFakePeerPair();
  before.offerer.fail("failed");
  await assert.rejects(connect(before.offerer, before.signaling.offerer, "offerer"), /webrtc transport: connection failed before negotiate\./);

  const during = createFakePeerPair();
  const pending = connect(during.offerer, during.signaling.offerer, "offerer");
  await new Promise((resolve) => setTimeout(resolve, 5));
  during.offerer.fail("disconnected");
  during.signaling.answerer.sendLocalDescription({ type: "answer", sdp: "late" });
  await assert.rejects(pending, /connection disconnected before data channel opened|ICE\/connection failed during negotiate/);
  assert.deepEqual(lines(log), ["offerer: connection disconnected"]);

  const fresh = createFakePeerPair();
  const unsent = createWebRtcRealtimeTransport({ peer: fresh.offerer, signaling: fresh.signaling.offerer });
  assert.throws(() => unsent.send({ data: new Uint8Array(1) }), /webrtc transport: negotiate\(\) must be called before send\(\)\./);
});

test("webrtc: openTimeoutMs bounds the channel opening only; negotiate waits for signaling with no limit", async () => {
  const pair = createFakePeerPair();
  const transport = createWebRtcRealtimeTransport({ peer: pair.offerer, signaling: pair.signaling.offerer, openTimeoutMs: 20 });
  let settled = false;
  void transport.negotiate({}).then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(settled, false, "no answer arrives, so negotiate is still pending after the open timeout");
  transport.close();
});

test("custom: a MessagePort transport binds as custom and carries a frame and the interrupt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await custom();
  assert.deepEqual(lines(log), [
    "bound: custom as omega-transport-custom",
    'session: port-session {"accepted":{"sampleRate":16000}}',
    "worker got: audio/pcm 640 bytes",
    "worker got: application/x-interrupt 0 bytes"
  ]);
  assert.equal(result.binding.descriptor.protocols[0], "custom");
});

test("bindRealtimeTransport registers onReceive before it negotiates, and a failed negotiate rejects the bind", async () => {
  const { port1 } = new MessageChannel();
  const transport = new MessagePortTransport(port1);
  transport.close();
  await assert.rejects(bindRealtimeTransport(transport, { onReceive: () => {} }), /port transport is closed; cannot negotiate\./);
});

test("fanout: both branches read every frame; a lagging branch past its buffer fails the fanout", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await fanout();
  assert.deepEqual(lines(log), ["recorder kept 1920 bytes", "meter read levels 0.8, 0.8, 0.8, 0.8, 0.05, 0.05"]);
  assert.deepEqual(result.levels.length, 6);

  const frames: RealtimeRoomMediaFrame[] = Array.from({ length: 5 }, (_, i) => ({ kind: "audio", data: new Uint8Array(1), sequence: i + 1 }));
  const lagging = createRealtimeMediaFrameFanout({ frames, branchCount: 2, maxBufferedFramesPerBranch: 2 });
  const read = async () => {
    for await (const _frame of lagging.branches[0]!) void _frame;
  };
  await assert.rejects(read(), /Realtime media frame fanout branch 1 exceeded 2 buffered frames\./);
  assert.throws(() => createRealtimeMediaFrameFanout({ frames, branchCount: 0 }), /requires at least one branch/);
  const once = createRealtimeMediaFrameFanout({ frames, branchCount: 1 });
  once.branches[0]![Symbol.asyncIterator]();
  assert.throws(() => once.branches[0]![Symbol.asyncIterator](), /can only be consumed once/);
});

test("room over WebSocket: the agent looks the order up with its tool and answers the client", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await roomOutput();
  assert.deepEqual(lines(log), [
    "realtime.session.started",
    "realtime.input.appended",
    "realtime.command.ack c1",
    "realtime.turn.committed",
    "realtime.response.started",
    "realtime.response.delta",
    "realtime.response.completed",
    "realtime.turn.result c2",
    "the model called: lookup_order(orderId)",
    "answer: Order 88 has shipped and arrives on Friday."
  ]);
  assert.equal(requests.length, 2, "one request for the tool call, one for the answer");
  assert.deepEqual(requests[0]!.view.tools, ["lookup_order"]);
  assert.match(requests[0]!.view.messages.at(-1)!.text, /Where is order 88\?/);
  assert.match(requests[1]!.view.toolResults[0]!.output, /"orderId":"88","status":"shipped"/, "the tool ran on the server for order 88");
  assert.equal(typeof orderDeskModel, "function");
  assert.equal(MODEL, "openai:gpt-4o-mini");
  assert.equal(typeof serveOrderDesk, "function");
});

test("channels: a room carries raw bytes over a loopback pair; a transport on a wrapped channel adds its envelope", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await channels();
  assert.deepEqual(lines(log), [
    'caller got "Order 88 ships tomorrow." from desk (data, topic orders)',
    "receiver got 320 bytes of audio; the wire carried 344"
  ]);
  assert.equal(result.wireBytes, 320 + 15 + "audio/pcm".length, "15 header bytes and the MIME type ride with each frame");

  const [a, b] = createRealtimeLoopbackChannelPair();
  const near = createRealtimeDuplexRoom(a);
  const far = createRealtimeDuplexRoom(b);
  const got: unknown[] = [];
  far.on("dataReceived", (payload) => got.push(payload));
  near.close();
  assert.throws(() => near.localParticipant.publishData(new Uint8Array(1)), /DuplexRealtimeRoom is closed/);
  await far.localParticipant.publishData(new Uint8Array(1));
  b.send(new Uint8Array(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(got, [], "closing one end of a loopback pair stops delivery both ways");
});
