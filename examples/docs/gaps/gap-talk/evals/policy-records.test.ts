// Policy records: versions chain, an unchanged save is deduplicated, a review stamps the reviewer and
// the time, and a plan can come from a bare profile.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileWorkflowCommunicationPolicyStore, InMemoryWorkflowCommunicationPolicyStore } from "@omega/core";
import { main } from "./policy-records.ts";

test("create, dedupe, review, select and plan", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { v1, reviewed, fromProfile } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "v1: version 1, candidate; unchanged save returns v1: true",
    "v2: version 2, previous is v1: true",
    "reviewed: accepted by platform-lead; current: v2",
    "from a profile: ready true, communication_profile, status accepted",
    "from nothing: communication profile evidence is required"
  ]);
  assert.match(v1.id, /^wcomm_policy_[0-9a-f]{16}$/);
  assert.ok(v1.tags.includes("workflow-communication-policy"), "every record carries this tag");
  assert.ok(reviewed.reviewedAt !== undefined);
  assert.equal(reviewed.version, 2, "a review changes status, not version");
  assert.deepEqual(fromProfile.createInput?.tags, ["communication_profile", "release-bound"]);
});

test("stores: a missing file is empty, a corrupt one throws, an unknown id throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-policy-store-"));
  assert.deepEqual(await new FileWorkflowCommunicationPolicyStore(join(dir, "none.json")).list(), []);
  writeFileSync(join(dir, "bad.json"), "{ not json");
  await assert.rejects(() => new FileWorkflowCommunicationPolicyStore(join(dir, "bad.json")).list());
  await assert.rejects(() => new InMemoryWorkflowCommunicationPolicyStore().promote("nope"), /not found: nope/);
});

test("the file store locks each save and re-reads its file: two writers on one file keep both saves", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "omega-policy-store-")), "policies.json");
  const first = new FileWorkflowCommunicationPolicyStore(file);
  const second = new FileWorkflowCommunicationPolicyStore(file);
  await first.list();
  await second.list(); // both have read the (empty) file now
  await first.save({ policyId: "handoffs", profile: { id: "handoffs", minHandoffs: 1 } });
  await second.save({ policyId: "leases", profile: { id: "leases", minContextLeases: 1 } });
  const reread = await new FileWorkflowCommunicationPolicyStore(file).list();
  assert.deepEqual(reread.map((record) => record.policyId), ["handoffs", "leases"],
    "both writers' records are kept");
  assert.deepEqual((await first.list()).map((record) => record.policyId), ["handoffs", "leases"],
    "every read re-reads the file");
});
