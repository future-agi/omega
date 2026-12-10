# @omega/realtime-adapter

Vendor-neutral helpers for connecting a realtime transport (a room service, WebRTC, telephony) to Omega. You describe the transport, resolve its credentials through a secret provider, bind it to your media tracks, stats pollers and interrupt controllers, and run a conformance check that turns into release evidence and a proof receipt.

**Experimental.** It is open source (Apache-2.0). Conformance reports cover the supplied probes, not untested vendor interoperability. Supply the transport and validate it against your own service.

## What is in it

- `createOmegaRealtimeProviderAdapter(config)` and `createOmegaRealtimeAdapterDescriptor(config)`: describe the transport.
- `resolveOmegaRealtimeAdapterCredentials` and `createOmegaRealtimeAdapterBinding`: resolve credentials and bind.
- `runOmegaRealtimeAdapterConformance` and `runOmegaRealtimeProviderConformanceKit`, with `omegaRealtimeAdapterConformanceReportToReleaseEvidence` and `omegaRealtimeAdapterConformanceReportToProofReceipt`. Each capability and protocol a descriptor declares needs a probe in `capabilityProbes` or `protocolProbes`; without one its gate is `unverified` and the result is never ready. Such a result's release evidence scores 0, as a failed one's does, with the status `unverified`. When a kit run ends, passing or not, the kit calls `stop()` on a binding its `bindingFactory` built; a `binding` you pass keeps running.
- `createOmegaRealtimeDataChannelProbe` and `createOmegaRealtimeMediaFrameProbe`: probes for `data` and `data-channel`, and for `audio` and `video`.
- `createOmegaRealtimeSessionPortableReplayDriver`: a driver for the portable trace-replay suite.
- The `omega-realtime-provider-kit` bin: runs the kit options that a module you name exports. Its text output prints each failed gate, and for a failed `media_sources` each missing media source with its kind and how to bind one; a run that fails `media_sources` stops there, before it polls stats, sends an interrupt or runs a probe. A run that required no media source prints `media sources: none required`, with `; this module did not set requiredMediaSources` when the module left that option out, and `--json` carries the same words as `mediaSources`.

The concrete providers build on it: [`@omega/realtime-room-provider`](../realtime-room-provider/README.md), and on top of that [`@omega/realtime-web-provider`](../realtime-web-provider/README.md) and [`@omega/realtime-telephony-provider`](../realtime-telephony-provider/README.md). The CLI's `omega realtime` commands talk to a realtime session server, which **needs a hosted Omega server**; the adapter, the providers and their kits run locally.

## Example

From [cookbook 67](../../examples/cookbook/67-realtime-room-agent/README.md), whose test runs this module through the kit bin without an API key: a kit module that returns the kit options for a room provider bound to a stand-in room. It passes a probe for each capability and protocol the provider declares. No model call happens.

<!-- include: examples/cookbook/67-realtime-room-agent/kit.mjs#L23-L75 -->
```js
// text: one text input sent over the data channel reaches the session (then is cleared again).
async function textProbe({ binding }) {
  const send = (command) => binding.adapter.handleData(encodeRealtimeDataChannelCommand(command), { participant: { identity: "caller" } });
  const replies = await send({ kind: "realtime.input.append", id: "kit-text", input: "is my order here?" });
  await send({ kind: "realtime.input.clear", id: "kit-text-clear" });
  const ack = replies.find((reply) => reply.kind === "realtime.command.ack" && reply.requestId === "kit-text");
  return { ok: ack?.result?.pendingInputCount === 1, summary: "a text input reached the session over the data channel" };
}

// audio: one frame from the caller's microphone. In this cookbook the microphone is fake: a real kit
// reads the first frame of a second subscription to the caller's track.
async function* callerMicrophone() {
  yield { kind: "audio", data: new TextEncoder().encode("is order 91 here yet"), mimeType: "audio/pcm" };
}

export default function roomProviderKit({ env }) {
  const provider = createRoomProvider();
  const model = scriptedModel({ id: "kit-no-calls", turns: [new Error("the conformance kit never runs a turn")] });
  const agent = { id: "support-desk", name: "Support desk", instructions: "Answer callers.", model: model.id };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return {
    provider: provider.adapter,
    secretProvider: createEnvironmentOmegaSecretProvider({ env }),
    bindingFactory: ({ credentialResolution }) =>
      provider.createBinding({
        adapter: createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent, runtime, sessionId: "conformance" }),
        credentialResolution,
        // Bind even when the key is missing, so the report can say which gate failed instead of throwing.
        credentialPolicy: { allowBlocked: true },
        // The caller's microphone track: the audio source the kit requires below.
        participants: [{ peer: { identity: "caller" }, tracks: [{ id: "caller-mic", track: new FakeMicTrack("caller-mic", "caller") }] }],
        statsPollers: [{ id: "room-stats", source: "room", sample: () => ({ id: "rtt", provider: "livekit-like", latencyMs: 42, jitterMs: 3, packetLoss: 0 }) }],
        interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
      }),
    requireReadyCredentials: true,
    // A room provider's kit wants one audio source, as the room, web and telephony kits do by default.
    requiredMediaSources: 1,
    requiredMediaKind: "audio",
    requiredStatsPollers: 1,
    requiredInterruptSinks: 1,
    // What this provider is held to: what it declares. The kit's interrupt is the evidence for
    // interruptionSignals; the other three capabilities and the protocol each have a probe.
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "text", "data", "interruptionSignals"],
    capabilityProbes: {
      audio: createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: callerMicrophone }),
      text: textProbe,
      data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
    },
    protocolProbes: { "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) }
  };
}
```

## Read more

- [Voice and realtime](../../docs/public-docs/integrations/realtime/voice.md).
