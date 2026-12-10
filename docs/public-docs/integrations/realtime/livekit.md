# LiveKit
<!-- page: type=integration status=ready evidence=daemon vendor=livekit package=@omega/core import=@omega/core applies-to=sdk -->

Put an Omega agent in a LiveKit room. The agent joins as a server participant with LiveKit's Node SDK, and the [room data-channel adapter](realtime-rooms.md) runs each command a caller publishes on the data channel. With `@omega/realtime-room-provider`, the agent also hears callers' microphones and speaks its answers on an audio track of its own: [LiveKit voice](livekit-voice.md). This page shows the wiring, from the access token to the answer, and runs against a real LiveKit server.

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| The agent joins as a server participant | yes | Connect a `Room` of `@livekit/rtc-node`, check that it has a `localParticipant`, then pass it to `createRealtimeRoomDataChannelAdapter`: [Join the room](#join-the-room) |
| Text turns over the data channel | yes | Commands in and answers out on one topic, as on [Realtime rooms](realtime-rooms.md#the-command-protocol) |
| Answers only to the participants you name | yes | The participants the adapter admits, or `publishOptions.destinationIdentities`; the adapter writes them in both SDKs' spellings |
| Only some participants may drive the agent | yes | `allowedParticipantIdentities` or `authorizeParticipant`; the adapter needs one, or `allowAnyParticipant: true` for an open room |
| Voice from a participant's microphone | yes | `subscribeLiveKitAudioTracks` cuts each caller's microphone track into utterances, one turn each: [LiveKit voice](livekit-voice.md) |
| Speaking the answer into the room | yes | `createLiveKitSpeaker` publishes an audio track for the agent and plays each answer on it: [LiveKit voice](livekit-voice.md) |
| Access tokens | no | Sign them with LiveKit's server SDK or a few lines of JWT code: [Sign an access token](#sign-an-access-token) |
| A LiveKit dependency in Omega | no | You install `@livekit/rtc-node` (server) or `livekit-client` (browser) yourself; the audio functions take the rtc-node module as an argument |

- **Import:** `import { createRealtimeRoomDataChannelAdapter } from "@omega/core"` and `import { Room, type LocalParticipant } from "@livekit/rtc-node"`.
- **Server:** any LiveKit server. Tested against `livekit/livekit-server:v1.13.8` with `@livekit/rtc-node` 1.1.0 on 2026-10-06, and with voice on 2026-10-08.
- **Run the test:** with the server from [Set up](#set-up) running, `node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/realtime/livekit/livekit-agent.test.ts` runs this page's example in it, and `pnpm --filter ./packages/realtime-room-provider exec vitest run src/livekit-server.docker.test.ts` runs the adapter with a bystander. To run it against a LiveKit Cloud project instead, set `OMEGA_TEST_LIVEKIT_URL` (`wss://<project>.livekit.cloud`), `OMEGA_TEST_LIVEKIT_API_KEY` and `OMEGA_TEST_LIVEKIT_API_SECRET`; the command's offline network guard lets through that one host and no other (`OMEGA_TEST_ALLOW_HOSTS` names more). [LiveKit voice](livekit-voice.md) runs the voice example the same way. CI starts no LiveKit server, so CI runs the examples in stand-in rooms and skips the live tests.

<details><summary>Source</summary>

The example and its test are in `examples/docs/integrations/realtime/livekit/`; the stand-in rooms in `stand-in-livekit.ts` check tokens and route data the way the server and rtc-node do. The other live test is `packages/realtime-room-provider/src/livekit-server.docker.test.ts`. The adapter reads `localParticipant.publishData` and calls `on` and `off` when present (`packages/core/src/realtime.ts:544-548`, `packages/core/src/realtime.ts:2829-2843`), and writes both spellings of the destinations (`packages/core/src/realtime.ts:4966-4977`).

</details>

## When to use

- **A caller talks to an agent in a LiveKit room**, for a support desk or a meeting: [Minimal example](#minimal-example).
- **A room with listeners who must not drive the agent or see its answers**, such as a supervisor: [Run it against a real LiveKit server](#run-it-against-a-real-livekit-server).
- **You already run LiveKit for audio and video**, and want the agent on the [same room](#minimal-example).
- **Callers speak and the agent answers out loud**, one utterance per turn: [LiveKit voice](livekit-voice.md).

## When not to use

- **No LiveKit in your stack.** Connect the agent over a WebSocket or WebRTC transport instead: [Realtime transports](transports.md).
- **One spoken question at a time, with no room.** Use a voice turn: [Voice](voice.md).
- **Agents talking to each other.** Use [Agent rooms](../../orchestration/agent-rooms.md).

## Set up

<!-- steps -->
### Start a LiveKit server

For a local one, LiveKit's development mode gives the API key `devkey` and the secret `secret`:

<!-- verified-by: packages/realtime-room-provider/src/livekit-server.docker.test.ts -->
```text title="Not run by CI"
docker run -d --name omega-livekit -m 512m -p 127.0.0.1:57880:7880 -p 127.0.0.1:57881:7881 \
  livekit/livekit-server:v1.13.8 --dev --bind 0.0.0.0 --node-ip 127.0.0.1
```

Port 7880 is the signaling WebSocket. Port 7881 carries WebRTC over TCP, so Docker needs no UDP ports.

### Install LiveKit's Node SDK

<!-- verified-by: packages/realtime-room-provider/src/livekit-server.docker.test.ts -->
```text title="Not run by CI"
pnpm add @livekit/rtc-node
```

### Sign an access token

Each participant joins with its own token: a JWT signed with the server's secret. LiveKit's server SDK can sign it, or a few lines of Node:

<!-- include: examples/docs/integrations/realtime/livekit/livekit-agent.ts#L13-L25 -->
```ts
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
```

<!-- annotations -->
1. The server's API key. `--dev` mode uses `devkey`, with the secret `secret`.
2. The participant's identity. The room shows it as the sender of everything this participant publishes.
3. The grant: join this one room, subscribe, and publish data.
4. Signed with the API secret (HS256), so the server can check it.

### Join the room

Connect a `Room`, then check that it has a local participant:

<!-- include: examples/docs/integrations/realtime/livekit/livekit-agent.ts#L27-L33 -->
```ts
export type ConnectedRoom = Room & { localParticipant: LocalParticipant };

export async function connectRoom(url: string, token: string, room: Room = new Room(), autoSubscribe = false): Promise<ConnectedRoom> {
  await room.connect(url, token, { autoSubscribe, dynacast: false }); // (1)
  if (room.localParticipant === undefined) throw new Error("connect() resolved without a local participant");
  return room as ConnectedRoom; // (2)
}
```

<!-- annotations -->
1. By default the room subscribes to no audio or video tracks, since the desk agent below reads data only. A voice agent passes `autoSubscribe` as `true` to receive callers' microphones.
2. rtc-node types `localParticipant` as possibly `undefined` before `connect` resolves. The adapter and the client need it set, so TypeScript rejects a bare `Room` (TS2322). After the check, the cast is safe.

<!-- /steps -->

## Minimal example

The agent answers the callers you name, on the `omega.realtime` topic. `room` comes from `connectRoom`:

<!-- include: examples/docs/integrations/realtime/livekit/livekit-agent.ts#L35-L53 -->
```ts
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
```

<!-- annotations -->
1. The connected room. The keyless test passes a stand-in with the same shape.
2. Only these identities may drive the agent. Commands from anyone else are dropped.
3. Answers go only to these identities, not to the whole room.

A caller joins with its own token through `connectRoom`, and publishes commands on the topic with this client:

<!-- include: examples/docs/integrations/realtime/room-client.ts#L4-L30 -->
```ts
import {
  decodeRealtimeDataChannelOutgoingMessage,
  encodeRealtimeDataChannelCommand,
  type RealtimeDataChannelCommand,
  type RealtimeDataChannelOutgoingMessage
} from "@omega/core";

type OnData = (payload: Uint8Array, participant?: { identity?: string }, kind?: unknown, topic?: string) => void;
export type ClientRoom = {
  localParticipant: {
    publishData(data: Uint8Array, options: { reliable: boolean; topic: string }): Promise<void>;
  };
  on(event: "dataReceived", listener: OnData): unknown;
};
type OnAnswer = (message: RealtimeDataChannelOutgoingMessage) => void;

export function connect(room: ClientRoom, agentIdentity: string, onAnswer: OnAnswer) {
  room.on("dataReceived", (payload, participant, _kind, topic) => {
    if (topic !== "omega.realtime" || participant?.identity !== agentIdentity) return; // (1)
    onAnswer(decodeRealtimeDataChannelOutgoingMessage(payload)); // (2)
  });
  return (command: RealtimeDataChannelCommand) =>
    room.localParticipant.publishData(encodeRealtimeDataChannelCommand(command), { // (3)
      reliable: true,
      topic: "omega.realtime"
    });
}
```

<!-- annotations -->
1. Other clients publish their commands on the same topic, so read only what the agent's participant sends.
2. Unwraps each answer from its `omega.realtime.message` wrapper.
3. Reliable, and on the agent's topic.

The agent, a caller and a bystander join one room. The caller resends `realtime.session.start` while waiting for the agent's acknowledgment ([Limits](#limits) says why), then asks about order 88:

<!-- include: examples/docs/integrations/realtime/livekit/livekit-caller.ts#L21-L38 -->
```ts
  const join = (identity: string) => connectRoom(url, accessToken(apiKey, apiSecret, identity, roomName), newRoom());
  const agentRoom = await join("desk-agent");
  const agent = startDeskAgent(agentRoom, ["caller"]);
  const heard: RealtimeDataChannelOutgoingMessage[] = [];
  const overheard: RealtimeDataChannelOutgoingMessage[] = [];
  const callerRoom = await join("caller");
  const ask = connect(callerRoom, "desk-agent", (message) => heard.push(message)); // (1)
  const bystanderRoom = await join("bystander");
  connect(bystanderRoom, "desk-agent", (message) => overheard.push(message));

  const acked = () => heard.some((message) => message.kind === "realtime.command.ack" && message.requestId === "c1");
  for (let attempt = 1; !acked(); attempt += 1) { // (2)
    if (attempt > 20) throw new Error("the agent never acknowledged realtime.session.start");
    await ask({ id: "c1", kind: "realtime.session.start" });
    await until(acked, 500);
  }
  await ask({ id: "c2", kind: "realtime.input.append", input: "Where is order 88?" });
  await ask({ id: "c3", kind: "realtime.turn.commit" });
```

<!-- annotations -->
1. `connect` is the client above. It reads only what `desk-agent` publishes.
2. A new participant's first data can be dropped while the agent's room catches up, so keep resending while waiting for acknowledgment.

In CI the rooms are stand-ins and the model reply is recorded. The run printed:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/livekit/livekit-output.ts -->
```text
caller heard: realtime.event realtime.session.started
caller heard: realtime.command.ack c1
caller heard: realtime.event realtime.input.appended
caller heard: realtime.command.ack c2
caller heard: realtime.event realtime.turn.committed
caller heard: realtime.event realtime.response.started
caller heard: realtime.event realtime.response.delta
caller heard: realtime.event realtime.response.delta
caller heard: realtime.event realtime.response.completed
caller heard: realtime.turn.result c3
answer: Order 88 is packed and ships tomorrow.
bystander heard: 0 message(s)
```

What to look at:

- The caller hears each step of the session, then the answer.
- The bystander hears nothing: answers go only to `caller`.
- The live test runs this same code in the server from [Set up](#set-up) with rtc-node rooms. It printed the same answer and `bystander heard: 0 message(s)`. Only the order of the acknowledgements differs, as below.

## Run it against a real LiveKit server

The room provider's live test joins three participants to one room on the server above, all with `@livekit/rtc-node`: the agent, a `caller` and a `bystander`. Every command and answer crosses LiveKit's server over WebRTC. The agent's model is a local stand-in that answers from the question, so no key is needed. The agent is built with `allowedParticipantIdentities: ["caller"]` and `publishOptions: { destinationIdentities: ["caller"] }`.

The caller starts the session, asks where order 88 is, and commits the turn. This is what the caller received:

```text title="Captured on 2026-10-06 (livekit-server v1.13.8, @livekit/rtc-node 1.1.0)"
realtime.event realtime.session.started
realtime.command.ack c1
realtime.event realtime.input.appended
realtime.event realtime.turn.committed
realtime.command.ack c2
realtime.event realtime.response.started
realtime.event realtime.response.delta
realtime.event realtime.response.completed
realtime.turn.result c3
answer: Order 88 ships tomorrow.
model saw: Where is order 88?
session.start sent 7 time(s) before the agent acknowledged it
```

What to look at:

- The answer and the question the model saw show the round trip went through the room.
- The acknowledgement of `c2` comes after the `turn.committed` event. Messages are published as they happen, so match answers by `requestId`, not by position.
- The last line is how LiveKit's Node SDK behaves. Data a participant sends right after it joins can reach the agent before the agent's room lists that participant. The SDK then passes no participant, and the allowlist drops the data. The first six attempts, 500 ms apart, were dropped. So the client resends `realtime.session.start` while waiting for acknowledgment.

The same run checks two more things. The bystander's commands do not reach the model. And the bystander receives none of the caller's answers. That second check found a bug, which is fixed: the Node SDK reads `destination_identities` and ignores `destinationIdentities`, so every answer went to the whole room. The adapter writes both spellings, and each SDK ignores the one it does not know.

## Options

The adapter's options are documented on the rooms page:

| Option | What it does here |
| --- | --- |
| [`allowedParticipantIdentities`, `authorizeParticipant`](realtime-rooms.md#realtimeroomdatachanneladapteroptions) | Which participants may drive the agent |
| [`publishOptions`](realtime-rooms-options.md#realtimeroomdatachannelpublishoptions) | `destinationIdentities` and `reliable` for every answer |
| [`topic`](realtime-rooms.md#realtimeroomdatachanneladapteroptions) | The data-channel topic the agent reads and answers on |

## Limits

> [!WARNING]
> **Limits.**
> - With the Node SDK, data a participant sends right after it joins can arrive with no participant, and an allowlist then drops it without an error. Resend `realtime.session.start` while waiting for acknowledgment.
> - The Node SDK's native client keeps Node running after the rooms disconnect. A script that should exit calls `dispose()` from `@livekit/rtc-node` at the end, as the live test does.
> - Omega signs no access tokens and depends on no LiveKit package.

## Related

<!-- cards -->
- [Realtime rooms](realtime-rooms.md): the session, the command protocol and every adapter option.
- [LiveKit voice](livekit-voice.md): the agent hears callers' microphones and speaks its answers in the room.
- [Voice](voice.md): turn a participant's audio into text and the answer back into audio.
- [Realtime transports](transports.md): connect without a room service.
<!-- /cards -->
