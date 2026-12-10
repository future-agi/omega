import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeMicTrack, FakeRoom } from "./fake-room.ts";
import { bindBrowser } from "./web-provider.ts";

test("the web provider declares browser and server runtimes over WebRTC, without telephony", () => {
  const { descriptor, binding } = bindBrowser(new FakeRoom(), new FakeMicTrack("browser-mic", "visitor"));
  assert.deepEqual([descriptor.id, descriptor.runtimes, descriptor.protocols], ["browser-desk", ["browser", "server"], ["webrtc", "data-channel"]]);
  assert.equal(descriptor.capabilities.telephony, false);
  assert.equal(descriptor.capabilities.browserClient, true);
  assert.equal(binding.mediaSources.length, 1);
  const meta = binding.metadata as { webProvider: Record<string, unknown> };
  assert.deepEqual([meta.webProvider.id, meta.webProvider.trackCount, meta.webProvider.credentialStatus], ["browser-desk", 1, "not_resolved"]);
});
