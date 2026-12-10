# @omega/realtime-telephony-provider

A telephony flavour of [`@omega/realtime-room-provider`](../realtime-room-provider/README.md): it describes a phone-call transport, binds a call to Omega's realtime adapter, and adds a stats poller for call quality. It builds on [`@omega/realtime-adapter`](../realtime-adapter/README.md) for credentials and conformance.

**Experimental — conformance and loopback-probe evidence only.** It is open source (Apache-2.0). It does not include a telephony SDK or carrier connection: you pass in your call objects. No cookbook covers it yet; [cookbook 67](../../examples/cookbook/67-realtime-room-agent/README.md) shows the room provider it extends.

## What is in it

- `createOmegaTelephonyRealtimeProvider(config)` and `createOmegaTelephonyRoomConfig(config)`.
- `resolveOmegaTelephonyRealtimeCredentials`.
- `createOmegaTelephonyCallBinding` and `createOmegaTelephonyStatsPoller`.
- `runOmegaTelephonyRealtimeProviderConformance`. It holds the provider to the telephony protocols and capabilities and wants one audio source, such as the call's audio track (`requiredMediaSources` 1, `requiredMediaKind` `"audio"`); a binding without one, or no binding, fails `media_sources`, and the run stops there, so the SIP probe places no call. Every protocol and capability the provider declares (by default `sip`, `pstn`, `rtp`, recording and handoff among them) needs a probe; without one its gate is `unverified` and the run is not ready.
- `createOmegaSipSignalingProbe` and `runOmegaSipSignalingProbe`: a real SIP call over UDP to the trunk, PBX or user agent you name: INVITE with an SDP audio offer, ACK, optional RTP both ways, then BYE. It answers a digest challenge to the INVITE or the BYE, and it is the probe for `sip`, `rtp` and `telephony`. Nothing in this package can reach the PSTN, record a call or transfer one: probe `pstn`, `recording` and `handoff` against your carrier, or declare them `false`.

## What the tests cover

The package's tests, `src/index.test.ts`, run keyless and in process. The call runs on a fake room, a fake
audio track that emits frames, a model provider that records its requests and a static secret provider.
They check that:

- the descriptor declares the `server` and `telephony` runtimes and the `sip`, `pstn`, `rtp` and
  `data-channel` protocols, and holds no credential value;
- the room config carries the trunk ids in its metadata;
- trunk credentials resolve from a secret provider, and a call bound on an unknown trunk id throws
  `Unknown telephony trunk`;
- one audio frame from the fake track reaches the model through an inbound call binding, with the call,
  the trunk and the caller in its metadata;
- a stats poller's sample carries the trunk and call ids;
- `binding.interrupt()` reaches the call-control interrupt controller;
- the shared realtime provider conformance run is `unverified` for a call binding with only the
  declaration, and passes with one stats poller, one interrupt sink and a probe for each declared protocol
  and capability, and its report holds no credential value;
- `src/sip-signaling-probe.test.ts` places SIP calls over UDP against a user agent server the test runs on
  127.0.0.1: INVITE, ACK and BYE, RTP both ways, digest and proxy challenges, a rejected INVITE and a far end
  that never answers.

## What has not run

No SIP or PSTN call has gone through this package beyond the loopback user agent server its tests run: no
call has gone through a third-party SIP stack or a carrier, no trunk has registered, and no number was
dialed. In the binding tests the call is the metadata you pass in, and its audio is one frame from the fake
track. The package depends on no SIP stack or telephony SDK, so a real
call needs your own phone stack feeding the binding.

To prove a call end to end, run one through your stack, for example a local SIP loop with Asterisk or
FreeSWITCH answering a softphone, and record that run as interop evidence for the
[realtime readiness gate](../../docs/public-docs/production/realtime-readiness.md#gate-a-release-on-readiness).

## Read more

- [Voice and realtime](../../docs/public-docs/integrations/realtime/voice.md).
