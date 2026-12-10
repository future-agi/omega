// The option examples of the kernels options page, keyless. Each test asserts what its option group
// changes, not only that the code runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as failoverBreaker } from "./failover-breaker.ts";
import { main as harnessOsOptions } from "./harness-os-options.ts";
import { main as managedDurability } from "./managed-durability.ts";
import { main as reconcilerAge } from "./reconciler-age.ts";
import { main as rollbackErrors } from "./rollback-errors.ts";
import { main as secretGrants } from "./secret-grants.ts";
import { main as societySnapshot } from "./society-snapshot.ts";
import { main as spawnInput } from "./spawn-input.ts";
import { main as spendAndLifecycle } from "./spend-and-lifecycle.ts";
import { main as treeReads } from "./tree-reads.ts";
import { main as preemptionController } from "./preemption-controller.ts";

test("SpawnAgentProcessInput: refs, deduped permissions, and a wall-clock budget checked at spend", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { record, afterWall } = await spawnInput();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "realtime voice-1: permissions billing:read, tickets:write",
    "ref: agent billing-voice, session call-8812, host node-eu-2",
    "after 90 s: killed, wallMs 90000 (budget)"
  ]);
  assert.equal(record.ref.parentProcessId, "desk");
  assert.deepEqual(record.identity, { role: "phone-agent", duty: "answer billing calls", authority: "support-tier-1" });
  const pressure = afterWall.events.find((event) => event.type === "pressure");
  assert.deepEqual(pressure?.pressure, { dimension: "wallMs", limit: 60_000, observed: 90_000 });
});

test("RecordSpendInput and the lifecycle options", async () => {
  const r = await spendAndLifecycle();
  assert.equal(r.conflict, "invalid_spend", "a source id recorded with another delta is refused");
  assert.equal(r.killed.spend.costUsd, 0.2, "a repeated source id is counted once");
  assert.equal(r.killed.endReasonCategory, "policy");
  assert.equal(r.late.spend.costUsd, 5.2, "a keyed late charge reconciles after the end");
  assert.equal(r.late.status, "killed", "and is never enforced against the budget");
  assert.equal(r.refused, "terminal_process", "an unkeyed charge after the end is refused");
  assert.deepEqual(r.paused?.metadata, { ticket: "OPS-7" });
  assert.equal(r.flagged[0]?.status, "running", "markStale without fail only flags");
  assert.equal(r.flagged[0]?.events.at(-1)?.reason, "no heartbeat for a minute");
  assert.equal(r.orphans[0]?.status, "running", "markOrphans without failOrphans only flags");
  assert.deepEqual(r.retries, ["attempt 1", "retry_limit_exceeded"]);
});

test("tree reads, orphans, snapshots and a preempted pause that survives a reboot", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const r = await treeReads();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "children of lead: research, writer",
    "descendants of lead: research, writer, fetch",
    "roots: lead, fetch, stray",
    "orphans: fetch, stray",
    "snapshot v1: 5 processes",
    "research after restore: killed, 3 events",
    "cycle a<->b: tree process_tree_cycle, children of a: b",
    'after reboot: paused {"preempted":true,"preemptReason":"a critical job needs the slot"}',
    "preempt a paused process: illegal_transition; resume: running"
  ]);
  assert.equal(r.snapshot.protocol, "omega-agent-process-kernel-snapshot/v0");
  assert.deepEqual(r.restored.getEvents("research"), r.kernel.getEvents("research"), "restore keeps the event history");
  assert.equal(r.kernel.getProcess("fetch")?.status, "running", "listOrphans only reads; nothing is flagged");
  assert.equal(r.kernel.getProcess("fetch")?.orphanedSince, undefined);
  const paused = r.rebooted.getEvents("batch").find((event) => event.type === "paused");
  assert.equal(paused?.reason, "Preempted: a critical job needs the slot");
});

test("ProviderFailoverOptions: window, threshold, cool-down, own hard-failure rule, device ids", async () => {
  assert.deepEqual(await failoverBreaker(), [
    "t=0: answered by backup, primary closed",
    "t=20s: answered by backup, primary closed",
    "t=20s again: answered by backup, primary open",
    "t=20s once more: answered by backup, primary open",
    "t=51s: answered by primary, primary closed",
    "t=51s, bad request: threw primary said 400",
    "registry: dev:primary=up, dev:backup=up"
  ]);
});

