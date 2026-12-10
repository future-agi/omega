# @omega/realtime-room-provider

A room-style realtime provider (a LiveKit-like room: participants, their media tracks, a data channel) built on [`@omega/realtime-adapter`](../realtime-adapter/README.md). It describes the room vendor, resolves the room's API key through a secret provider, and binds Omega's realtime adapter to participants' tracks. Binding refuses to start when a required credential is missing, unless you allow a blocked binding for a conformance report.

**Experimental.** It is open source (Apache-2.0). It does not include a room SDK: you pass in your room object. The keyless cookbook uses a stand-in room; its conformance report is not vendor interoperability evidence.

## What is in it

- `createOmegaRoomRealtimeProvider(config)`: returns the provider, with `adapter` and `createBinding(options)`.
- `createOmegaRoomRealtimeAdapterConfig`, `resolveOmegaRoomRealtimeCredentials`, `createOmegaRoomRealtimeBinding` and `assertOmegaRoomRealtimeCredentialReadiness`.
- `runOmegaRoomRealtimeProviderConformance`: the conformance check for this provider. By default the provider declares every capability and the `webrtc`, `sip` and `data-channel` protocols; each one it declares needs a probe, or its gate is `unverified` and the run is not ready. It also wants one audio source in the binding, such as a participant's microphone track (`requiredMediaSources` 1, `requiredMediaKind` `"audio"`): a binding without one, or no binding, fails `media_sources`, the gate says how to bind one, and the run stops there, before any probe runs. Pass `requiredMediaSources: 0` for a room with no media.

## Example

From [cookbook 67](../../examples/cookbook/67-realtime-room-agent/README.md), which runs without an API key against a stand-in room: a provider whose API key comes from `SUPPORT_ROOM_API_KEY`, and which declares only what its room does.

<!-- include: examples/cookbook/67-realtime-room-agent/index.mjs#L162-L181 -->
```js
// 4. The room provider: describes the room vendor, resolves its API key from a secret provider, and
//    binds the adapter to participants' media tracks. A final audio frame on the caller's track
//    commits a turn. Binding refuses to start when the key is missing. It declares what this room
//    does and nothing more, a server-side agent that hears the caller's audio and answers in text on
//    the data channel: every capability left true is one the conformance kit must see work (kit.mjs
//    passes a probe for each), and the rest are declared false.
export function createRoomProvider() {
  return createOmegaRoomRealtimeProvider({
    id: "support-room",
    provider: "livekit-like",
    runtimes: ["server"],
    protocols: ["data-channel"],
    capabilities: {
      audio: true, text: true, data: true, interruptionSignals: true,
      video: false, duplex: false, browserClient: false, serverWorkers: false, telephony: false,
      recording: false, ingress: false, egress: false, handoff: false
    },
    credentials: [{ id: "apiKey", use: "api_key", reference: { name: "SUPPORT_ROOM_API_KEY" } }]
  });
}
```

## Read more

- [Voice and realtime](../../docs/public-docs/integrations/realtime/voice.md).
