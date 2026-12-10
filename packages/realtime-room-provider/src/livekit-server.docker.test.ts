import { createHmac } from "node:crypto";

import * as rtc from "@livekit/rtc-node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  OmegaRuntime,
  ProviderRegistry,
  createRealtimeRoomDataChannelAdapter,
  decodeRealtimeDataChannelOutgoingMessage,
  encodeRealtimeDataChannelCommand,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RealtimeDataChannelCommand,
  type RealtimeDataChannelOutgoingMessage,
  type RealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike
} from "@omega/core";

import { createLiveKitSpeaker, encodeWav, subscribeLiveKitAudioTracks } from "./index.js";

/**
 * The room data-channel adapter in a REAL LiveKit room. A LiveKit server runs in Docker; the agent
 * and the clients join it with LiveKit's own Node SDK (`@livekit/rtc-node`, the server-participant
 * SDK), so every byte between them goes through the LiveKit SFU over WebRTC. The agent's model is
 * a local stand-in that answers from the question, so the test needs no key.
 *
 *   docker run -d --name omega-livekit -m 512m -p 127.0.0.1:57880:7880 -p 127.0.0.1:57881:7881 \
 *     livekit/livekit-server:v1.13.8 --dev --bind 0.0.0.0 --node-ip 127.0.0.1
 *   pnpm --filter @omega/realtime-room-provider exec vitest run src/livekit-server.docker.test.ts
 *
 * In `--dev` mode the server's API key is `devkey` and its secret `secret`. Media goes over the
 * server's ICE-TCP port (7881), which Docker can forward; UDP is not needed. Skipped (an honest
 * report, not a pass) when no LiveKit server answers. OMEGA_TEST_LIVEKIT_URL overrides the address.
 */

const LIVEKIT_URL = process.env.OMEGA_TEST_LIVEKIT_URL ?? "ws://127.0.0.1:57880";
const API_KEY = process.env.OMEGA_TEST_LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = process.env.OMEGA_TEST_LIVEKIT_API_SECRET ?? "secret";
const TOPIC = "omega.realtime";