test("SecretBrokerOptions and SecretGrant", async () => {
  const r = await secretGrants();
  assert.deepEqual(Object.keys(r.first.env), ["NPM_TOKEN", "CI_TOKEN"]);
  assert.deepEqual(r.first.denied, [{ key: "EMPTY_KEY", reason: "no_value" }, { key: "DB_URL", reason: "not_granted" }]);
  assert.deepEqual(r.other.denied, [{ key: "NPM_TOKEN", reason: "not_granted" }], "a workspace grant reaches one workspace");
  assert.deepEqual(r.expired.denied, [{ key: "CI_TOKEN", reason: "expired" }]);
  assert.deepEqual(r.revoked.denied, [{ key: "NPM_TOKEN", reason: "revoked" }]);
  assert.equal(r.ciGrant.expiresAtMs, r.ciGrant.grantedAtMs + 60_000);
  assert.deepEqual(r.grantsAfterReopen, ["CI_TOKEN", "EMPTY_KEY"], "the ledger replays grants and revokes");
  assert.equal(r.auditAfterReopen, 12);
  assert.equal(r.ledgerHasValues, false, "the ledger never holds a value");
});

test("ManagedSandboxDeps: durable state, tenant namespaces, no reuse of a destroyed id", async () => {
  const r = await managedDurability();
  assert.equal(r.desk.tenantId, "acme");
  assert.equal(r.desk.label, "support");
  assert.deepEqual(r.seen, { acme: "hibernated", acmeExecs: 1, globex: "not visible" });
  assert.equal(r.reused, "duplicate_id");
});

test("HarnessOsOptions: clock, ids, SQLite backends, the artifacts toggle, refused combinations", async () => {
  const r = await harnessOsOptions();
  assert.equal(r.receiptId, "gtr_1", "newId names the receipts");
  assert.equal(r.createdAt, "2026-09-27T09:00:00.000Z", "now stamps the process table");
  assert.equal(r.decision, "promote");
  assert.equal(r.artifacts, "off");
  assert.ok(r.files.includes("os.sqlite") && !r.files.includes("process") && !r.files.includes("promotion"));
  assert.deepEqual(r.refused, [
    "invalid_options: rootDir, when provided, must be a non-empty path.",
    "invalid_options: promotion.sqliteLedgerPath requires rootDir.",
    "invalid_options: processKernel cannot configure both SQLite and Postgres snapshot stores."
  ]);
});

test("PromotionRollbackOptions: every refused rollback has a typed code", async () => {
  assert.deepEqual(await rollbackErrors(), {
    refusedDecision: "needs_human",
    codes: { "empty reason": "invalid_request", "unknown id": "unknown_decision", "a refusal": "not_a_promotion" },
    entries: 1
  });
});

test("MachineReconcilerOptions: the age gate, idle retirement, and no overlapping passes", async () => {
  assert.deepEqual(await reconcilerAge(), {
    soon: [],
    later: ["inflight", "w1"],
    overlapping: true,
    states: ["w1=terminated", "inflight=terminated"]
  });
});

test("SocietySchedulerInput: your ids, capacity and rebalance, rehydration from a snapshot", async () => {
  assert.deepEqual(await societySnapshot(), {
    firstEventId: "id-1",
    moved: ["t-1"],
    after: ["t-2@ana", "t-1@bo"],
    roster: ["ana:active", "bo:active"],
    rehydratedOpen: 2,
    wrongSociety: "INVALID_ARGUMENT"
  });
});

