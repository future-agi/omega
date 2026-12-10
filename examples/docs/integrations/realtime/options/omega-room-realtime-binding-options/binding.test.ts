import assert from "node:assert/strict";
import { test } from "node:test";
import type { OmegaRealtimeAdapterCredentialResolution } from "@omega/realtime-adapter";
import { FakeMicTrack, FakeRoom } from "../../fake-room.ts";
import { bind } from "./binding.ts";

const resolution = (status: OmegaRealtimeAdapterCredentialResolution["status"]) =>
  ({ status, adapterId: "desk-room", values: {}, records: [], evidence: [], requiredCredentialIds: [], optionalMissingCredentialIds: [], summary: "", leaseEvaluation: {} }) as unknown as OmegaRealtimeAdapterCredentialResolution;

test("a provider with credentials refuses to bind with no resolution, unless allowMissingCredentialResolution", () => {
  assert.throws(() => bind(new FakeRoom()), /Realtime room provider desk-room requires credential resolution before binding\./);
  const binding = bind(new FakeRoom(), { credentialPolicy: { allowMissingCredentialResolution: true } });
  const meta = binding.metadata as { roomProvider: Record<string, unknown>; deployment: string };
  assert.deepEqual([meta.roomProvider.credentialStatus, meta.deployment], ["not_resolved", "blue"]);
  assert.deepEqual(meta.roomProvider.room, { id: "room-1", name: "Support", region: "eu" });
});

test("blocked refuses unless allowBlocked; review_required binds unless allowReviewRequired is false", () => {
  assert.throws(() => bind(new FakeRoom(), { credentialResolution: resolution("blocked") }), /cannot bind because credential readiness is blocked/);
  assert.ok(bind(new FakeRoom(), { credentialResolution: resolution("blocked"), credentialPolicy: { allowBlocked: true } }));
  assert.ok(bind(new FakeRoom(), { credentialResolution: resolution("review_required") }));
  assert.throws(
    () => bind(new FakeRoom(), { credentialResolution: resolution("review_required"), credentialPolicy: { allowReviewRequired: false } }),
    /requires credential review before binding/
  );
});

test("stats pollers and interrupt controllers become the binding's; autoStartMedia: false waits for startMedia()", async () => {
  const mic = new FakeMicTrack("mic", "caller");
  const binding = bind(new FakeRoom(), {
    credentialResolution: resolution("ready"),
    participants: [{ peer: { identity: "caller" }, tracks: [{ id: "mic", track: mic }] }],
    autoStartMedia: false
  });
  assert.equal(binding.statsPollers.length, 1);
  assert.equal(binding.interruptSinks.length, 1);
  assert.equal(mic.listenerCount("frame"), 0);
  binding.startMedia();
  assert.equal(mic.listenerCount("frame"), 1);
  const [poll] = await binding.pollTransportStats();
  assert.equal(poll?.sampleCount, 1);
  const interrupted = await binding.interrupt("caller spoke");
  assert.deepEqual(interrupted.propagatedSinkIds, ["player"]);
});

test("peer and call are recorded, and are the defaults for media given at the top level, such as a frame source", async () => {
  async function* recording() {
    yield { data: new TextEncoder().encode("hello"), sequence: 1, durationMs: 20, final: true };
  }
  const binding = bind(new FakeRoom(), {
    credentialResolution: resolution("ready"),
    frameSources: [{ id: "recording", kind: "audio", frames: recording() }]
  });
  const meta = binding.metadata as { peer: unknown; call: unknown; roomProvider: { frameSourceCount: number } };
  assert.deepEqual(meta.peer, { identity: "caller-ana" });
  assert.deepEqual(meta.call, { id: "call-7", direction: "inbound" });
  assert.equal(meta.roomProvider.frameSourceCount, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const [part] = binding.adapter.bridge.session.pendingInput;
  assert.equal(part?.type, "audio");
  const media = (part?.metadata as { media: { participant: { identity: string } } }).media;
  assert.equal(media.participant.identity, "caller-ana", "the frame source took the binding's peer");
  assert.match(JSON.stringify(part?.metadata), /call-7/);
});
