import { describe, expect, it } from "vitest";
import {
  decideGrowth,
  runSocietyTree,
  createMockDecompositionProvider,
  type GrowthSignals,
  type Charter,
  type SocietyTreeEventKind,
} from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { JsonObject } from "./types.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { InMemorySpecialistRegistry } from "./specialist-admission.js";

// Baseline = a calm, healthy node: no struggle, no gaps, gate closed, plenty of depth.
function signals(over: Partial<GrowthSignals> = {}): GrowthSignals {
  return {
    stallCount: 0,
    maxStallRounds: 3,
    failClassCounts: new Map(),
    repeatFailThreshold: 3,
    uncoveredCapabilities: [],
    independentClusters: [],
    maxDepLen: 1,
    meshDelivered: 0,
    verifiedProgressDelta: 1,
    totalSpan: 3,
    spanOfControl: 5,
    depthRemaining: 3,
    expectedValueGain: 0, // gate closed by default (0 > λ·span is false)
    coordWeight: 1,
    ...over,
  };
}

describe("Struggle-Gated Growth Law — decideGrowth()", () => {
  it("HARD BOUND: depth exhausted ⇒ never grows", () => {
    expect(decideGrowth(signals({ depthRemaining: 0, verificationFailedSubtaskId: "s1", uncoveredCapabilities: ["x"] })).kind).toBe("none");
  });

  it("calm + Coasean gate closed ⇒ no growth (pay-as-you-prove bound)", () => {
    const a = decideGrowth(signals());
    expect(a.kind).toBe("none");
    expect(a.reason).toContain("Coasean");
  });

  it("VERIFICATION failure is the top priority ⇒ add a verifier (not workers)", () => {
    // even with a capability gap present, the confident-wrong check wins.
    const a = decideGrowth(signals({ verificationFailedSubtaskId: "sub-7", uncoveredCapabilities: ["parsing"], stallCount: 9 }));
    expect(a).toMatchObject({ kind: "add-verifier", targetSubtaskId: "sub-7" });
  });

  it("PROACTIVE: parallelizable fan-out ⇒ spawn a sub-society for the LARGEST cluster", () => {
    const a = decideGrowth(signals({
      independentClusters: [["a"], ["b", "c", "d"], ["e", "f"]],
      maxDepLen: 1,
    }));
    expect(a.kind).toBe("spawn-subsociety");
    if (a.kind === "spawn-subsociety") expect(a.clusterSubtaskIds).toEqual(["b", "c", "d"]);
  });

  it("a long SEQUENTIAL chain is NOT split (sequential degrades under multi-agent)", () => {
    const a = decideGrowth(signals({ independentClusters: [["a"], ["b"]], maxDepLen: 5 }));
    expect(a.kind).not.toBe("spawn-subsociety");
  });

  it("REACTIVE: a capability gap while struggling ⇒ add a specialist for that gap", () => {
    const a = decideGrowth(signals({ stallCount: 3, maxStallRounds: 3, uncoveredCapabilities: ["elf-loader-math", "json"] }));
    expect(a).toMatchObject({ kind: "add-specialist", capability: "elf-loader-math" });
  });

  it("capability gap but gate CLOSED and at the span ceiling ⇒ fission, not another peer", () => {
    const a = decideGrowth(signals({ stallCount: 3, uncoveredCapabilities: ["x"], totalSpan: 5, spanOfControl: 5, expectedValueGain: 0, coordWeight: 1 }));
    expect(a.kind).toBe("fission");
  });

  it("REACTIVE: a repeated failure CLASS (>= R) ⇒ add a specialist that models it", () => {
    const a = decideGrowth(signals({ failClassCounts: new Map([["coverage-incomplete", 3]]) }));
    expect(a).toMatchObject({ kind: "add-specialist", failClass: "coverage-incomplete" });
  });

  it("EARNED specialization: a member that keeps solving a class ⇒ durable role", () => {
    const a = decideGrowth(signals({ recurringSelfSolved: { memberId: "m2", capability: "csv" } }));
    expect(a).toMatchObject({ kind: "specialize-member", memberId: "m2", capability: "csv" });
  });

  it("COORDINATION-CHOKE: mesh busy but verified progress flat, while struggling ⇒ fission", () => {
    const a = decideGrowth(signals({ stallCount: 4, maxStallRounds: 3, meshDelivered: 40, verifiedProgressDelta: 0 }));
    expect(a.kind).toBe("fission");
  });

  it("Coasean gate OPENS growth when expected value beats marginal coordination cost", () => {
    // gate: expectedValueGain > coordWeight * totalSpan  → 10 > 1*3
    const closed = decideGrowth(signals({ uncoveredCapabilities: ["x"], expectedValueGain: 0, coordWeight: 1, totalSpan: 3, stallCount: 0 }));
    expect(closed.kind).toBe("none"); // not struggling, gate closed → hold
    const open = decideGrowth(signals({ uncoveredCapabilities: ["x"], expectedValueGain: 10, coordWeight: 1, totalSpan: 3, stallCount: 0 }));
    expect(open.kind).toBe("add-specialist"); // gate open → invest in the missing variety
  });

  it("is deterministic: identical signals ⇒ identical action", () => {
    const s = signals({ failClassCounts: new Map([["e", 5]]), stallCount: 2 });
    expect(decideGrowth(s)).toEqual(decideGrowth(s));
  });
});