/** A LiveKit access token (an HS256 JWT) for one participant in one room. */
function token(identity: string, room: string): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    iss: API_KEY,
    sub: identity,
    nbf: now - 10,
    exp: now + 600,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true }
  })}`;
  return `${body}.${createHmac("sha256", API_SECRET).update(body).digest("base64url")}`;
}

async function reachable(): Promise<boolean> {
  try {
    const response = await fetch(LIVEKIT_URL.replace(/^ws/, "http"), { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}
const live = await reachable();

/** The agent's model: answers from the question, so the test needs no key. */
class DeskModel implements ModelProvider {
  readonly id = "desk";
  readonly supports = ["text"] as const;
  readonly questions: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const last = request.messages.at(-1);
    const content = last?.content ?? "";
    const text = typeof content === "string"
      ? content
      : content.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("");
    this.questions.push(text);
    return { content: text.includes("88") ? "Order 88 ships tomorrow." : "Which order do you mean?" };
  }
}

/** A client participant: publishes commands on the topic and collects what arrives on it. */
async function joinClient(roomName: string, identity: string) {
  const room = new rtc.Room();
  const heard: RealtimeDataChannelOutgoingMessage[] = [];
  room.on(rtc.RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
    // Other clients publish their commands on the same topic; read only what the agent sends.
    if (topic === TOPIC && participant?.identity === "desk-agent") heard.push(decodeRealtimeDataChannelOutgoingMessage(payload));
  });
  await room.connect(LIVEKIT_URL, token(identity, roomName), { autoSubscribe: true, dynacast: false });
  const send = (command: RealtimeDataChannelCommand) =>
    room.localParticipant!.publishData(encodeRealtimeDataChannelCommand(command), { reliable: true, topic: TOPIC });
  return { room, heard, send };
}

async function until(check: () => boolean, timeoutMs = 15_000, what = "room data"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(!live)("room data-channel adapter in a real LiveKit room (livekit-server + @livekit/rtc-node)", () => {
  const roomName = `omega-test-${process.pid}-${Date.now()}`;
  const model = new DeskModel();
  let agentRoom: rtc.Room;
  let adapter: RealtimeRoomDataChannelAdapter;
  let caller: Awaited<ReturnType<typeof joinClient>>;
  let bystander: Awaited<ReturnType<typeof joinClient>>;

  beforeAll(async () => {
    agentRoom = new rtc.Room();
    await agentRoom.connect(LIVEKIT_URL, token("desk-agent", roomName), { autoSubscribe: false, dynacast: false });
    adapter = createRealtimeRoomDataChannelAdapter({
      // rtc-node's Room has `localParticipant`, `on` and `off`: the shape the adapter reads.
      room: agentRoom as unknown as RealtimeRoomLike,
      topic: TOPIC,
      agent: { id: "desk", name: "Desk", instructions: "Answer in one sentence.", model: "desk" },
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
      sessionId: "livekit-call-1",
      allowedParticipantIdentities: ["caller"],
      publishOptions: { destinationIdentities: ["caller"] }
    }).start();
    caller = await joinClient(roomName, "caller");
    bystander = await joinClient(roomName, "bystander");
  }, 60_000);

  afterAll(async () => {
    adapter?.stop();
    await caller?.room.disconnect();
    await bystander?.room.disconnect();
    await agentRoom?.disconnect();
  });

  it("answers a caller's question that crossed the LiveKit SFU", async () => {
    // Data a participant sends right after joining can reach the agent before the agent's room lists
    // that participant; the Node SDK then passes no participant, and the allowlist drops it. So the
    // client resends session.start until the agent acknowledges it.
    let attempts = 0;
    while (!caller.heard.some((message) => message.kind === "realtime.command.ack" && message.requestId === "c1")) {
      attempts += 1;
      if (attempts > 20) throw new Error("the agent never acknowledged realtime.session.start");
      await caller.send({ id: "c1", kind: "realtime.session.start" });
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await caller.send({ id: "c2", kind: "realtime.input.append", input: "Where is order 88?" });
    await caller.send({ id: "c3", kind: "realtime.turn.commit" });
    await until(() => caller.heard.some((message) => message.kind === "realtime.turn.result"));

    const result = caller.heard.find((message) => message.kind === "realtime.turn.result");
    const answer = (result?.result?.output as { content?: string } | undefined)?.content;
    const lines = caller.heard
      .filter((message) => message.event?.kind !== "realtime.response.model_stream")
      .map((message) => message.kind === "realtime.event" ? `${message.kind} ${message.event?.kind}` : `${message.kind} ${message.requestId ?? ""}`.trim());
    // eslint-disable-next-line no-console
    console.log([...lines, `answer: ${answer}`, `model saw: ${model.questions.join(" | ")}`].join("\n"));

    expect(answer).toBe("Order 88 ships tomorrow.");
    expect(model.questions).toEqual(["Where is order 88?"]);
    expect(new Set(caller.heard.filter((message) => message.kind === "realtime.command.ack").map((m) => m.requestId))).toEqual(new Set(["c1", "c2"]));
    // eslint-disable-next-line no-console
    console.log(`session.start sent ${attempts} time(s) before the agent acknowledged it`);
  }, 60_000);

  it("ignores a participant who is not allowed to drive the session", async () => {
    const before = model.questions.length;
    await bystander.send({ id: "b1", kind: "realtime.input.append", input: "Cancel order 88" });
    await bystander.send({ id: "b2", kind: "realtime.turn.commit" });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(model.questions.length).toBe(before);
  }, 30_000);

  it("destinationIdentities keeps the answers away from other participants", async () => {
    // The caller got the answers; the bystander, in the same room on the same topic, must get none.
    expect(caller.heard.length).toBeGreaterThan(0);
    expect(bystander.heard).toEqual([]);
  });
});

/** `ms` of a loud 440 Hz tone, or of silence, as 16 kHz WAV. */
function tone(ms: number, loud: boolean): Uint8Array {
  const samples = new Int16Array(16 * ms);
  if (loud) samples.forEach((_, index) => { samples[index] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * index) / 16_000)); });
  return encodeWav(samples, 16_000);
}

describe.skipIf(!live)("subscribeLiveKitAudioTracks in a real LiveKit room", () => {
  it("hears a caller's microphone again after the agent unsubscribes and resubscribes", async () => {
    const roomName = `omega-audio-${process.pid}-${Date.now()}`;
    const agentRoom = new rtc.Room();
    const callerRoom = new rtc.Room();
    await agentRoom.connect(LIVEKIT_URL, token("desk-agent", roomName), { autoSubscribe: true, dynacast: false });
    await callerRoom.connect(LIVEKIT_URL, token("caller", roomName), { autoSubscribe: false, dynacast: false });
    let streams = 0;
    let utterances = 0;
    const subscription = subscribeLiveKitAudioTracks(rtc, agentRoom, {
      identities: ["caller"],
      voiceActivity: { endSilenceMs: 300 },
      onUtterances: (frames) => {
        streams += 1;
        void (async () => { for await (const _ of frames) utterances += 1; })();
      }
    });
    const mic = await createLiveKitSpeaker(rtc, callerRoom.localParticipant!, { trackName: "caller-mic", sampleRate: 16_000 });
    try {
      const speak = async () => {
        await mic.play(tone(600, true), "audio/wav");
        await mic.play(tone(900, false), "audio/wav");
      };
      await until(() => streams === 1, 15_000, "the agent to subscribe to the caller's microphone");
      await speak();
      await until(() => utterances === 1, 15_000, "the first utterance");

      const publication = [...agentRoom.remoteParticipants.get("caller")!.trackPublications.values()]
        .find((candidate) => candidate.track?.kind === rtc.TrackKind.KIND_AUDIO)!;
      publication.setSubscribed(false);
      await until(() => subscription.tracks.size === 0, 15_000, "TrackUnsubscribed");
      publication.setSubscribed(true);
      await until(() => streams === 2, 15_000, "the second subscription");
      await speak();
      await until(() => utterances === 2, 15_000, "an utterance after resubscribing");
      // eslint-disable-next-line no-console
      console.log(`streams opened: ${streams}; utterances heard: ${utterances}`);
      expect([...subscription.tracks]).toEqual([publication.sid]);
    } finally {
      subscription.stop();
      await mic.close();
      await callerRoom.disconnect();
      await agentRoom.disconnect();
    }
  }, 90_000);
});
