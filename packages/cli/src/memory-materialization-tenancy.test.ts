/**
 * S7 (round 0d): materializing a reviewed receipt or an optimization profile into a shared memory store is
 * idempotent PER TENANCY.
 *
 * `omega workflow dispatch-policy-receipt materialize-memory`, `omega delegated-work team-optimization-memory` and
 * `omega delegated-work responder-policy-optimization-memory` return the record a receipt or profile was already
 * materialized into instead of writing a second one. They looked for it over the administrator's `list()` by the
 * receipt or profile ids alone, which name no tenant, so on a store shared by two workspaces (`--memory-store`) the
 * second workspace was told "created: false" and handed the first workspace's record (its id, content and tenant
 * ids), and never got a record it could recall. Each run now matches only a record in exactly the scope and ids it
 * writes; a retry in the same workspace still returns its own record.
 */
import { readMemoryStoreText, writeMemoryStoreText } from "./memory-store-reader.test-helper.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OMEGA_INTERACTIVE_WORKER_RESPONDER_POLICY_OPTIMIZATION_PROTOCOL,
  createOmegaDelegatedWorkDispatchRunReceipt,
  createOmegaDelegatedWorkTeamOptimizationProfile,
  evaluateOmegaDelegatedWorkDispatchRunReceipt
} from "@omega/core";
import { delegatedWork } from "./cli-main.js";
import { workflowDispatchPolicyReceiptCommand } from "./workflow-dispatch-policy-receipt-command.js";

/** Two checkouts called `app` on one shared store get two workspace ids (`resolveProjectId`). */
const W1 = "app-1f2e3d4c5b6a";
const W2 = "app-9a8b7c6d5e4f";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<{ dir: string; store: string; memory: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-s7-materialize-"));
  dirs.push(dir);
  return { dir, store: path.join(dir, "store.json"), memory: path.join(dir, "shared-memory.json") };
}

/** Run one command and parse its `--json` output. */
async function run(command: (args: string[]) => Promise<number>, args: string[]): Promise<{ json: any; text: string }> {
  let text = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  try {
    expect(await command(args)).toBe(0);
  } finally {
    spy.mockRestore();
  }
  return { json: JSON.parse(text), text };
}

async function storedRecords(memory: string): Promise<Array<{ id: string; workspaceId?: string; ownerId?: string }>> {
  return (JSON.parse(readMemoryStoreText(memory)) as { records: Array<{ id: string; workspaceId?: string; ownerId?: string }> }).records;
}

/**
 * The attack and its twin, for one materialize command: W1 materializes, then W2 on the same store must get a new
 * record of its own (not W1's), and each workspace's retry must get back exactly its own record.
 */
async function expectPerTenancy(
  materialize: (tenancyFlags: string[]) => Promise<{ json: any; text: string }>,
  memory: string,
  flagsA: string[],
  flagsB: string[],
  field: "workspaceId" | "ownerId"
): Promise<void> {
  const a = await materialize(flagsA);
  expect(a.json.created).toBe(true);

  const b = await materialize(flagsB);
  expect(b.json.created).toBe(true);
  expect(b.json.record.id).not.toBe(a.json.record.id);
  expect(b.json.record[field]).toBe(flagsB[flagsB.indexOf(field === "workspaceId" ? "--workspace-id" : "--user-id") + 1]);
  expect(b.text).not.toContain(a.json.record.id);

  const retryB = await materialize(flagsB);
  expect(retryB.json).toMatchObject({ created: false, record: { id: b.json.record.id } });
  const retryA = await materialize(flagsA);
  expect(retryA.json).toMatchObject({ created: false, record: { id: a.json.record.id } });
  expect((await storedRecords(memory)).map((record) => record.id).sort()).toEqual([a.json.record.id, b.json.record.id].sort());
}