describe("grow-on-struggle (the law wired into runSocietyTree)", () => {
  it("a node with unusable worker output grows a depth-bounded help society while time remains", async () => {
    let seq = 0;
    let workerAttempts = 0;
    const clock = () => 1_700_000_000_000;
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
    const charter: Charter = {
      goal: "Solve a hard task the first team cannot complete",
      successCriteria: ["solution produced"],
      budget: { steps: 4, depthRemaining: 2 }, // room to grow twice
      authorityScope: ["solve"],
    };
    const candidates = [
      { id: "a", name: "A", capabilities: "implement" },
      { id: "b", name: "B", capabilities: "review" },
      { id: "c", name: "C", capabilities: "explore" },
    ];
    const result = await runSocietyTree(
      charter,
      candidates,
      { quorum: 1, tenantId: "t", societyId: "struggle-root" },
      {
        clock,
        nowIso: () => "2026-06-17T00:00:00.000Z",
        idGen: () => `n-${(seq += 1)}`,
        spanOfControl: 5,
        maxDepth: 8,
        traceSink,
        runtimeOptions: {
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: createMockDecompositionProvider([
            { id: "subtask-1", objective: "do the hard thing", role: "implement", dependsOn: [], successCriterion: "done" },
            { id: "subtask-2", objective: "review the solution", role: "review", dependsOn: ["subtask-1"], successCriterion: "solution verified" },
          ]),
          // A real attempt yields no usable artifact. The per-node round limit exposes that failure
          // while the shared tree deadline still permits help; an exhausted total deadline does not.
          workerExecutor: async () => { workerAttempts += 1; return ""; },
          maxPeerRounds: 0,
          termination: { maxWallClockMs: 60_000, maxRounds: 1, maxMessages: 10, maxStallRounds: 1 },
        },
      }
    );
    const grewEvents = traceSink.filter(
      (e) => e.kind === "agent.society.expanded" && (e.metadata as JsonObject | undefined)?.["trigger"] === "grow-on-struggle"
    );
    // It grew on struggle (at least once) and the tree actually has more than the root node.
    expect(grewEvents.length).toBeGreaterThanOrEqual(1);
    expect(workerAttempts).toBeGreaterThanOrEqual(2);
    expect(result.metrics.totalNodes).toBeGreaterThanOrEqual(2);
    expect(result.rootResult.succeeded).toBe(false);
    // Depth-bounded: it did not grow past the recursion budget.
    expect(result.metrics.maxDepthReached).toBeLessThanOrEqual(2);
  }, 15000);

  it("a helper that brought nothing back grows no helper of its own, however much depth is left", async () => {
    const plans: number[] = [];
    const grew = async (depth: number): Promise<number> => {
      const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
      let seq = 0;
      const provider = createMockDecompositionProvider([
        { id: "subtask-1", objective: "do the hard thing", role: "implement", dependsOn: [], successCriterion: "done" },
      ]);
      let planned = 0;
      const result = await runSocietyTree(
        { goal: "Solve a hard task", successCriteria: ["solution produced"], budget: { steps: 4, depthRemaining: depth }, authorityScope: ["solve"] },
        [{ id: "a", name: "A", capabilities: "implement" }],
        { quorum: 1, tenantId: "t", societyId: "nothing-back" },
        {
          clock: () => 1_700_000_000_000,
          nowIso: () => "2026-06-17T00:00:00.000Z",
          idGen: () => `n-${(seq += 1)}`,
          maxDepth: depth,
          traceSink,
          runtimeOptions: {
            emergenceProvider: createMockEmergenceProvider(),
            decompositionProvider: { ...provider, decompose: async (...args: Parameters<typeof provider.decompose>) => { planned += 1; return provider.decompose(...args); } },
            workerExecutor: async () => "",
            maxPeerRounds: 0,
            termination: { maxWallClockMs: 60_000, maxRounds: 1, maxMessages: 10, maxStallRounds: 1 },
          },
        }
      );
      plans.push(planned);
      return result.metrics.totalNodes;
    };
    const shallow = await grew(2);
    expect(shallow).toBeGreaterThanOrEqual(2); // it still asks for help once
    expect(await grew(200)).toBe(shallow);
    expect(plans[1]).toBe(plans[0]);
  }, 15000);

  it("confident-wrong fix: a COMPLETED-but-unverified node STILL grows a verifier (correctness-driven)", async () => {
    // The exact extract-elf failure: the worker produces output → runSociety says 'completed' → the
    // society would declare a WRONG answer done and never grow. With an injected verifyNode that judges
    // the root's deliverable incorrect, the society must grow anyway (the add-verifier lever), and only
    // 'succeed' once a grown sub-society passes verification.
    let verifyCalls = 0;
    let seq = 0;
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
    const charter: Charter = {
      goal: "produce a correct, complete deliverable",
      successCriteria: ["correct and complete"],
      budget: { steps: 4, depthRemaining: 2 },
      authorityScope: ["solve"],
    };
    const candidates = [
      { id: "a", name: "A", capabilities: "implement" },
      { id: "b", name: "B", capabilities: "review" },
    ];
    const result = await runSocietyTree(
      charter,
      candidates,
      { quorum: 1, tenantId: "t", societyId: "cw-root" },
      {
        clock: () => 1_700_000_000_000,
        nowIso: () => "2026-06-17T00:00:00.000Z",
        idGen: () => `n-${(seq += 1)}`,
        spanOfControl: 5,
        maxDepth: 8,
        traceSink,
        runtimeOptions: {
          placeholderWorkers: true,
          emergenceProvider: createMockEmergenceProvider(),
          // valid role ⇒ a real subtask ⇒ the mock worker completes it ⇒ runSociety reports 'completed'.
          decompositionProvider: createMockDecompositionProvider([
            { id: "subtask-1", objective: "do the thing", role: "implement", dependsOn: [], successCriterion: "ok" },
          ]),
        },
        // The ROOT's deliverable is judged WRONG; the grown verifier sub-society is judged correct.
        verifyNode: async () => {
          verifyCalls += 1;
          return verifyCalls === 1 ? { ok: false, reason: "coverage incomplete (e.g. 78.5%)" } : { ok: true };
        },
      }
    );
    const grew = traceSink.filter(
      (e) => e.kind === "agent.society.expanded" && (e.metadata as JsonObject | undefined)?.["trigger"] === "grow-on-struggle"
    );
    // It grew DESPITE runSociety reporting 'completed' — because verification failed (confident-wrong fix).
    expect(grew.length).toBeGreaterThanOrEqual(1);
    expect(verifyCalls).toBeGreaterThanOrEqual(2); // root judged wrong, then the grown verifier re-checked
    expect(result.metrics.totalNodes).toBeGreaterThanOrEqual(2);
    // And it only 'succeeds' via the verified grown sub-society, not the unverified root.
    expect(result.rootResult.succeeded).toBe(true);
  }, 15000);
});

