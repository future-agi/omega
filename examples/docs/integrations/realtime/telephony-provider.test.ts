import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeRoom } from "./fake-room.ts";
import { answerCall } from "./telephony-provider.ts";

type CallMetadata = {
  telephonyProvider: { callId: string; direction: string; from: string; trunk: Record<string, unknown> };
  peer: { identity: string };
  call: Record<string, unknown> & { metadata: { crmCase: string; telephony: { trunk: { id: string } } } };
};

test("the telephony provider declares SIP and PSTN, no video, and binds a call on a named trunk", () => {
  const { descriptor, binding } = answerCall(new FakeRoom());
  assert.deepEqual([descriptor.runtimes, descriptor.protocols], [["server", "telephony"], ["sip", "pstn", "rtp", "data-channel"]]);
  assert.equal(descriptor.capabilities.video, false);
  assert.equal(descriptor.capabilities.telephony, true);
  assert.deepEqual((descriptor.metadata as { trunkIds: string[] }).trunkIds, ["eu-inbound", "us-outbound"]);
  assert.match(JSON.stringify(binding.metadata), /eu-inbound/);
});

test("the trunk's fields and metadata are recorded in the binding's metadata, as they were given", () => {
  const { binding } = answerCall(new FakeRoom());
  const metadata = binding.metadata as unknown as CallMetadata;
  assert.deepEqual(metadata.telephonyProvider.trunk, {
    carrier: "example-carrier",
    id: "eu-inbound",
    name: "Amsterdam main line",
    direction: "inbound",
    numbers: ["+31201234567"],
    domain: "sip.example.eu",
    region: "eu",
    credentialIds: ["sip-username", "sip-password"]
  });
  const adapterMetadata = (binding.metadata as { adapter: { credentialIds: string[] } }).adapter;
  assert.deepEqual(adapterMetadata.credentialIds, [], "credentialIds name no declared credential, and nothing checks them");
});

test("the call record keeps state, times and metadata; the peer is the caller of an inbound call", () => {
  const { binding } = answerCall(new FakeRoom());
  const metadata = binding.metadata as unknown as CallMetadata;
  assert.equal(metadata.peer.identity, "+31612345678");
  const { metadata: callMetadata, ...call } = metadata.call;
  assert.deepEqual(call, {
    id: "call-555",
    provider: "phone-desk",
    direction: "inbound",
    from: "+31612345678",
    to: "+31201234567",
    state: "answered",
    startedAt: "2026-09-25T10:00:00.000Z"
  });
  assert.equal(callMetadata.crmCase, "C-9");
  assert.equal(callMetadata.telephony.trunk.id, "eu-inbound");
  assert.deepEqual(
    [metadata.telephonyProvider.callId, metadata.telephonyProvider.direction, metadata.telephonyProvider.from],
    ["call-555", "inbound", "+31612345678"]
  );
});

test("an unknown trunk id is refused", () => {
  assert.throws(() => answerCall(new FakeRoom(), "asia"), /Unknown telephony trunk asia for provider phone-desk\./);
});