describe("omega workflow dispatch-policy-receipt materialize-memory on a shared store", () => {
  async function savedReceipt(store: string): Promise<void> {
    await run(workflowDispatchPolicyReceiptCommand, [
      "save", "--receipt-id", "receipt-s7", "--candidate-id", "candidate-s7", "--memory-id", "memory-s7",
      "--policy-patch", "Prefer the control-ready reviewer lane after a failed handoff.",
      "--evidence", "dispatch-run-eval:eval-s7", "--promotion-gate", "minimum-score:0.95",
      "--expected-score", "0.96", "--score-delta", "0.24", "--store", store, "--json"
    ]);
  }
  const materializeWith = (store: string, memory: string) => (flags: string[]) =>
    run(workflowDispatchPolicyReceiptCommand, [
      "materialize-memory", "receipt-s7", "--store", store, "--memory-store", memory, "--scope", "agent", "--agent-id", "agent:manager", ...flags, "--json"
    ]);

  it("a second workspace gets a record of its own, and each workspace's retry gets its own back", async () => {
    const { store, memory } = await scratch();
    await savedReceipt(store);
    await expectPerTenancy(materializeWith(store, memory), memory, ["--workspace-id", W1], ["--workspace-id", W2], "workspaceId");
  });

  it("two users of one workspace get a record each", async () => {
    const { store, memory } = await scratch();
    await savedReceipt(store);
    await expectPerTenancy(materializeWith(store, memory), memory, ["--workspace-id", W1, "--user-id", "user-ana-1"], ["--workspace-id", W1, "--user-id", "user-bo-2"], "ownerId");
  });

  it("PFL-R2-S7-N1: an org's copy of the receipt is not this run's while Object.prototype.orgId names that org", async () => {
    const { store, memory } = await scratch();
    await savedReceipt(store);
    const materialize = materializeWith(store, memory);
    const first = await materialize(["--workspace-id", W1]);
    // Another writer on the shared store holds the receipt in an org's tenancy: the same record with that org's id.
    const file = JSON.parse(readMemoryStoreText(memory)) as { records: Array<Record<string, unknown>> };
    file.records = file.records.map((record) => (record.id === first.json.record.id ? { ...record, orgId: "org-acme-7f3a" } : record));
    writeMemoryStoreText(memory, JSON.stringify(file, null, 2));

    const proto = Object.prototype as Record<string, unknown>;
    expect(Object.hasOwn(Object.prototype, "orgId")).toBe(false);
    let polluted: { json: any; text: string };
    try {
      proto.orgId = "org-acme-7f3a";
      polluted = await materialize(["--workspace-id", W1]);
    } finally {
      delete proto.orgId;
    }

    expect(polluted.json.created).toBe(true);
    expect(polluted.json.record.id).not.toBe(first.json.record.id);
    expect(polluted.json.record.orgId).toBeUndefined();
    expect(polluted.text).not.toContain(first.json.record.id);
    expect((await materialize(["--workspace-id", W1])).json).toMatchObject({ created: false, record: { id: polluted.json.record.id } });
  });
});

describe("omega delegated-work team-optimization-memory on a shared store", () => {
  it("a second workspace gets a record of its own, and each workspace's retry gets its own back", async () => {
    const { dir, store, memory } = await scratch();
    const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
      receiptId: "dispatch-run-s7", createdAt: "2026-10-21T00:00:00.000Z", planId: "plan-s7", sessionId: "session-s7",
      dispatchPlanRecordId: "dispatch-s7-record", dispatchPlanRecordRef: "omega://delegated-work-artifact-records/dispatch-s7-record",
      deliveryIds: ["delivery-s7"], delegatedWorkRecordIds: ["worker-s7-record"], dispatched: 1, processed: 1, acknowledged: 1, pending: 0,
      workers: [{ workerId: "subagent:s7", deliveryIds: ["delivery-s7"], delegatedWorkRecordIds: ["worker-s7-record"], exitCode: 0 }]
    });
    const evaluation = evaluateOmegaDelegatedWorkDispatchRunReceipt(receipt, { evalId: "eval-s7", evaluatedAt: "2026-10-21T00:01:00.000Z" });
    const profile = createOmegaDelegatedWorkTeamOptimizationProfile({ profileId: "team-s7", createdAt: "2026-10-21T00:02:00.000Z", evals: [evaluation] });
    await writeFile(path.join(dir, "team.json"), JSON.stringify({ artifact: profile, source: "s7" }));
    const saved = await run(delegatedWork, ["save", path.join(dir, "team.json"), "--store", store, "--json"]);

    await expectPerTenancy(
      (flags) => run(delegatedWork, ["team-optimization-memory", saved.json.record.id, "--store", store, "--memory-store", memory, "--agent-id", "agent:main", ...flags, "--json"]),
      memory, ["--workspace-id", W1], ["--workspace-id", W2], "workspaceId"
    );
  });
});

describe("omega delegated-work responder-policy-optimization-memory on a shared store", () => {
  it("a second workspace gets a record of its own, and each workspace's retry gets its own back", async () => {
    const { dir, store, memory } = await scratch();
    const profile = {
      protocol: OMEGA_INTERACTIVE_WORKER_RESPONDER_POLICY_OPTIMIZATION_PROTOCOL,
      profileId: "responder-s7", fingerprint: "fp-responder-s7", createdAt: "2026-10-21T00:00:00.000Z", status: "ready",
      planId: "plan-s7", sessionId: "session-s7", sourceEvalIds: ["eval-s7"], sourceReceiptIds: ["receipt-s7"],
      sessions: 1, passed: 1, warning: 0, failed: 0, policies: [], averageScore: 0.9, averageResponseCoverageRate: 1,
      averageResponderPolicyCoverageRate: 1, averageResponderPolicyEvidenceCoverageRate: 1, recommendations: [],
      evidenceRefs: ["eval-s7"], summary: "ready: 1/1 interactive sessions passed."
    };
    await writeFile(path.join(dir, "responder.json"), JSON.stringify({ artifact: profile, source: "s7" }));
    const saved = await run(delegatedWork, ["save", path.join(dir, "responder.json"), "--store", store, "--json"]);

    await expectPerTenancy(
      (flags) => run(delegatedWork, ["responder-policy-optimization-memory", saved.json.record.id, "--store", store, "--memory-store", memory, "--agent-id", "agent:main", ...flags, "--json"]),
      memory, ["--workspace-id", W1], ["--workspace-id", W2], "workspaceId"
    );
  });
});

