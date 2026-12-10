// What the naming, dating and evidence fields of AgentReleaseCreateInput and AgentReleaseCreateOptions
// do to a release record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentReleaseRecord } from "@omega/core";
import { summarizer } from "../../summarizer.ts";
import { main } from "./create.ts";

test("environment picks the default policy; label and createdAt make the id", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const records = main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["development: policy development, ready, rollback warning"],
    [
      "production: policy release, review_required [contract_policy pending, framework_check pending, " +
        "deployment pending, eval pending], rollback warning, new id"
    ],
    ["production, policy development: policy development, ready, rollback warning, new id"],
    ["same input again: policy development, ready, rollback warning, same id"],
    ["label 2.1.1: policy development, ready, rollback warning, new id"],
    ["rollbackOf 2.1.0: policy development, ready, rollback passed, new id"]
  ]);
  const { development } = records;
  // createdAt dates the record and the contract snapshot taken from `contract`.
  assert.equal(development.createdAt, "2026-09-24T10:00:00.000Z");
  assert.equal(development.contractVersion?.capturedAt, "2026-09-24T10:00:00.000Z");
  assert.equal(development.contractVersion?.label, "2.1.0");
  // The agent, label, author and metadata are copied onto the record.
  assert.deepEqual([development.agentId, development.agentName], [summarizer.spec.id, "Summarizer"]);
  assert.deepEqual([development.label, development.createdBy], ["2.1.0", "ci"]);
  assert.deepEqual(development.metadata, { pipeline: "release-2104" });
  assert.equal(development.environment, "development");
  // Prompt versions pass the prompt_version gate; the contract becomes a contract_version snapshot;
  // artifacts are listed on the record and as evidence.
  assert.equal(development.gates.find((gate) => gate.id === "prompt_version")?.status, "passed");
  assert.deepEqual(
    development.evidence.map((item) => item.kind),
    ["agent_spec", "prompt_version", "contract_version", "artifact"]
  );
  assert.deepEqual(development.artifacts.map((item) => item.uri), ["git:4f2c9e1/omega.agent.json"]);
  // rollbackOf is recorded, and fills the optional rollback gate.
  assert.equal(records["rollbackOf 2.1.0"].rollbackOf, development.id);
  assert.match(development.id, /^rel_[0-9a-f]{16}$/);
});

test("without createdAt the record is dated now; only agent is required", () => {
  const before = Date.now();
  const record = createAgentReleaseRecord({ agent: summarizer.spec });
  assert.ok(Date.parse(record.createdAt) >= before);
  // No contract: under the development policy the required contract gate waits.
  assert.equal(record.status, "review_required");
  assert.deepEqual(
    record.gates.filter((gate) => gate.required).map((gate) => [gate.id, gate.status]),
    [["contract", "pending"]]
  );
});
