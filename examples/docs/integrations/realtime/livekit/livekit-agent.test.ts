// The LiveKit example two ways. Keyless (CI): in stand-in rooms that check tokens and route data as
// a LiveKit server and rtc-node do (stand-in-livekit.ts). Live: in a real LiveKit server, joined with
// @livekit/rtc-node, when one answers at OMEGA_TEST_LIVEKIT_URL (default ws://127.0.0.1:57880, with
// the --dev key devkey and secret secret). The agent's model reply is recorded either way. Start it:
//   docker run -d --name omega-livekit -m 512m -p 127.0.0.1:57880:7880 -p 127.0.0.1:57881:7881 \
//     livekit/livekit-server:v1.13.8 --dev --bind 0.0.0.0 --node-ip 127.0.0.1
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/realtime/livekit/livekit-agent.test.ts
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { dispose, type Room } from "@livekit/rtc-node";
import { encodeRealtimeDataChannelCommand } from "@omega/core";
import { isLoopbackHost, networkGuardInstalled, withReplay } from "@omega/core/testing";
import { RECORDED } from "../room-agent-output.ts";
import { accessToken, connectRoom, startDeskAgent } from "./livekit-agent.ts";
import { main as call } from "./livekit-caller.ts";
import { main as output } from "./livekit-output.ts";
import { StandInLiveKitServer, type StandInRoom } from "./stand-in-livekit.ts";

const LIVEKIT_URL = process.env.OMEGA_TEST_LIVEKIT_URL ?? "ws://127.0.0.1:57880";
const API_KEY = process.env.OMEGA_TEST_LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = process.env.OMEGA_TEST_LIVEKIT_API_SECRET ?? "secret";

async function liveKitAnswers(): Promise<boolean> {
  try {
    return (await fetch(LIVEKIT_URL.replace(/^ws/, "http"), { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

/** Why the live test skips: the guard blocking a configured server reads differently from no server at all. */
function noServerReason(): string {
  const host = new URL(LIVEKIT_URL).hostname;
  if (!isLoopbackHost(host) && networkGuardInstalled()) {
    return `no LiveKit server answers at ${host}; the offline network guard may be blocking it (preload.ts lets through the host of OMEGA_TEST_LIVEKIT_URL and the names in OMEGA_TEST_ALLOW_HOSTS)`;
  }
  return `no LiveKit server answers at ${LIVEKIT_URL}`;
}

test("the access token is an HS256 JWT signed with the secret, for one identity in one room", () => {
  const token = accessToken("devkey", "secret", "desk-agent", "call-1");
  const [header, body, signature] = token.split(".");
  assert.equal(signature, createHmac("sha256", "secret").update(`${header}.${body}`).digest("base64url"));
  assert.deepEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), { alg: "HS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(body!, "base64url").toString());
  assert.equal(claims.iss, "devkey");
  assert.equal(claims.sub, "desk-agent");
  assert.ok(claims.nbf < claims.exp);
  assert.deepEqual(claims.video, { room: "call-1", roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });
});

test("connectRoom returns the room once connect() sets the local participant, and refuses one that has none", async () => {
  const server = new StandInLiveKitServer();
  const room = await connectRoom(server.url, accessToken(server.apiKey, server.apiSecret, "desk-agent", "call-1"), server.newRoom());
  assert.equal(room.localParticipant.identity, "desk-agent");
  await assert.rejects(connectRoom(server.url, accessToken(server.apiKey, "wrong", "x", "call-1"), server.newRoom()), /signature/);
  const empty = { connect: async () => {} } as unknown as Room;
  await assert.rejects(connectRoom(server.url, "token", empty), /without a local participant/);
});

test("keyless: the caller gets the answer, the bystander hears nothing, and answers name their destination", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: { heard, overheard }, requests } = await output();
  assert.equal(requests.length, 1, "one model call, for the caller's question");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(-2), [
    "answer: Order 88 is packed and ships tomorrow.",
    "bystander heard: 0 message(s)"
  ]);
  assert.ok(heard.some((message) => message.kind === "realtime.turn.result"));
  assert.deepEqual(overheard, []);
});

test("keyless: the agent drops a bystander's command and sends answers only to the callers it names", async () => {
  await withReplay({ exchanges: [] }, async () => {
    const server = new StandInLiveKitServer();
    const join = (identity: string) => connectRoom(server.url, accessToken(server.apiKey, server.apiSecret, identity, "call-1"), server.newRoom());
    const agentRoom = await join("desk-agent");
    const adapter = startDeskAgent(agentRoom, ["caller"]);
    assert.equal((agentRoom as unknown as StandInRoom).listenerCount("dataReceived"), 1);
    const published: Record<string, unknown>[] = [];
    const publishData = agentRoom.localParticipant.publishData.bind(agentRoom.localParticipant);
    agentRoom.localParticipant.publishData = async (data, options) => {
      published.push({ ...options });
      return publishData(data, options);
    };
    const bystander = await join("bystander");
    await bystander.localParticipant.publishData(encodeRealtimeDataChannelCommand({ id: "b1", kind: "realtime.session.start" }), { reliable: true, topic: "omega.realtime" });
    assert.equal(published.length, 0, "the allowlist drops the bystander's command");
    const caller = await join("caller");
    await caller.localParticipant.publishData(encodeRealtimeDataChannelCommand({ id: "c1", kind: "realtime.session.start" }), { reliable: true, topic: "omega.realtime" });
    assert.ok(published.length > 0);
    for (const options of published) {
      assert.deepEqual(options.destination_identities, ["caller"], "the spelling rtc-node reads");
      assert.deepEqual(options.destinationIdentities, ["caller"], "the spelling livekit-client reads");
    }
    adapter.stop();
    assert.equal((agentRoom as unknown as StandInRoom).listenerCount("dataReceived"), 0);
  });
});

test("live: the same code in a real LiveKit server, joined with @livekit/rtc-node", { skip: !(await liveKitAnswers()) && noServerReason(), timeout: 90_000 }, async (t) => {
  t.after(() => dispose()); // rtc-node's native client keeps the process alive until disposed
  const log = t.mock.method(console, "log");
  const roomName = `omega-docs-${process.pid}-${Date.now()}`;
  const { result: { heard, overheard } } = await withReplay({ exchanges: RECORDED }, () => call({ url: LIVEKIT_URL, apiKey: API_KEY, apiSecret: API_SECRET }, roomName));
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(lines.includes("answer: Order 88 is packed and ships tomorrow."), lines.join("\n"));
  assert.ok(lines.includes("bystander heard: 0 message(s)"));
  assert.deepEqual(overheard, []);
  const acks = new Set(heard.filter((message) => message.kind === "realtime.command.ack").map((message) => message.requestId));
  assert.ok(acks.has("c1") && acks.has("c2"), `acks: ${[...acks].join(", ")}`);
});