test("failure modes the kernels page states: a parent cycle, a refused descale, a tampered snapshot", async () => {
  const { AgentProcessError, createAgentProcessKernel, getAgentProcessTree, createSocietyScheduler } =
    await import("@omega/core");
  const kernel = createAgentProcessKernel();
  kernel.spawn({ id: "a", identity: { role: "x" }, parentProcessId: "b" });
  kernel.spawn({ id: "b", identity: { role: "x" }, parentProcessId: "a" });
  assert.throws(() => getAgentProcessTree(kernel, "a"), (error: unknown) =>
    error instanceof AgentProcessError && error.code === "process_tree_cycle");
  const { findOrphanAgentProcesses } = await import("@omega/core");
  kernel.spawn({ id: "child", identity: { role: "x" }, parentProcessId: "ghost" });
  assert.ok(findOrphanAgentProcesses(kernel.listProcesses()).some((p) => p.ref.id === "child"),
    "a parent that does not exist counts as ended");

  const scheduler = createSocietyScheduler({ societyId: "solo" });
  scheduler.spawn({ process: { id: "only" } });
  scheduler.admit("only");
  scheduler.assign({ id: "w", description: "work" }, { memberId: "only" });
  assert.throws(() => scheduler.remove("only"), /refusing to remove member only/);
  const forced = scheduler.remove("only", { force: true });
  assert.deepEqual([forced.disposition, forced.dropped], ["dropped", ["w"]]);
  assert.ok(scheduler.getLedger().some((event) => event.kind === "dissent"));

  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createArtifactFs, createLocalSandboxProvider, createManagedSandbox, ManagedSandboxError } =
    await import("@omega/core");
  const root = await mkdtemp(join(tmpdir(), "omega-tamper-"));
  try {
    const artifacts = createArtifactFs({ root: join(root, "artifacts") });
    const sandboxes = createManagedSandbox({ provider: createLocalSandboxProvider({ baseDir: root }), artifacts });
    await sandboxes.allocate({ id: "s", spec: { files: { "a.txt": "original" } } });
    const parked = await sandboxes.hibernate("s");
    assert.ok(parked.snapshotRef);
    await writeFile(artifacts.location(parked.snapshotRef!), "tampered");
    await assert.rejects(() => sandboxes.resume("s"), (error: unknown) => error instanceof ManagedSandboxError);
    assert.equal(sandboxes.get("s")?.state, "hibernated", "a failed resume leaves the sandbox hibernated");
    assert.deepEqual(sandboxes.get("s")?.snapshotRef, parked.snapshotRef, "and keeps its snapshot reference");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("more stated behaviour: exhaustion, a failing terminate, heartbeats, and refusals at open", async () => {
  const core = await import("@omega/core");
  const { scriptedProvider } = await import("./failover-breaker.ts");
  const failover = core.createProviderFailover({
    providers: [scriptedProvider("a", [503]), scriptedProvider("b", [503])]
  });
  const request = {
    agent: { id: "x", name: "X", instructions: "", model: "a" },
    messages: [{ role: "user" as const, content: "hi" }],
    tools: [],
    modalities: ["text" as const]
  };
  await assert.rejects(() => failover.generate(request), (error: unknown) => {
    assert.ok(error instanceof Error && error.constructor === Error, "a plain Error");
    assert.equal((error as { code?: unknown }).code, undefined, "with no code");
    assert.match(error.message, /^Provider failover exhausted 2 provider\(s\)/);
    return true;
  });
  assert.deepEqual(failover.breakers().map((b) => b.consecutiveFailures), [1, 1], "each failure is on its breaker");

  let clock = 0;
  const kernel = core.createAgentProcessKernel({ now: () => clock });
  kernel.spawn({ id: "p", identity: { role: "r" } });
  kernel.start("p");
  clock += 10_000;
  assert.ok(kernel.markStale(5_000)[0]?.staleSince);
  assert.equal(kernel.heartbeat("p").staleSince, undefined, "a heartbeat clears the stale flag");

  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "omega-open-"));
  try {
    const { createMapDriver } = await import("../kernels/machines.ts");
    const driver = createMapDriver();
    driver.terminate = async () => {
      throw new Error("cloud API down");
    };
    const store = core.createMachineJsonlStore({ filePath: join(dir, "m.jsonl") });
    const pool = core.createWarmMachinePool({
      driver,
      store,
      policies: [{ templateId: "t", region: "r", minWarm: 1, maxWarm: 1 }],
      ownershipNonce: "n"
    });
    await pool.ensureWarm();
    const blank = store.list()[0]!;
    store.upsert({ ...blank, desiredState: "terminated" });
    const report = await core.createMachineReconciler({ store, pool }).reconcile();
    assert.equal(report.actions[0]?.outcome, "failed");
    assert.equal(store.get(blank.machineId)?.desiredState, "terminated", "still marked for the next pass");
    store.close?.();

    await writeFile(join(dir, "bad.jsonl"), "{not json}\n{\"also\":\"bad\"}\n");
    assert.throws(() => core.createMachineJsonlStore({ filePath: join(dir, "bad.jsonl") }), (error: unknown) => (error as { code?: string }).code === "corrupt_state");
    await writeFile(join(dir, "grants.jsonl"), "{\"op\":\"grant\"}\n");
    assert.throws(() => core.createSecretBroker({ source: { get: () => undefined }, ledgerPath: join(dir, "grants.jsonl") }),
      (error: unknown) => (error as { code?: string }).code === "corrupt_ledger");
    assert.throws(() => core.createHarnessOs({
      rootDir: join(dir, "os"),
      containerSandbox: { bindingId: "local-one", provider: core.createLocalSandboxProvider() }
    }), /containerSandbox\.provider\.kind must be exactly 'container'/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createPreemptionController: the starved critical item reclaims the low slot", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { outcome, processes } = await preemptionController();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "preempted: reindex-worker, now paused",
    "its work: queued, attempts 0",
    "next lease: page-oncall",
    "tick with a free slot: null"
  ]);
  assert.equal(outcome?.decision.forItem.idempotencyKey, "page-oncall");
  assert.equal(outcome?.decision.waitedMs, 1_000);
  const paused = processes.getEvents("reindex-worker").at(-1)!;
  assert.equal(paused.metadata?.preempted, true, "the pause carries the preemption marker");
  assert.equal(processes.resume("reindex-worker").status, "running", "and stays resumable");
});
