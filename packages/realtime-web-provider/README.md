# @omega/realtime-web-provider

A browser and WebRTC flavour of [`@omega/realtime-room-provider`](../realtime-room-provider/README.md): it binds Omega's realtime adapter to web media tracks, adds a frame source for media frames, a stats poller and an interrupt controller for barge-in. It builds on [`@omega/realtime-adapter`](../realtime-adapter/README.md) for credentials and conformance.

**Experimental — conformance/probe evidence only.** It is open source (Apache-2.0). It does not include a WebRTC stack: you pass in your track and connection objects. The conformance checks do not establish interoperability with a particular browser or calling service. No cookbook covers it yet; [cookbook 67](../../examples/cookbook/67-realtime-room-agent/README.md) shows the room provider it extends.

## What is in it

- `createOmegaWebRealtimeProvider(config)` and `createOmegaWebRealtimeRoomConfig(config)`.
- `resolveOmegaWebRealtimeCredentials` and `createOmegaWebRealtimeBinding`.
- `createOmegaWebRealtimeTrackBinding`, `createOmegaWebRealtimeFrameSource`, `createOmegaWebRealtimeStatsPoller` and `createOmegaWebRealtimeInterruptController`.
- `runOmegaWebRealtimeProviderConformance`. It holds the provider to the browser protocols and capabilities and wants one audio source, such as the caller's microphone track (`requiredMediaSources` 1, `requiredMediaKind` `"audio"`). Every protocol and capability the provider declares needs a probe; without one its gate is `unverified` and the run is not ready.

## Read more

- [Voice and realtime](../../docs/public-docs/integrations/realtime/voice.md).
