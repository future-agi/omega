// releaseEvidence and proofReceipt label the kit's two records: defaults come from the report, the
// labels replace them, receipt evidence refs lose repeats and blanks, a metadata key named like a
// computed one replaces it, and a blank surface makes the whole kit call throw.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runOmegaRealtimeProviderConformanceKit } from "@omega/realtime-adapter";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";
import { main } from "./evidence.ts";

test("release evidence and proof receipt options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { byDefault, labelled } = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "byDefault:",
    "  evidence realtime_adapter_conformance_desk-room, fingerprint a sha256 of the report",
    "  evidence uri none, build none",
    "  receipt realtime-provider-conformance at 2026-09-25T09:00:00.000Z",
    "  receipt refs {}",
    "labelled:",
    "  evidence desk-room-kit-2026-09-25, fingerprint sha256:9f2c41",
    "  evidence uri s3://release-evidence/desk-room/kit.json, build 1482",
    "  receipt desk-room-release at 2026-09-25T09:05:00.000Z",
    "  receipt refs {\"ci\":[\"runs/1482\"],\"logs\":[\"logs/kit.txt\"]}"
  ]);
  assert.equal(labelled.status, byDefault.status, "labels change no gate");
  assert.equal(labelled.releaseEvidence.metadata?.skippedGates, byDefault.releaseEvidence.metadata?.skippedGates,
    "your metadata is merged over the computed metadata");
  assert.equal(labelled.proofReceipt.metadata?.build, "1482");
  assert.equal(labelled.proofReceipt.metadata?.adapterFamily, byDefault.proofReceipt.metadata?.adapterFamily,
    "receipt metadata is merged over the report's");
  assert.equal(labelled.summary.releaseEvidenceId, "desk-room-kit-2026-09-25");
});

test("a metadata key named like a computed one replaces it; a blank surface throws", async () => {
  const provider = createOmegaRoomRealtimeProvider({ id: "desk-room" });
  const run = { provider: provider.adapter, stats: false, interrupt: false } as const;
  const hidden = await runOmegaRealtimeProviderConformanceKit({
    ...run,
    releaseEvidence: { metadata: { skippedGateIds: [] } }
  });
  assert.deepEqual(hidden.releaseEvidence.metadata?.skippedGateIds, [], "the computed list is gone");
  assert.equal(hidden.releaseEvidence.status, "unverified");
  await assert.rejects(
    runOmegaRealtimeProviderConformanceKit({ ...run, proofReceipt: { surface: " " } }),
    /Omega proof receipt requires surface/
  );
});