/**
 * Round 5 (the pollution verify's HIGH-1): the record input each command builds reads `ownerId`, `workspaceId`,
 * `agentId` and `sessionId` from the options its flags fill (and the two delegated-work commands read `sessionId`
 * from the profile too). A run that names none of them leaves the field absent, so with that field on a polluted
 * `Object.prototype` the input carried the polluted id as its OWN field: `sameTenancy` then matched the record of
 * the tenancy that id names (`created: false`, that tenancy's record), and on an empty store the run wrote a record
 * into it. Each command now builds the input from null-prototype copies, so the run's tenancy is only what its flags
 * (and its profile) name. The profiles here name no session, so the profile's `sessionId` is read too.
 */
type Materialize = (flags: readonly string[]) => Promise<{ json: any; text: string }>;
type TenancyField = "ownerId" | "sessionId" | "workspaceId" | "agentId";

const POLLUTED_FIELDS: ReadonlyArray<readonly [TenancyField, string, string, readonly string[]]> = [
  // [field, A's flag, A's id (and the polluted value), the flags both runs give]
  ["ownerId", "--user-id", "user-ana-1", ["--scope", "workspace", "--workspace-id", W1]],
  ["sessionId", "--session-id", "sess-ana-1", ["--scope", "workspace", "--workspace-id", W1]],
  ["workspaceId", "--workspace-id", "ws-acme-1", ["--scope", "agent", "--agent-id", "agent:manager"]],
  ["agentId", "--agent-id", "agent:ana", ["--scope", "workspace", "--workspace-id", W1]]
];

async function withPollutedPrototype<T>(field: TenancyField, value: string, body: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  expect(Object.hasOwn(Object.prototype, field)).toBe(false);
  proto[field] = value;
  try {
    return await body();
  } finally {
    delete proto[field];
  }
}

async function receiptMaterializer(): Promise<{ memory: string; materialize: Materialize }> {
  const { store, memory } = await scratch();
  await run(workflowDispatchPolicyReceiptCommand, [
    "save", "--receipt-id", "receipt-s7p", "--candidate-id", "candidate-s7p", "--memory-id", "memory-s7p",
    "--policy-patch", "Prefer the control-ready reviewer lane after a failed handoff.",
    "--evidence", "dispatch-run-eval:eval-s7p", "--promotion-gate", "minimum-score:0.95",
    "--expected-score", "0.96", "--score-delta", "0.24", "--store", store, "--json"
  ]);
  return {
    memory,
    materialize: (flags) => run(workflowDispatchPolicyReceiptCommand, ["materialize-memory", "receipt-s7p", "--store", store, "--memory-store", memory, ...flags, "--json"])
  };
}

async function teamProfileMaterializer(): Promise<{ memory: string; materialize: Materialize }> {
  const { dir, store, memory } = await scratch();
  // Two runs in two sessions: the profile names no single session, so it has no sessionId of its own.
  const evals = ["1", "2"].map((run) => evaluateOmegaDelegatedWorkDispatchRunReceipt(createOmegaDelegatedWorkDispatchRunReceipt({
    receiptId: `dispatch-run-s7p-${run}`, createdAt: "2026-10-21T00:00:00.000Z", planId: "plan-s7p", sessionId: `session-s7p-${run}`,
    dispatchPlanRecordId: "dispatch-s7p-record", dispatchPlanRecordRef: "omega://delegated-work-artifact-records/dispatch-s7p-record",
    deliveryIds: ["delivery-s7p"], delegatedWorkRecordIds: ["worker-s7p-record"], dispatched: 1, processed: 1, acknowledged: 1, pending: 0,
    workers: [{ workerId: "subagent:s7p", deliveryIds: ["delivery-s7p"], delegatedWorkRecordIds: ["worker-s7p-record"], exitCode: 0 }]
  }), { evalId: `eval-s7p-${run}`, evaluatedAt: "2026-10-21T00:01:00.000Z" }));
  const profile = createOmegaDelegatedWorkTeamOptimizationProfile({ profileId: "team-s7p", createdAt: "2026-10-21T00:02:00.000Z", evals });
  expect(Object.hasOwn(profile, "sessionId")).toBe(false);
  await writeFile(path.join(dir, "team.json"), JSON.stringify({ artifact: profile, source: "s7p" }));
  const saved = await run(delegatedWork, ["save", path.join(dir, "team.json"), "--store", store, "--json"]);
  return {
    memory,
    materialize: (flags) => run(delegatedWork, ["team-optimization-memory", saved.json.record.id, "--store", store, "--memory-store", memory, ...flags, "--json"])
  };
}

