// What each AppProofBundleRecordCreateInput and AppProofBundleRecordFilter field does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryEvalRegistry, type OmegaAppProofReleaseEvidence } from "@omega/core";
import { main } from "./bundles.ts";

test("the record copies the evidence's verdict and counts; ids come from the input or the proof", async () => {
  const { v1, unchanged, v2, canary, rerun, local } = await main();
  assert.match(v1.id, /^appproof_[0-9a-f]{16}$/);
  // The evidence: proof id, artifact id, verdict and counts are copied onto the record.
  assert.deepEqual(
    [v1.proofId, v1.artifactId, v1.passed, v1.stoppedEarly, v1.evalSuites, v1.workflowEvalSuites, v1.simulations],
    ["proof-2-1-0", "app_proof_proof-2-1-0", true, false, 1, 0, 0]
  );
  // No bundleId, agentId or releaseId given: all three come from the proof's metadata.
  assert.deepEqual([v1.bundleId, v1.agentId, v1.releaseId, v1.version], ["summarizer", "summarizer", "2.1.0", 1]);
  assert.deepEqual([v1.authorId, v1.tags], ["ci", ["nightly"]]);
  // The same evidence again returns version 1 untouched.
  assert.equal(unchanged, v1);
  // Other evidence under the same bundle id is version 2; workflowId and metadata are stored.
  assert.deepEqual([v2.bundleId, v2.version, v2.previousVersionId, v2.passed], ["summarizer", 2, v1.id, false]);
  assert.deepEqual([v2.workflowId, v2.metadata], ["reply-flow", { commit: "4f2c9e1" }]);
  // bundleId is normalized; releaseId given on the input wins over the proof's metadata.
  assert.deepEqual([canary.bundleId, canary.version, canary.releaseId], ["summarizer-canary", 1, "2.1.0-canary"]);
  // forceNewVersion stores equal evidence again; previousVersionId is kept as given.
  assert.deepEqual([rerun.version, rerun.fingerprint, rerun.previousVersionId], [3, v2.fingerprint, v1.id]);
  // No agent anywhere: the bundle is filed under the proof id.
  assert.deepEqual([local.bundleId, local.agentId], ["proof-local", undefined]);
});

test("the filter keeps bundles that match every set field", async () => {
  const r = await main();
  assert.deepEqual(r.byBundle, ["summarizer v1", "summarizer v2", "summarizer v3"]);
  // proofId matches exactly, across bundle ids.
  assert.deepEqual(r.byProof, ["summarizer v1", "summarizer-canary v1"]);
  assert.deepEqual(r.byRelease, ["summarizer v2", "summarizer v3"]);
  assert.deepEqual(r.byWorkflow, ["summarizer v2"]);
  assert.deepEqual(r.failing, ["summarizer v2", "summarizer v3"]);
  assert.deepEqual(r.tagged, ["summarizer v2"]);
  assert.deepEqual(r.newest, ["summarizer v3"]);
  assert.deepEqual(r.shorthand, ["summarizer-canary v1"]);
});

test("evidence that is not an app proof is refused before anything is saved", async () => {
  const registry = new InMemoryEvalRegistry();
  const partial = { proof: { id: "p" }, artifact: { id: "a" } } as unknown as OmegaAppProofReleaseEvidence;
  await assert.rejects(registry.saveAppProofBundle({ evidence: partial }), /App proof bundle evidence must include proof, artifact/);
  assert.deepEqual(await registry.listAppProofBundles(), []);
});