describe("specialistAdmission: add-specialist growth is proof-gated", () => {
  const charter: Charter = {
    goal: "Solve a hard task the first team cannot complete",
    successCriteria: ["solution produced"],
    budget: { steps: 4, depthRemaining: 2 },
    authorityScope: ["solve"],
  };
  const candidates = [
    { id: "a", name: "A", capabilities: "implement" },
    { id: "b", name: "B", capabilities: "review" },
  ];
  const grow = async (exitCode: number) => {
    let seq = 0;
    const commands: string[] = [];
    const ledger = createPromotionLedger(() => "2026-06-17T00:00:00.000Z");
    const registry = new InMemorySpecialistRegistry();
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
    const result = await runSocietyTree(charter, candidates, { quorum: 1, tenantId: "t", societyId: "gated-root" }, {
      clock: () => 1_700_000_000_000,
      nowIso: () => "2026-06-17T00:00:00.000Z",
      idGen: () => `n-${(seq += 1)}`,
      traceSink,
      runtimeOptions: {
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "subtask-1", objective: "do the hard thing", role: "implement", dependsOn: [], successCriterion: "done" },
        ]),
        // The root's member returns nothing; the helper's member answers.
        workerExecutor: async ({ societyId }) => (societyId === "gated-root" ? "" : "helper solution"),
        maxPeerRounds: 0,
        termination: { maxWallClockMs: 60_000, maxStallRounds: 1 },
      },
      specialistAdmission: {
        ledger,
        registry,
        execute: async (command) => { commands.push(command); return { exitCode, stdout: "", stderr: "", timedOut: false }; },
        proofChecks: ({ capability }) => [{ id: "duty", command: `check ${capability}` }],
      },
    });
    const admissions = traceSink.filter((event) => event.metadata?.["trigger"] === "specialist-admission");
    return { result, ledger, registry, admissions, commands };
  };

  it("refuses a helper whose duty check fails: the decision is recorded and its output is dropped", async () => {
    const { result, ledger, registry, admissions, commands } = await grow(1);
    expect(commands.length).toBe(1);
    expect(ledger.list().map((entry) => entry.decision.decision)).toEqual(["reject"]);
    expect(registry.list()).toHaveLength(0);
    expect(admissions.map((event) => [event.kind, event.metadata?.["admitted"]])).toEqual([["agent.society.contracted", false]]);
    expect(result.rootResult.subResults.size).toBe(0);
    expect(result.rootResult.mergedArtifact).not.toContain("helper solution");
    expect(result.rootResult.succeeded).toBe(false);
  });

  it("admits a helper whose duty check passes: it is persisted and its output kept", async () => {
    const { result, ledger, registry, admissions } = await grow(0);
    expect(ledger.list().map((entry) => entry.decision.decision)).toEqual(["promote"]);
    expect(registry.list()).toHaveLength(1);
    expect(admissions.map((event) => [event.kind, event.metadata?.["admitted"]])).toEqual([["agent.society.expanded", true]]);
    expect(result.rootResult.subResults.size).toBe(1);
    expect(result.rootResult.mergedArtifact).toContain("helper solution");
  });
});