async function responderProfileMaterializer(): Promise<{ memory: string; materialize: Materialize }> {
  const { dir, store, memory } = await scratch();
  const profile = {
    protocol: OMEGA_INTERACTIVE_WORKER_RESPONDER_POLICY_OPTIMIZATION_PROTOCOL,
    profileId: "responder-s7p", fingerprint: "fp-responder-s7p", createdAt: "2026-10-21T00:00:00.000Z", status: "ready",
    planId: "plan-s7p", sourceEvalIds: ["eval-s7p"], sourceReceiptIds: ["receipt-s7p"],
    sessions: 1, passed: 1, warning: 0, failed: 0, policies: [], averageScore: 0.9, averageResponseCoverageRate: 1,
    averageResponderPolicyCoverageRate: 1, averageResponderPolicyEvidenceCoverageRate: 1, recommendations: [],
    evidenceRefs: ["eval-s7p"], summary: "ready: 1/1 interactive sessions passed."
  };
  await writeFile(path.join(dir, "responder.json"), JSON.stringify({ artifact: profile, source: "s7p" }));
  const saved = await run(delegatedWork, ["save", path.join(dir, "responder.json"), "--store", store, "--json"]);
  return {
    memory,
    materialize: (flags) => run(delegatedWork, ["responder-policy-optimization-memory", saved.json.record.id, "--store", store, "--memory-store", memory, ...flags, "--json"])
  };
}

const MATERIALIZERS = [
  ["omega workflow dispatch-policy-receipt materialize-memory", receiptMaterializer],
  ["omega delegated-work team-optimization-memory", teamProfileMaterializer],
  ["omega delegated-work responder-policy-optimization-memory", responderProfileMaterializer]
] as const;

const COMMAND_CASES = MATERIALIZERS.flatMap(([command, setup]) =>
  POLLUTED_FIELDS.map(([field, flag, id, shared]) => [command, field, setup, flag, id, shared] as const)
);

describe("round 5: an id found only on a polluted Object.prototype is no part of a run's tenancy", () => {
  it.each(COMMAND_CASES)("%s, Object.prototype.%s: a run naming none gets a record of its own, not the record of the tenancy that names it", async (_command, field, setup, flag, id, shared) => {
    const { memory, materialize } = await setup();
    const a = await materialize([...shared, flag, id]);
    expect(a.json.created).toBe(true);
    expect(a.json.record[field]).toBe(id);

    const b = await withPollutedPrototype(field, id, () => materialize(shared));

    expect(b.json.created).toBe(true);
    expect(b.json.record.id).not.toBe(a.json.record.id);
    expect(Object.hasOwn(b.json.record, field)).toBe(false);
    expect(b.text).not.toContain(a.json.record.id);
    const stored = await storedRecords(memory);
    expect(stored.map((record) => record.id).sort()).toEqual([a.json.record.id, b.json.record.id].sort());
    expect(stored.find((record) => record.id === a.json.record.id)).toMatchObject({ [field]: id });
    expect(Object.hasOwn(stored.find((record) => record.id === b.json.record.id)!, field)).toBe(false);
    // The polluted run wrote exactly the tenancy a clean run writes: each clean retry gets its own record back.
    expect((await materialize(shared)).json).toMatchObject({ created: false, record: { id: b.json.record.id } });
    expect((await materialize([...shared, flag, id])).json).toMatchObject({ created: false, record: { id: a.json.record.id } });
  });

  it.each(COMMAND_CASES)("%s, Object.prototype.%s: on an empty store a run naming none writes no record into the tenancy that names it", async (_command, field, setup, _flag, id, shared) => {
    const { memory, materialize } = await setup();

    const b = await withPollutedPrototype(field, id, () => materialize(shared));

    expect(b.json.created).toBe(true);
    expect(Object.hasOwn(b.json.record, field)).toBe(false);
    const stored = await storedRecords(memory);
    expect(stored).toHaveLength(1);
    expect(Object.hasOwn(stored[0]!, field)).toBe(false);
    expect((await materialize(shared)).json).toMatchObject({ created: false, record: { id: b.json.record.id } });
  });
});
