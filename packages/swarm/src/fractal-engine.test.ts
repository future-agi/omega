import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_ORG_BLUEPRINTS,
  FractalSwarmEngine,
  HierarchicalBudgetLedger,
  InMemoryEventStore,
  MICRO_USD_PER_USD,
  NdjsonFileEventStore,
  ProofVerifier,
  SwarmCodeModeExecutor,
  SwarmDrive,
  SwarmMemory,
  SwarmProjectionEngine,
  VirtualToolOutputFilter,
  decideSwarmAcceptance,
  exportSwarmToSocietyTreeSnapshot,
  failClosedSwarmResult,
  importSocietyToSwarm,
  validateOrgBlueprint,
} from "./index.js";

describe("FractalSwarmEngine core lifecycle & hyperscale expansion", () => {
  it("builds bounded-branching fractal trees up to 100,000 nodes with O(1) Zoom 0 and O(visible) Zoom 1 projections", () => {
    const engine = new FractalSwarmEngine();
    const swarm = engine.createSwarm({
      label: "Hyperscale Stress Swarm",
      objective: "Verify bounded-branching 100K-node expansion and lazy projection",
      branchingFactor: 16,
      maxDepth: 6,
      budgetCapMicroUsd: 500n * MICRO_USD_PER_USD,
    });

    const expanded = engine.expand(swarm.id, {
      targetTotalNodes: 100_000,
      computeProvider: "shared-host",
    });

    expect(expanded.currentNodeCount).toBe(100_000);
    expect(expanded.spawnedCount).toBe(99_999);
    expect(expanded.maxDepthReached).toBeGreaterThanOrEqual(4);
    expect(expanded.maxDepthReached).toBeLessThanOrEqual(6);

    const rootRollup = engine.getRootRollup(swarm.id);
    expect(rootRollup.totalNodes).toBe(100_000);
    expect(rootRollup.rollup.totalDescendants).toBe(99_999);
    expect(rootRollup.rollup.activeDescendants).toBe(99_999);

    const projection = new SwarmProjectionEngine(engine);
    const z0 = projection.projectZoom0(swarm.id);
    expect(z0.totalNodes).toBe(100_000);
    expect(z0.activeNodes).toBe(100_000);
    expect(z0.computeMix["shared-host"]).toBe(99_999);

    const z1Page1 = projection.projectZoom1(swarm.id, { limit: 8 });
    expect(z1Page1.totalChildren).toBe(16);
    expect(z1Page1.items.length).toBe(8);
    expect(z1Page1.nextCursor).toBe(8);

    const z1Page2 = projection.projectZoom1(swarm.id, { cursor: 8, limit: 8 });
    expect(z1Page2.items.length).toBe(8);
    expect(z1Page2.nextCursor).toBeNull();
  });

  it("supports spawnNode, updateNodeStatus, digest rollups, scale, hibernate, resume, prune, halt, and replay", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omega-swarm-events-"));
    try {
      const eventFile = join(tempDir, "events.ndjson");
      const store = new NdjsonFileEventStore(eventFile);
      const engine = new FractalSwarmEngine({ eventStore: store });

      const swarm = engine.createSwarm({
        label: "Lifecycle Swarm",
        objective: "Exercise full lifecycle",
        budgetCapMicroUsd: 10n * MICRO_USD_PER_USD,
      });

      const lead = engine.spawnNode(swarm.id, {
        parentId: swarm.rootNodeId,
        kind: "squad-lead",
        role: "backend-lead",
        label: "Backend Lead",
        state: "running",
        budgetSubLeaseMicroUsd: 4n * MICRO_USD_PER_USD,
      });
      const worker = engine.spawnNode(swarm.id, {
        parentId: lead.id,
        kind: "worker",
        role: "implementer",
        state: "running",
        budgetSubLeaseMicroUsd: 1n * MICRO_USD_PER_USD,
      });

      engine.recordNodeDigest(swarm.id, lead.id, "2/2 subtasks planned");
      engine.updateNodeStatus(swarm.id, worker.id, "completed");
      expect(engine.getRootRollup(swarm.id).rollup.completedDescendants).toBe(1);

      const cp = engine.checkpoint(swarm.id);
      expect(cp.nodeCount).toBe(3);
      expect(cp.digestSha256).toHaveLength(64);

      engine.hibernate(swarm.id);
      expect(engine.getSwarm(swarm.id)?.state).toBe("hibernated");

      engine.resume(swarm.id);
      expect(engine.getSwarm(swarm.id)?.state).toBe("active");

      const pruned = engine.prune(swarm.id, worker.id);
      expect(pruned).toBe(1);
      expect(engine.budget.getAccount(worker.id)?.allocatedMicroUsd).toBe(0n);

      engine.halt(swarm.id, "test complete");
      expect(engine.getSwarm(swarm.id)?.state).toBe("halted");

      // Reload NDJSON file from disk and replay into a fresh engine.
      const reloadedStore = new NdjsonFileEventStore(eventFile);
      const replayed = FractalSwarmEngine.replayFromEvents(reloadedStore, swarm.id);
      expect(replayed.getNodeCount(swarm.id)).toBe(3);
      expect(replayed.getSwarm(swarm.id)?.state).toBe("halted");
      expect(replayed.getNode(swarm.id, lead.id)?.digest).toBe("2/2 subtasks planned");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("instantiates all 4 built-in OrgBlueprints cleanly with valid hierarchical budgets", () => {
    const engine = new FractalSwarmEngine();
    for (const blueprint of BUILTIN_ORG_BLUEPRINTS) {
      const validation = validateOrgBlueprint(blueprint);
      expect(validation.valid).toBe(true);
      const launched = engine.createFromBlueprint(blueprint.blueprintId);
      expect(launched.nodeCount).toBeGreaterThan(1);
      expect(engine.budget.verifyInvariant(launched.swarm.rootNodeId)).toBe(true);
    }
  });

  it("rolls back failed creates/spawns, wakes hibernated nodes, and aborts on halt", () => {
    const engine = new FractalSwarmEngine();

    // Negative root budget must not leave ghost swarm or store entries.
    expect(() =>
      engine.createSwarm({
        swarmId: "bad-budget-swarm",
        label: "Bad Budget",
        objective: "Should reject cleanly",
        budgetCapMicroUsd: -1n,
      }),
    ).toThrow(/non-negative/);
    expect(engine.getSwarm("bad-budget-swarm")).toBeUndefined();

    const swarm = engine.createSwarm({
      label: "Elastic Scale Swarm",
      objective: "Verify scale down->up and halt abort",
      budgetCapMicroUsd: 1_000_000n,
    });
    engine.expand(swarm.id, { targetTotalNodes: 20 });
    expect(engine.getRootRollup(swarm.id).rollup.activeDescendants).toBe(19);

    // Oversized sub-lease must not leave a ghost child node behind.
    expect(() =>
      engine.spawnNode(swarm.id, {
        parentId: swarm.rootNodeId,
        role: "too-expensive",
        budgetSubLeaseMicroUsd: 5_000_000n,
      }),
    ).toThrow(/Insufficient budget headroom/);
    expect(engine.getNodeCount(swarm.id)).toBe(20);

    // Scale down to 6 active, then scale back up to 15 -> wakes hibernated nodes without spawning.
    engine.scale(swarm.id, 6);
    expect(engine.getRootRollup(swarm.id).rollup.activeDescendants).toBe(5);
    expect(engine.getRootRollup(swarm.id).rollup.hibernatedDescendants).toBe(14);

    engine.scale(swarm.id, 15);
    expect(engine.getNodeCount(swarm.id)).toBe(20);
    expect(engine.getRootRollup(swarm.id).rollup.activeDescendants).toBe(14);

    // Registered AbortController and onHalt hook fire immediately on emergency halt().
    const ctrl = new AbortController();
    const haltEvents: string[] = [];
    const unreg = engine.registerAbortController(swarm.id, ctrl);
    const unsub = engine.onHalt((sid, reason) => haltEvents.push(`${sid}:${reason}`));
    engine.halt(swarm.id, "emergency");
    unreg();
    unsub();

    expect(ctrl.signal.aborted).toBe(true);
    expect(haltEvents).toEqual([`${swarm.id}:emergency`]);
  });
});

describe("HierarchicalBudgetLedger atomic micro-USD sub-leases", () => {
  it("enforces $0.000000 overshoot under 5,000 concurrent reservations and returns unused sub-leases", () => {
    const ledger = new HierarchicalBudgetLedger();
    const cap = 1_000_000n; // $1.000000
    ledger.createRoot("root", cap);
    ledger.allocateSubLease("root", "dept-a", 600_000n);
    ledger.allocateSubLease("dept-a", "worker-1", 500_000n);

    let granted = 0;
    let denied = 0;
    for (let i = 0; i < 5_000; i += 1) {
      const ticket = ledger.tryReserve("worker-1", 1_000n);
      if (ticket !== null) {
        granted += 1;
        ledger.settle(ticket.reservationId, 750n);
      } else {
        denied += 1;
      }
    }

    expect(granted).toBeGreaterThan(0);
    expect(denied).toBeGreaterThan(0);
    expect(ledger.verifyInvariant("root")).toBe(true);

    const summary = ledger.getTreeSummary("root");
    expect(summary.overshootMicroUsd).toBe(0n);
    expect(summary.totalSpentMicroUsd).toBeLessThanOrEqual(500_000n);

    // Return unused worker-1 headroom to dept-a and verify conservation.
    ledger.releaseUnused("worker-1");
    expect(ledger.verifyInvariant("root")).toBe(true);
  });
});

describe("ScopedMessageBoard, SwarmDrive, ProofVerifier, CodeMode & Omega Bridge", () => {
  it("isolates squad boards, routes @mentions & badges, and feeds Zoom 2 projections", () => {
    const engine = new FractalSwarmEngine({ eventStore: new InMemoryEventStore() });
    const swarm = engine.createSwarm({ label: "Board Swarm", objective: "Squad board test" });
    const squad = engine.spawnNode(swarm.id, {
      parentId: swarm.rootNodeId,
      kind: "squad-lead",
      role: "squad-a",
      state: "running",
    });

    const received: number[] = [];
    const unsubscribe = engine.board.subscribe(swarm.id, squad.id, (msg) => {
      received.push(msg.seq);
    });

    engine.board.post({
      swarmId: swarm.id,
      scopeNodeId: squad.id,
      authorNodeId: "worker-1",
      text: "@verifier-1 [done] ready for blind audit",
    });
    engine.board.post({
      swarmId: swarm.id,
      scopeNodeId: squad.id,
      authorNodeId: "verifier-1",
      text: "@worker-1 [VERIFIED PASS] all checks green",
    });
    unsubscribe();

    expect(received).toEqual([1, 2]);
    const forVerifier = engine.board.read(swarm.id, squad.id, { mentionsFor: "verifier-1" });
    expect(forVerifier).toHaveLength(1);
    expect(forVerifier[0]?.badges).toContain("[done]");

    const projection = new SwarmProjectionEngine(engine);
    const z2 = projection.projectZoom2(swarm.id, { scopeNodeId: squad.id });
    expect(z2.latestSeq).toBe(2);
    expect(z2.messages).toHaveLength(2);
  });

  it("enforces optimistic CAS writes, content-addressed artifacts, and sync snapshots on SwarmDrive", () => {
    const driveA = new SwarmDrive("swm-drive");
    const v1 = driveA.writeSwarmBrief("# Mission v1", "root");
    expect(v1.version).toBe(1);
    expect(() => driveA.writeSwarmBrief("# Conflict", "worker", 0)).toThrow(/version conflict/);

    const art = driveA.putArtifact('{"ok":true}', "worker");
    expect(driveA.readBySha256(art.sha256)).toBe('{"ok":true}');

    const driveB = new SwarmDrive("swm-drive");
    const applied = driveB.importSnapshot(driveA.exportSnapshot());
    expect(applied).toBe(2);
    expect(driveB.read("SWARM.md")?.content).toBe("# Mission v1");
  });

  it("enforces mandatory blind verifier separation, SHA-256 tamper detection, and Omega verification-gate semantics", () => {
    const verifier = new ProofVerifier();
    expect(() =>
      verifier.sealProofPack({
        swarmId: "swm-1",
        taskId: "task-1",
        writerNodeId: "worker-1",
        verifierNodeId: "worker-1",
        artifactHashes: { "a.ts": "abc" },
        checks: [{ checkName: "unit", passed: true, strong: true, durationMs: 12, summary: "ok" }],
      }),
    ).toThrow(/Blind verifier violation/);

    const proof = verifier.sealProofPack({
      swarmId: "swm-1",
      taskId: "task-1",
      writerNodeId: "worker-1",
      verifierNodeId: "verifier-2",
      artifactHashes: { "a.ts": "abc" },
      checks: [{ checkName: "unit", passed: true, strong: true, durationMs: 12, summary: "ok" }],
      signingSecret: "test-hmac-secret",
    });

    expect(verifier.verifyProofPack(proof, "test-hmac-secret").valid).toBe(true);
    expect(
      verifier.verifyProofPack({ ...proof, confidenceScore: 0.9999 }, "test-hmac-secret").valid,
    ).toBe(false);

    const policyEval = verifier.evaluateAutoMergePolicy(proof, {
      minConfidenceScore: 0.9,
      requireDecisiveCheck: true,
      requireValidSeal: true,
      signingSecret: "test-hmac-secret",
    });
    expect(policyEval.allowed).toBe(true);

    expect(
      decideSwarmAcceptance({ passed: true, strongVerified: false, strongChecksExpected: true })
        .kind,
    ).toBe("keep-trying");
    expect(
      failClosedSwarmResult({ passed: true, strongVerified: false, strongChecksExpected: true })
        .passed,
    ).toBe(false);
  });

  it("reduces turns via Code-Mode batching, compresses noisy logs, and learns across runs in SwarmMemory", async () => {
    const filter = new VirtualToolOutputFilter({ maxOutputLines: 20, headLines: 3, tailLines: 3 });
    const noisyLog = [
      "starting test suite...",
      ...Array.from({ length: 400 }, (_, i) => `compiling module chunk_${i}... ok`),
      "ERROR: AssertionError expected 200 received 500",
      "done.",
    ].join("\n");

    const executor = new SwarmCodeModeExecutor(filter);
    executor.registerTool("run-tests", () => noisyLog);
    executor.registerTool("check-lint", () => "lint ok");
    executor.registerTool("diff-stat", () => "3 files changed");
    executor.registerTool("read-file", () => "export const x = 1;");

    const batch = await executor.executeBatch([
      { stepId: "s1", toolName: "read-file", input: {} },
      { stepId: "s2", toolName: "check-lint", input: {} },
      { stepId: "s3", toolName: "run-tests", input: {} },
      { stepId: "s4", toolName: "diff-stat", input: {} },
    ]);

    expect(batch.allSucceeded).toBe(true);
    expect(batch.turnsUsed).toBe(1);
    expect(batch.turnReductionRatio).toBe(0.75);
    expect(batch.totalBytesSaved).toBeGreaterThan(10_000);
    expect(String(batch.results[2]?.output)).toContain("AssertionError");

    const memory = new SwarmMemory();
    const lesson = await memory.remember({
      memoryScope: "repo:omega",
      kind: "procedural",
      summary: "Always use .js extension on relative ESM imports under NodeNext",
      tags: ["typescript", "nodenext", "esm"],
    });
    memory.recordOutcome(lesson.entryId, true);
    const recalled = await memory.recall("repo:omega", "nodenext esm import error", 3);
    expect(recalled[0]?.entryId).toBe(lesson.entryId);
  });

  it("bridges Omega SocietyTree definitions into FractalSwarmEngine and back", () => {
    const engine = new FractalSwarmEngine();
    const imported = importSocietyToSwarm(engine, {
      id: "soc-main",
      name: "Omega Core Society",
      goal: "Deliver feature cleanly",
      members: [
        { id: "m1", role: "implementer", name: "Impl-1" },
        { id: "m2", role: "verifier", name: "Verif-1" },
      ],
      subSocieties: [
        {
          id: "soc-sub",
          name: "Sub Squad",
          charter: "sub-lead",
          members: [{ id: "m3", role: "tester", name: "Tester-1" }],
        },
      ],
    });

    expect(imported.importedNodeCount).toBe(5);
    const snapshot = exportSwarmToSocietyTreeSnapshot(engine, imported.swarmId);
    expect(snapshot.protocol).toBe("omega-society-tree/v0");
    expect(snapshot.memberCount).toBe(5);
    expect(snapshot.subSocieties).toHaveLength(3);
  });
});
