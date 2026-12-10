import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { FakeMicTrack, FakeRoom } from "./fake-room.ts";
import { bindCaller, roomProvider } from "./room-provider.ts";
import { withSpeechApi } from "./speech-fake.ts";

function withEnv(values: Record<string, string>) {
  const saved = { ...process.env };
  Object.assign(process.env, values);
  return () => { for (const key of Object.keys(values)) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; };
}

test("with both credentials set, a final audio frame is transcribed and answered on the data channel", async (t) => {
  t.after(withEnv({ ROOM_API_KEY: "room-key", ROOM_API_SECRET: "room-secret" }));
  const room = new FakeRoom();
  const mic = new FakeMicTrack("caller-mic", "caller");
  const exchanges = [replyExchange("openai:gpt-4o-mini", { id: "01", text: "Order 91 was delivered yesterday." }, { userIncludes: ["is order 91 here yet"] })];
  const { result } = await withReplay({ exchanges }, () => withSpeechApi(async () => {
    const bound = await bindCaller(room, mic);
    await mic.speak("is order 91 here yet");
    return bound;
  }));
  assert.equal(result.result.credentials.status, "ready");
  assert.equal(JSON.stringify(result.result.credentials).includes("room-secret"), true, "values are in memory for the binding");
  assert.deepEqual(result.calls.map((c) => c.api), ["transcriptions"]);
  const answer = room.published.find((m) => m.kind === "realtime.turn.result");
  assert.equal((answer?.result?.output as { content: string }).content, "Order 91 was delivered yesterday.");
  const binding = result.result.binding;
  assert.equal(binding.mediaSources.length, 1);
  const meta = binding.metadata as { roomProvider: Record<string, unknown> };
  assert.deepEqual([meta.roomProvider.id, meta.roomProvider.credentialStatus, meta.roomProvider.participantCount], ["support-room", "ready", 1]);
});

test("a missing required credential blocks the binding", async (t) => {
  t.after(withEnv({ ROOM_API_KEY: "room-key" }));
  delete process.env.ROOM_API_SECRET;
  await assert.rejects(bindCaller(new FakeRoom(), new FakeMicTrack("m", "caller")), /Realtime room provider support-room cannot bind because credential readiness is blocked\./);
});

test("the descriptor lists the credential variables and the default runtimes and protocols", () => {
  const d = roomProvider.adapter.descriptor;
  assert.deepEqual([d.id, d.provider, d.runtimes, d.protocols, d.requiredEnv], [
    "support-room", "livekit", ["browser", "server", "telephony"], ["webrtc", "sip", "data-channel"], ["ROOM_API_KEY", "ROOM_API_SECRET"]
  ]);
});
