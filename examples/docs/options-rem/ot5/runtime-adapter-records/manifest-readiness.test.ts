// Manifest and readiness record options: the create input is built for you, tags are added to the
// built-in ones, secret-like metadata is redacted in the manifest and on the record, the same content
// saved again returns the stored record, changed content makes a second record, and a reused id with
// other content is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaRuntimeAdapterManifest, createOmegaRuntimeAdapterReadiness } from "@omega/core";
import { main } from "./manifest-readiness.ts";

test("manifest and readiness record options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const registry = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "manifest: runtime_adapter_manifest_incident-summarizer_<fingerprint>",
    "  tags: runtime-adapter, manifest, incident-summarizer, agent_runtime, webhook, runtime, adapter, bridge, q3-review",
    "  manifest metadata: {\"owner\":\"sre\",\"apiKey\":\"[redacted]\"}",
    "  record metadata: {\"ticket\":\"OPS-12\",\"reviewToken\":\"[redacted]\"}",
    "saved again: source change-board; 2 records",
    "latest: 2.0.0",
    "readiness: ready, id is the readiness id: true",
    "  tags: runtime-adapter, readiness, incident-summarizer, ready, nightly",
    "reused id: Runtime adapter readiness record identity conflict"
  ]);

  const [first, second] = await registry.listManifests();
  assert.equal(first!.createdAt, "2026-09-20T09:00:00.000Z", "createdAt is kept");
  assert.equal(first!.source, "change-board", "the second save did not replace the source");
  assert.notEqual(first!.id, second!.id, "changed content, another record id");
  assert.equal(first!.id, `runtime_adapter_manifest_incident-summarizer_${first!.fingerprint.slice(0, 12)}`);

  const built = createOmegaRuntimeAdapterManifest({ id: "Incident Summarizer", kind: "agent_runtime" });
  const own = await registry.saveManifest({ manifest: built, id: "summarizer-v1" });
  assert.equal(own.id, "summarizer-v1", "an id of your own is used as it is");
  assert.equal(own.adapterId, "incident-summarizer", "a built manifest is stored as built");
  assert.ok(Math.abs(Date.parse(own.createdAt) - Date.now()) < 60_000, "createdAt defaults to now");
  await assert.rejects(
    registry.saveManifest({ manifest: { id: "other-runtime" }, id: "summarizer-v1" }),
    /manifest record identity conflict for summarizer-v1/
  );

  const before = (await registry.listManifests()).length;
  await assert.rejects(
    registry.saveManifest({ manifest: { id: "odd-runtime", kind: "quantum_runtime" as never } }),
    /is not supported/
  );
  assert.equal((await registry.listManifests()).length, before, "a refused manifest stores nothing");

  const readiness = (await registry.listReadiness())[0]!;
  assert.equal(readiness.checkedAt, "2026-09-21T09:05:00.000Z");
  assert.equal(readiness.createdAt, "2026-09-21T09:06:00.000Z");
  const manifest = createOmegaRuntimeAdapterManifest({ id: "incident-summarizer", kind: "agent_runtime" });
  const check = createOmegaRuntimeAdapterReadiness(manifest, { checkedAt: "2026-09-22T09:00:00.000Z" });
  const firstSave = await registry.saveReadiness({ readiness: check, source: "ci" });
  const secondSave = await registry.saveReadiness({ readiness: check, source: "cli" });
  assert.equal(secondSave.source, "ci", "the same readiness saved again returns the stored record");
  assert.equal(firstSave.id, check.id);
  const latest = await registry.latestReadiness("incident-summarizer");
  assert.equal(latest?.checkedAt, "2026-09-22T09:00:00.000Z", "the latest readiness is the newest checkedAt");
  assert.equal(latest?.ready, false);
});
