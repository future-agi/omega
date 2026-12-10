import { createHmac } from "node:crypto";

import { Room, RoomEvent } from "@livekit/rtc-node";
import { describe, expect, it } from "vitest";

import {
  OmegaRuntime,
  ProviderRegistry,
  createRealtimeRoomDataChannelAdapter,
  decodeRealtimeDataChannelOutgoingMessage,
  encodeRealtimeDataChannelCommand,
  type RealtimeDataChannelCommand,
  type RealtimeDataChannelOutgoingMessage,
  type RealtimeRoomLike
} from "@omega/core";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";

/**
 * LIVE: the room data-channel adapter in a real LiveKit room, with a real model on every reachable vendor.
 * Omega must: answer a caller's question that crossed the LiveKit SFU with the model's answer, keep it
 * away from a bystander, ignore a participant who is not allowed to drive, and leave no room behind.
 *
 *   ( set -a; . keys.env; set +a; OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai \
 *     pnpm --filter @omega/realtime-room-provider exec vitest run src/livekit-room.live.test.ts )
 *
 * Needs OMEGA_TEST_LIVEKIT_URL, OMEGA_TEST_LIVEKIT_API_KEY and OMEGA_TEST_LIVEKIT_API_SECRET (LiveKit
 * Cloud or your own server). Without them every test is skipped by name.
 */
const URL_ = process.env.OMEGA_TEST_LIVEKIT_URL;
const KEY = process.env.OMEGA_TEST_LIVEKIT_API_KEY;
const SECRET = process.env.OMEGA_TEST_LIVEKIT_API_SECRET;
const livekit = Boolean(URL_ && KEY && SECRET);
const TOPIC = "omega.realtime";

const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[livekit-room.live] ${livekit ? "livekit configured" : "livekit NOT configured (OMEGA_TEST_LIVEKIT_*)"}; ${liveMatrixSummary(matrix)}`);

function jwt(identity: string, grant: Record<string, unknown>): string {
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ iss: KEY, sub: identity, nbf: now - 10, exp: now + 600, video: grant })}`;
  return `${body}.${createHmac("sha256", SECRET!).update(body).digest("base64url")}`;
}
const joinToken = (identity: string, room: string) => jwt(identity, { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });

/** Delete the room so none is left behind (an empty room would otherwise linger until its timeout). */
async function deleteRoom(room: string): Promise<void> {
  try {
    await fetch(`${URL_!.replace(/^ws/, "http")}/twirp/livekit.RoomService/DeleteRoom`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${jwt("omega-test-admin", { roomCreate: true, roomAdmin: true, room })}` },
      body: JSON.stringify({ room })
    });
  } catch { /* best effort */ }
}

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for room data");
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function joinClient(roomName: string, identity: string) {
  const room = new Room();
  const heard: RealtimeDataChannelOutgoingMessage[] = [];
  room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
    if (topic === TOPIC && participant?.identity === "desk-agent") heard.push(decodeRealtimeDataChannelOutgoingMessage(payload));
  });
  await room.connect(URL_!, joinToken(identity, roomName), { autoSubscribe: true, dynacast: false });
  const send = (command: RealtimeDataChannelCommand) => room.localParticipant!.publishData(encodeRealtimeDataChannelCommand(command), { reliable: true, topic: TOPIC });
  return { room, heard, send };
}

for (const vendor of matrix) {
  describe.skipIf(!vendor.available || !livekit)(vendor.title + (livekit ? "" : " [skipped: no OMEGA_TEST_LIVEKIT_*]"), () => {
    it("answers a caller across LiveKit with the vendor's model, hides it from a bystander, ignores a stranger", { timeout: 120_000 }, async () => {
      const model = vendor.createModel({ maxCalls: 3 });
      const roomName = `omega-live-${vendor.vendor}-${process.pid}-${Date.now()}`;
      const agentRoom = new Room();
      const clients: Array<Awaited<ReturnType<typeof joinClient>>> = [];
      let adapter: { stop(): unknown } | undefined;
      try {
        await agentRoom.connect(URL_!, joinToken("desk-agent", roomName), { autoSubscribe: false, dynacast: false });
        adapter = createRealtimeRoomDataChannelAdapter({
          room: agentRoom as unknown as RealtimeRoomLike, topic: TOPIC,
          agent: { id: "desk", name: "Desk", instructions: "Answer in one short sentence.", model: model.id },
          runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
          sessionId: `live-${vendor.vendor}`, allowedParticipantIdentities: ["caller"], publishOptions: { destinationIdentities: ["caller"] }
        }).start();
        const caller = await joinClient(roomName, "caller");
        const bystander = await joinClient(roomName, "bystander");
        clients.push(caller, bystander);

        // Data sent right after joining can reach the agent before it lists the participant; resend until acknowledged.
        for (let i = 0; !caller.heard.some((m) => m.kind === "realtime.command.ack" && m.requestId === "c1"); i += 1) {
          if (i > 20) throw new Error("the agent never acknowledged realtime.session.start");
          await caller.send({ id: "c1", kind: "realtime.session.start" });
          await new Promise((r) => setTimeout(r, 500));
        }
        await bystander.send({ id: "b1", kind: "realtime.input.append", input: "Cancel everything" });
        await bystander.send({ id: "b2", kind: "realtime.turn.commit" });
        await caller.send({ id: "c2", kind: "realtime.input.append", input: "Reply with exactly this one word and nothing else: PINEAPPLE" });
        await caller.send({ id: "c3", kind: "realtime.turn.commit" });
        await until(() => caller.heard.some((m) => m.kind === "realtime.turn.result"));

        const result = caller.heard.find((m) => m.kind === "realtime.turn.result");
        await new Promise((r) => setTimeout(r, 1500)); // let the stranger's commands reach the agent before counting calls
        expect(String((result?.result?.output as { content?: string } | undefined)?.content)).toMatch(/pineapple/i);
        expect(model.calls).toBe(1); // the stranger's turn never reached the model
        expect(bystander.heard).toEqual([]);
        console.info(`[livekit-room.live] ${vendor.vendor}: ${model.calls} call(s)`);
      } finally {
        adapter?.stop();
        for (const c of clients) await c.room.disconnect();
        await agentRoom.disconnect();
        await deleteRoom(roomName);
      }
    });
  });
}
