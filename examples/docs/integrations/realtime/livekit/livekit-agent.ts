// An Omega agent in a LiveKit room with LiveKit's Node SDK: sign an access token, connect a Room,
// and start the room data-channel adapter on it. livekit-agent.test.ts runs it against stand-in
// rooms in CI, and against a real LiveKit server when one answers.
import { createHmac } from "node:crypto";
import { Room, type LocalParticipant } from "@livekit/rtc-node";
import {
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel,
  createRealtimeRoomDataChannelAdapter
} from "@omega/core";

export function accessToken(apiKey: string, apiSecret: string, identity: string, room: string): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: apiKey, // (1)
    sub: identity, // (2)
    nbf: now - 10,
    exp: now + 600,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true } // (3)
  };
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
  return `${body}.${createHmac("sha256", apiSecret).update(body).digest("base64url")}`; // (4)
}

export type ConnectedRoom = Room & { localParticipant: LocalParticipant };

export async function connectRoom(url: string, token: string, room: Room = new Room(), autoSubscribe = false): Promise<ConnectedRoom> {
  await room.connect(url, token, { autoSubscribe, dynacast: false }); // (1)
  if (room.localParticipant === undefined) throw new Error("connect() resolved without a local participant");
  return room as ConnectedRoom; // (2)
}

export function startDeskAgent(room: ConnectedRoom, callers: string[]) {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini"))
  });
  return createRealtimeRoomDataChannelAdapter({
    room, // (1)
    topic: "omega.realtime",
    agent: {
      id: "support-desk",
      name: "Support desk",
      instructions: "You answer callers in one short sentence.",
      model: "openai:gpt-4o-mini"
    },
    runtime,
    sessionId: "call-1",
    allowedParticipantIdentities: callers, // (2)
    publishOptions: { destinationIdentities: callers } // (3)
  }).start();
}
