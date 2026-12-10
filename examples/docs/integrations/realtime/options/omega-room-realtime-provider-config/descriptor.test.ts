import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./descriptor.ts";

test("the defaults, and what each field changes in the descriptor", () => {
  const { byDefault, audioOnly } = main();
  assert.deepEqual([byDefault.id, byDefault.name, byDefault.provider], ["omega-room-provider", "Omega room provider", "omega-room-provider"]);
  assert.deepEqual([byDefault.runtimes, byDefault.protocols], [["browser", "server", "telephony"], ["webrtc", "sip", "data-channel"]]);
  assert.ok(Object.values(byDefault.capabilities).every((on) => on === true), "every capability is on by default");
  assert.deepEqual([audioOnly.id, audioOnly.name, audioOnly.provider, audioOnly.runtimes], ["desk-room", "Support desk room", "livekit", ["server"]]);
  assert.deepEqual([audioOnly.capabilities.video, audioOnly.capabilities.recording, audioOnly.capabilities.audio], [false, false, true]);
  assert.deepEqual(audioOnly.metadata, {
    adapterFamily: "room-provider", concreteProviderPackage: "@omega/realtime-room-provider", region: "eu",
    adapterId: "desk-room", credentialIds: [], requiredCredentialIds: [], explicitCapabilities: ["video", "recording"]
  });
});
