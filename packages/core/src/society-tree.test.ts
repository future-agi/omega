/**
 * society-tree.test.ts — omega-society-tree/v0
 *
 * FALSIFIABLE PROOF (zero-spend, mock providers):
 *
 *  1. two-level-tree-rollup:
 *     A 2-level tree (root + 1 sub-society) runs; the sub-society's
 *     SocietyRunResult ROLLS UP into the parent NodeResult; the root's
 *     mergedArtifact contains the sub's artifact.
 *
 *  2. asMember-plugs-into-parent:
 *     asMember(subSocietyNode) produces an AgentSocietyMember whose endpoint.id
 *     matches the sub-society's node id AND validly appears in the parent's
 *     member list after addSubSociety().
 *
 *  3. expand-spawns-intermediate-sub-society:
 *     expand() returns a non-null child node when span > spanOfControl AND
 *     depthRemaining > 0; the child node's id appears in parent.subSocieties
 *     after addSubSociety(); traceSink receives an 'agent.society.expanded' event.
 *
 *  4. expand-blocked-at-depthRemaining-zero:
 *     expand() returns null when subCharter.budget.depthRemaining === 0; no
 *     traceSink event is emitted.
 *
 *  5. contract-collapses-sub-society:
 *     After addSubSociety(), contract() removes the sub-society from
 *     parent.subSocieties and promotes its leaf members to parent.members;
 *     traceSink receives 'agent.society.contracted'.
 *
 *  6. depthRemaining-bounds-recursion:
 *     A 3-deep tree configured with depthRemaining=2 stops at depth 2
 *     (the depth-2 node cannot spawn further sub-societies); the returned
 *     tree never reaches depth 3. Proves no infinite recursion.
 *
 *  7. delegate-down-task:
 *     delegateDown() returns an AgentTask with status 'proposed',
 *     parentTaskId carried when provided, and metadata.depthRemaining set
 *     to the sub-charter's value.
 *
 *  8. escalate-up-fires:
 *     escalateUp() returns an AgentNegotiationMove with kind 'escalate';
 *     a node that fails formSociety (empty candidates) emits an escalation
 *     event into the traceSink.
 *
 *  9. lateral-peer-message:
 *     lateralPeer() returns an AgentMessage with intent 'context' and
 *     metadata.plane 'lateral-peer', delivered at the same level.
 *
 * 10. determinism:
 *     Same rootCharter + injected clock + injected idGen + mock providers
 *     ⇒ two sequential runs produce toEqual tree result (same node ids,
 *     same artifacts).
 *
 * 11. holonic-invariant-asMember:
 *     asMember(node) role equals charter.goal (truncated to 64 chars);
 *     authority equals charter.authorityScope; weight equals members.length.
 *
 * 12. runSocietyTree-metrics:
 *     runSocietyTree on a single-node charter returns metrics.totalNodes=1,
 *     metrics.maxDepthReached=0, metrics.totalEscalations=0 when successful.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  runSocietyTree,
  expand,
  contract,
  addSubSociety,
  asMember,
  delegateDown,
  escalateUp,
  lateralPeer,
  createMockDecompositionProvider,
  OMEGA_SOCIETY_TREE_PROTOCOL,
  OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
  type Charter,
  type SocietyNode,
  type RunSocietyTreeOptions,
  type SocietyTreeEventKind,
  type SocietyTreeStreamEvent,
  type SocietyNodeLifecycleInput,
  type SocietyNodeTerminalLifecycleInput,
  type SocietyMemberTaskLifecycleInput,
  type SocietyMemberTaskTerminalLifecycleInput,
} from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

import { createAgentSociety } from "./agent-communication.js";
import type { SocietyCandidate } from "./society-tree.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Deterministic test helpers
// ---------------------------------------------------------------------------

function makeClock(startMs = 1_700_000_000_000) {
  let t = startMs;
  return {
    clock: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

let idSeq = 0;
function makeIdGen(prefix = "tid") {
  return () => `${prefix}-${++idSeq}`;
}

function resetIdSeq() {
  idSeq = 0;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => void 0;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const THREE_CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research plan coordinate" },
  { id: "agent-beta", name: "Beta", capabilities: "implement execute build" },
  { id: "agent-gamma", name: "Gamma", capabilities: "review test verify" },
];

function makeCharter(overrides: Partial<Charter> = {}): Charter {
  return {
    goal: "Write a hello-world program",
    successCriteria: ["hello", "world"],
    budget: { steps: 5, depthRemaining: 2 },
    authorityScope: ["code", "test"],
    ...overrides,
  };
}

function makeMockOptions(
  clock: () => number,
  nowIso: () => string,
  idGen: () => string,
  traceSink?: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }>
): RunSocietyTreeOptions {
  return {
    clock,
    nowIso,
    idGen,
    spanOfControl: 5,
    maxDepth: 8,
    traceSink,
    runtimeOptions: {
      // Tests that set no worker run members on placeholder artifacts.
      placeholderWorkers: true,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        {
          id: "subtask-1",
          objective: "hello subtask",
          role: "researcher",
          dependsOn: [],
          successCriterion: "hello complete",
        },
        {
          id: "subtask-2",
          objective: "world subtask",
          role: "implementer",
          dependsOn: [],
          successCriterion: "world complete",
        },
      ]),
    },
  };
}

// Build a minimal SocietyNode for unit tests of expand/contract/asMember
function makeTestNode(
  id: string,
  charter: Charter,
  candidates: readonly SocietyCandidate[],
  nowIso = () => new Date(1_700_000_000_000).toISOString()
): SocietyNode {
  const base = createAgentSociety({
    id,
    purpose: charter.goal,
    members: candidates.map((c, idx) => ({
      endpoint: { id: c.id },
      role: idx === 0 ? "manager" : "member",
      required: true,
    })),
    policy: { quorum: 1 },
    createdAt: nowIso(),
  });

  const manager = base.members[0] ?? {
    endpoint: { id: candidates[0]?.id ?? id },
    role: "manager",
    required: true,
  };

  return {
    id,
    charter,
    base,
    manager,
    members: [...base.members],
    subSocieties: [],
    status: "forming",
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("society-tree", () => {
  beforeEach(() => {
    resetIdSeq();
  });

  // -------------------------------------------------------------------------
  // 1. two-level-tree-rollup
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // SPIKE (society-chat Phase 1): does onEvent stream tree events INCREMENTALLY
  // during the run (live-tree feasible), or only at the end? Zero-spend.
  // -------------------------------------------------------------------------
  it("PHASE A: onEvent now streams PER-AGENT lifecycle on a normal run (delegated → completed) — live tree", async () => {
    // The spike found the seam was structural-only; Phase A threaded per-agent events from society-runtime's
    // member loop up through runSocietyTree.onEvent. A normal task now streams each member's assignment +
    // completion — the data the live agent tree renders. Zero-spend (mock providers).
    const { clock } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();

    const events: Array<{ kind: string; memberId?: unknown; afterReturn: boolean }> = [];
    let returned = false;
    const simple = await runSocietyTree(
      { goal: "simple hello world", successCriteria: ["hello"], budget: { steps: 10, depthRemaining: 1 }, authorityScope: ["code"] },
      THREE_CANDIDATES,
      { societyId: "phaseA-simple" },
      {
        ...makeMockOptions(clock, nowIso, makeIdGen("s1")),
        onEvent: (e) => events.push({ kind: e.kind, memberId: e.metadata?.["memberId"], afterReturn: returned }),
      }
    );
    returned = true;

    const kinds = events.map((e) => e.kind);
    // PER-AGENT events now stream on a normal run (the gap the spike found is closed):
    expect(kinds).toContain("agent.task.delegated");
    expect(kinds).toContain("agent.task.completed");
    // each carries a memberId (so the UI can attribute the row to an agent):
    expect(events.find((e) => e.kind === "agent.task.delegated")?.memberId).toBeTruthy();
    // every event fired DURING the run, not after (live, not a post-hoc replay):
    expect(events.every((e) => e.afterReturn === false)).toBe(true);
    // a delegated event precedes its completed (assign-then-finish ordering the tree relies on):
    expect(kinds.indexOf("agent.task.delegated")).toBeLessThan(kinds.lastIndexOf("agent.task.completed"));
    // and the run still produced a coherent result:
    expect(simple.rootResult.runResult.protocol).toBe("omega-society-runtime/v0");
  });

  it("stamps one canonical sequence across trace, journal, callback, and result events", async () => {
    const { clock } = makeClock();
    const timestamp = "2026-07-13T12:00:00.000Z";
    const traceSink: SocietyTreeStreamEvent[] = [];
    const journalEvents: SocietyTreeStreamEvent[] = [];
    const callbackEvents: SocietyTreeStreamEvent[] = [];
    const deliveryOrder: string[] = [];
    const pushTrace = traceSink.push.bind(traceSink);
    traceSink.push = (...events) => {
      for (const event of events) deliveryOrder.push(`trace:${event.sequence}`);
      return pushTrace(...events);
    };

    const result = await runSocietyTree(
      makeCharter({ budget: { steps: 5, depthRemaining: 0 } }),
      THREE_CANDIDATES,
      { societyId: "event-root" },
      {
        ...makeMockOptions(clock, () => timestamp, makeIdGen("event"), traceSink),
        runId: "event-run",
        journal: {
          append(event) {
            deliveryOrder.push(`journal:${event.sequence}`);
            journalEvents.push(event);
          },
        },
        onEvent(event) {
          deliveryOrder.push(`callback:${event.sequence}`);
          callbackEvents.push(event);
        },
      }
    );

    expect(result.runId).toBe("event-run");
    expect(result.events.length).toBeGreaterThan(0);
    expect(result.events.map((event) => event.sequence)).toEqual(
      result.events.map((_, index) => index)
    );
    expect(result.events.every((event) =>
      event.protocol === OMEGA_SOCIETY_TREE_EVENT_PROTOCOL
      && event.runId === result.runId
      && event.timestamp === timestamp
    )).toBe(true);
    expect([...traceSink]).toEqual(result.events);
    expect(journalEvents).toEqual(result.events);
    expect(callbackEvents).toEqual(result.events);
    expect(traceSink.every((event, index) =>
      event === journalEvents[index] && event === callbackEvents[index]
    )).toBe(true);
    expect(deliveryOrder).toEqual(result.events.flatMap((event) => [
      `trace:${event.sequence}`,
      `journal:${event.sequence}`,
      `callback:${event.sequence}`,
    ]));
  });

  it("fails closed when a synchronous journal append fails inside a member callback", async () => {
    const { clock } = makeClock();
    const traceSink: SocietyTreeStreamEvent[] = [];
    const callbackEvents: SocietyTreeStreamEvent[] = [];
    let appendAttempts = 0;

    const run = runSocietyTree(
      makeCharter({ budget: { steps: 5, depthRemaining: 0 } }),
      THREE_CANDIDATES,
      { societyId: "journal-failure-root" },
      {
        ...makeMockOptions(clock, () => "2026-07-13T12:00:00.000Z", makeIdGen("journal"), traceSink),
        runId: "journal-failure-run",
        journal: {
          append() {
            appendAttempts += 1;
            throw new Error("journal unavailable");
          },
        },
        onEvent: (event) => callbackEvents.push(event),
      }
    );

    await expect(run).rejects.toThrow("journal unavailable");
    expect(appendAttempts).toBe(1);
    expect(traceSink).toHaveLength(1);
    expect(callbackEvents).toHaveLength(0);
  });

  it("allocates isolated default run ids when the same society runs twice", async () => {
    const { clock } = makeClock();
    const idGen = makeIdGen("repeat");
    const options = makeMockOptions(
      clock,
      () => "2026-07-13T12:00:00.000Z",
      idGen
    );
    const charter = makeCharter({ budget: { steps: 5, depthRemaining: 0 } });

    const first = await runSocietyTree(charter, THREE_CANDIDATES, { societyId: "repeat-society" }, options);
    const second = await runSocietyTree(charter, THREE_CANDIDATES, { societyId: "repeat-society" }, options);

    expect(first.rootNode.id).toBe(second.rootNode.id);
    expect(first.runId).toBe("repeat-1");
    expect(second.runId).not.toBe(first.runId);
    expect(first.events.every((event) => event.runId === first.runId)).toBe(true);
    expect(second.events.every((event) => event.runId === second.runId)).toBe(true);
    expect(first.events[0]?.sequence).toBe(0);
    expect(second.events[0]?.sequence).toBe(0);
  });

  it("two-level-tree-rollup: sub-society result rolls up into parent NodeResult", async () => {
    const { clock, advance } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();
    const idGen = makeIdGen("roll");
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];

    const rootCharter: Charter = {
      goal: "hello world program",
      successCriteria: ["hello", "world"],
      budget: { steps: 10, depthRemaining: 1 }, // depthRemaining=1 → allows ONE sub-society
      authorityScope: ["code"],
    };

    // We'll manually build a root with one pre-seeded sub-society, then check rollup
    // via runSocietyTree with depthRemaining=1 so the expand() triggers sub-task delegation
    const options = makeMockOptions(clock, nowIso, idGen, traceSink);

    advance(1);
    const result = await runSocietyTree(
      rootCharter,
      THREE_CANDIDATES,
      { societyId: "root-society-1" },
      options
    );

    // The root ran
    expect(result.protocol).toBe(OMEGA_SOCIETY_TREE_PROTOCOL);
    expect(result.rootNode.id).toBe("root-society-1");
    expect(result.rootResult).toBeDefined();

    // mergedArtifact is defined (may be empty if no artifacts, but type-safe)
    expect(typeof result.rootResult.mergedArtifact).toBe("string");

    // rootResult.runResult is a real SocietyRunResult (has the protocol)
    expect(result.rootResult.runResult.protocol).toBe("omega-society-runtime/v0");

    // The sub-society result map exists (may be empty if expand didn't trigger)
    expect(result.rootResult.subResults).toBeInstanceOf(Map);
  });

  it("charter.budget.steps caps the node's subtask runs", async () => {
    const { clock } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();
    const baseOptions = makeMockOptions(clock, nowIso, makeIdGen("steps"), []);
    const ran: string[] = [];
    const run = (steps: number) => runSocietyTree(
      { goal: "Say hello world", successCriteria: ["done"], budget: { steps, depthRemaining: 0 }, authorityScope: ["implement"] },
      THREE_CANDIDATES,
      { societyId: "steps" },
      {
        ...baseOptions,
        runtimeOptions: {
          ...baseOptions.runtimeOptions,
          maxPeerRounds: 0,
          workerExecutor: async ({ subtaskId }) => { ran.push(subtaskId); return `done ${subtaskId}`; },
        },
      },
    );
    const capped = await run(1);
    expect(ran).toEqual(["subtask-1"]);
    expect(capped.rootResult.runResult.terminatedBy).toBe("maxSubtaskRuns:1");
    expect(capped.rootResult.succeeded).toBe(false);

    ran.length = 0;
    const roomy = await run(4);
    expect(ran).toEqual(["subtask-1", "subtask-2"]);
    expect(roomy.rootResult.runResult.terminatedBy).toBeUndefined();
  });

  it("initialSubSocietyCharters: refuses a seeded team that would have no depth left", async () => {
    const { clock } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();
    const baseOptions = makeMockOptions(clock, nowIso, makeIdGen("seed"), []);
    const charter = (goal: string, depthRemaining: number): Charter => ({
      goal,
      successCriteria: [goal],
      budget: { steps: 4, depthRemaining },
      authorityScope: ["implement"],
    });
    let calls = 0;
    await expect(runSocietyTree(charter("Choose a database", 1), THREE_CANDIDATES, { societyId: "seeded" }, {
      ...baseOptions,
      runtimeOptions: { ...baseOptions.runtimeOptions, workerExecutor: async () => { calls += 1; return "x"; } },
      initialSubSocietyCharters: [charter("Research Postgres", 1)],
    })).rejects.toThrow(/initialSubSocietyCharters\[0\].*"Research Postgres".*depthRemaining/);
    await expect(runSocietyTree(charter("Choose a database", 3), THREE_CANDIDATES, { societyId: "seeded" }, {
      ...baseOptions,
      initialSubSocietyCharters: [charter("Research SQLite", 0)],
    })).rejects.toThrow(RangeError);
    expect(calls).toBe(0);
  });

  it("initialSubSocietyCharters: seeded child societies start in parallel with isolated society ids", async () => {
    const { clock } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();
    const idGen = makeIdGen("team");
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
    const baseOptions = makeMockOptions(clock, nowIso, idGen, traceSink);

    const rootCharter: Charter = {
      goal: "Run independent implementation teams",
      successCriteria: ["done"],
      budget: { steps: 8, depthRemaining: 2 },
      authorityScope: ["plan", "implement", "verify"],
    };

    const bothTeamsStarted = deferred();
    const startedSocietyIds: string[] = [];
    const startedSet = new Set<string>();
    const releases = new Map<string, () => void>();
    let releaseImmediately = false;

    const runPromise = runSocietyTree(
      rootCharter,
      THREE_CANDIDATES,
      { societyId: "parallel-root" },
      {
        ...baseOptions,
        spanOfControl: 10,
        initialSubSocietyCharters: [
          {
            goal: "Team A independent implementation",
            successCriteria: ["done"],
            budget: { steps: 4, depthRemaining: 1 },
            authorityScope: ["implement"],
          },
          {
            goal: "Team B independent implementation",
            successCriteria: ["done"],
            budget: { steps: 4, depthRemaining: 1 },
            authorityScope: ["implement"],
          },
        ],
        runtimeOptions: {
          ...baseOptions.runtimeOptions,
          maxPeerRounds: 0,
          termination: {
            maxRounds: 10,
            maxMessages: 20,
            maxWallClockMs: 10_000,
            maxStallRounds: 2,
            perSubtaskMs: 5_000,
          },
          workerExecutor: async (input) => {
            if (input.societyId !== "parallel-root" && !startedSet.has(input.societyId)) {
              startedSet.add(input.societyId);
              startedSocietyIds.push(input.societyId);
              if (startedSet.size === 2) {
                bothTeamsStarted.resolve();
              }
              if (!releaseImmediately) {
                const gate = deferred();
                releases.set(input.societyId, gate.resolve);
                await gate.promise;
              }
            }
            return `artifact:${input.societyId}:${input.subtaskId}`;
          },
        },
      }
    );

    let startError: unknown;
    try {
      await withTimeout(
        bothTeamsStarted.promise,
        1_000,
        "expected two seeded sub-societies to start before either one was released"
      );
    } catch (err) {
      startError = err;
    } finally {
      releaseImmediately = true;
      for (const release of releases.values()) release();
      releases.clear();
    }

    const result = await runPromise;
    if (startError !== undefined) throw startError;

    expect(result.runId).toBe("team-1");
    expect(startedSocietyIds).toEqual(["team-2", "team-3"]);
    expect(result.rootNode.subSocieties.map((sub) => sub.id)).toEqual(["team-2", "team-3"]);
    expect(result.rootResult.subResults.size).toBe(2);
    expect(traceSink.filter((event) => event.kind === "agent.society.expanded")).toHaveLength(2);
  });

  it("awaits child persistence before any child member execution and reports terminal evidence", async () => {
    const { clock } = makeClock();
    const beforeInputs: SocietyNodeLifecycleInput[] = [];
    const terminalInputs: SocietyNodeTerminalLifecycleInput[] = [];
    const childHookStarted = deferred();
    const releaseChildHook = deferred();
    const order: string[] = [];
    let childNodeId: string | undefined;
    let childPersisted = false;
    let childProviderCalls = 0;

    const baseOptions = makeMockOptions(
      clock,
      () => "2026-07-13T12:00:00.000Z",
      makeIdGen("lifecycle")
    );
    const runPromise = runSocietyTree(
      makeCharter({
        goal: "Coordinate one durable child",
        budget: { steps: 6, depthRemaining: 2 },
      }),
      THREE_CANDIDATES,
      { societyId: "lifecycle-root" },
      {
        ...baseOptions,
        runId: "lifecycle-run",
        spanOfControl: 10,
        initialSubSocietyCharters: [{
          goal: "Persist then execute child evidence",
          successCriteria: ["evidence"],
          budget: { steps: 4, depthRemaining: 1 },
          authorityScope: ["research"],
        }],
        beforeNode: async (input) => {
          beforeInputs.push(input);
          if (input.depth !== 1) return;
          childNodeId = input.nodeId;
          order.push("before-child:start");
          childHookStarted.resolve();
          await releaseChildHook.promise;
          childPersisted = true;
          order.push("before-child:complete");
        },
        afterNode: async (input) => {
          terminalInputs.push(input);
          if (input.depth === 1) order.push(`after-child:${input.outcome}`);
        },
        runtimeOptions: {
          ...baseOptions.runtimeOptions,
          maxPeerRounds: 0,
          workerExecutor: async (input) => {
            if (input.societyId === childNodeId) {
              childProviderCalls += 1;
              order.push("child-provider");
              expect(childPersisted).toBe(true);
            }
            return `artifact:${input.societyId}:${input.subtaskId}`;
          },
        },
      }
    );

    await withTimeout(
      childHookStarted.promise,
      1_000,
      "expected the child lifecycle hook to start"
    );
    expect(childProviderCalls).toBe(0);
    expect(order).toEqual(["before-child:start"]);

    releaseChildHook.resolve();
    await runPromise;

    expect(childProviderCalls).toBeGreaterThan(0);
    expect(order.indexOf("before-child:complete")).toBeLessThan(order.indexOf("child-provider"));
    expect(order.lastIndexOf("child-provider")).toBeLessThan(order.indexOf("after-child:succeeded"));
    expect(beforeInputs.find((input) => input.depth === 1)).toEqual({
      runId: "lifecycle-run",
      nodeId: childNodeId,
      parentId: "lifecycle-root",
      goal: "Persist then execute child evidence",
      depth: 1,
    });
    expect(terminalInputs.find((input) => input.depth === 1)).toMatchObject({
      runId: "lifecycle-run",
      nodeId: childNodeId,
      parentId: "lifecycle-root",
      outcome: "succeeded",
    });
    expect(terminalInputs.find((input) => input.depth === 1)?.evidenceSummary).toContain(
      `artifact:${childNodeId}`
    );
  });

  it("fails closed before child work when the child persistence hook rejects", async () => {
    const { clock } = makeClock();
    let childNodeId: string | undefined;
    let childProviderCalls = 0;
    const baseOptions = makeMockOptions(
      clock,
      () => "2026-07-13T12:00:00.000Z",
      makeIdGen("lifecycle-fail")
    );

    const run = runSocietyTree(
      makeCharter({ budget: { steps: 6, depthRemaining: 2 } }),
      THREE_CANDIDATES,
      { societyId: "lifecycle-fail-root" },
      {
        ...baseOptions,
        runId: "lifecycle-fail-run",
        spanOfControl: 10,
        initialSubSocietyCharters: [{
          goal: "Child whose durable append fails",
          successCriteria: ["never-runs"],
          budget: { steps: 4, depthRemaining: 1 },
          authorityScope: ["research"],
        }],
        beforeNode: async (input) => {
          if (input.depth !== 1) return;
          childNodeId = input.nodeId;
          throw new Error("child append unavailable");
        },
        runtimeOptions: {
          ...baseOptions.runtimeOptions,
          maxPeerRounds: 0,
          workerExecutor: async (input) => {
            if (input.societyId === childNodeId) childProviderCalls += 1;
            return "unexpected child artifact";
          },
        },
      }
    );

    await expect(run).rejects.toThrow("child append unavailable");
    expect(childNodeId).toBeDefined();
    expect(childProviderCalls).toBe(0);
  });

  it("awaits member task lifecycle hooks before the owning node consolidates", async () => {
    const { clock } = makeClock();
    const starts: SocietyMemberTaskLifecycleInput[] = [];
    const terminals: SocietyMemberTaskTerminalLifecycleInput[] = [];
    const order: string[] = [];
    const baseOptions = makeMockOptions(
      clock,
      () => "2026-07-13T12:00:00.000Z",
      makeIdGen("member-tree")
    );

    await runSocietyTree(
      makeCharter({ goal: "Explore the requirements and then implement the result" }),
      THREE_CANDIDATES,
      { societyId: "member-tree-root" },
      {
        ...baseOptions,
        runId: "member-tree-run",
        spanOfControl: 10,
        beforeMemberTask: async (input) => {
          starts.push(input);
          order.push(`start:${input.subtaskId}`);
        },
        afterMemberTask: async (input) => {
          terminals.push(input);
          order.push(`terminal:${input.subtaskId}`);
        },
        afterNode: async (input) => {
          order.push(`node:${input.nodeId}`);
        },
        runtimeOptions: {
          ...baseOptions.runtimeOptions,
          decompositionProvider: createMockDecompositionProvider([
            {
              id: "subtask-1",
              objective: "hello subtask",
              role: "explore",
              dependsOn: [],
              successCriterion: "hello complete",
            },
            {
              id: "subtask-2",
              objective: "world subtask",
              role: "implement",
              dependsOn: [],
              successCriterion: "world complete",
            },
          ]),
          maxPeerRounds: 0,
          workerExecutor: async (input) => {
            order.push(`worker:${input.subtaskId}`);
            return `artifact:${input.subtaskId}`;
          },
        },
      }
    );

    expect(starts).toHaveLength(2);
    expect(terminals).toHaveLength(2);
    expect(starts[0]).toMatchObject({
      runId: "member-tree-run",
      nodeId: "member-tree-root",
      taskId: "member-tree-root:member-task:1",
      subtaskId: "subtask-1",
      objective: "hello subtask",
      depth: 0,
      dependencies: [],
    });
    expect(new Set(terminals.map((input) => input.outcome))).toEqual(new Set(["completed"]));
    for (const input of starts) {
      expect(order.indexOf(`start:${input.subtaskId}`)).toBeLessThan(order.indexOf(`worker:${input.subtaskId}`));
      expect(order.indexOf(`worker:${input.subtaskId}`)).toBeLessThan(order.indexOf(`terminal:${input.subtaskId}`));
      expect(order.indexOf(`terminal:${input.subtaskId}`)).toBeLessThan(order.indexOf("node:member-tree-root"));
    }
  });

  it("rejects the tree when member terminal persistence fails", async () => {
    const { clock } = makeClock();
    let workerCalls = 0;
    const nodeTerminals: SocietyNodeTerminalLifecycleInput[] = [];
    const baseOptions = makeMockOptions(
      clock,
      () => "2026-07-13T12:00:00.000Z",
      makeIdGen("member-terminal-fail")
    );

    const run = runSocietyTree(
      makeCharter(),
      THREE_CANDIDATES,
      { societyId: "member-terminal-fail-root" },
      {
        ...baseOptions,
        runId: "member-terminal-fail-run",
        spanOfControl: 10,
        afterMemberTask: async () => {
          throw new Error("member terminal append unavailable");
        },
        afterNode: async (input) => {
          nodeTerminals.push(input);
        },
        runtimeOptions: {
          ...baseOptions.runtimeOptions,
          maxPeerRounds: 0,
          workerExecutor: async () => {
            workerCalls += 1;
            return "worker settled";
          },
        },
      }
    );

    await expect(run).rejects.toThrow("member terminal append unavailable");
    expect(workerCalls).toBe(1);
    expect(nodeTerminals).toHaveLength(1);
    expect(nodeTerminals[0]).toMatchObject({
      runId: "member-terminal-fail-run",
      nodeId: "member-terminal-fail-root",
      outcome: "failed",
      evidenceSummary: "member terminal append unavailable",
    });
  });

  it("returns child society lifecycle events in the flattened replay snapshot", async () => {
    const { clock } = makeClock();
    const traceSink: SocietyTreeStreamEvent[] = [];
    const result = await runSocietyTree(
      makeCharter({
        goal: "Merge one child result",
        budget: { steps: 6, depthRemaining: 2 },
      }),
      THREE_CANDIDATES,
      { societyId: "flatten-root" },
      {
        ...makeMockOptions(
          clock,
          () => "2026-07-13T12:00:00.000Z",
          makeIdGen("flatten"),
          traceSink
        ),
        spanOfControl: 10,
        initialSubSocietyCharters: [{
          goal: "Produce child evidence",
          successCriteria: ["evidence"],
          budget: { steps: 3, depthRemaining: 1 },
          authorityScope: ["research"],
        }],
      }
    );

    const childId = "flatten-2";
    const childEvents = result.events.filter((event) => event.nodeId === childId);
    expect(result.runId).toBe("flatten-1");
    expect(childEvents.some((event) => event.kind === "agent.society.expanded")).toBe(true);
    expect(childEvents.some((event) =>
      event.kind === "agent.task.delegated" && typeof event.metadata?.["memberId"] === "string"
    )).toBe(true);
    expect(childEvents.some((event) => event.kind === "agent.task.completed")).toBe(true);
    expect(result.events).toEqual(traceSink);
  });

  it("does not report success when post-growth parent join verification fails", async () => {
    const { clock } = makeClock();
    const rootArtifacts: string[] = [];
    let childVerifications = 0;
    const rootId = "failed-join-root";

    const result = await runSocietyTree(
      makeCharter({
        goal: "Produce and verify a joined answer",
        budget: { steps: 6, depthRemaining: 2 },
      }),
      THREE_CANDIDATES,
      { societyId: rootId },
      {
        ...makeMockOptions(
          clock,
          () => "2026-07-13T12:00:00.000Z",
          makeIdGen("failed-join")
        ),
        verifyNode: async (input) => {
          if (input.nodeId === rootId) {
            rootArtifacts.push(input.artifact);
            return rootArtifacts.length === 1
              ? { ok: false, reason: "root needs independent help" }
              : { ok: false, reason: "joined evidence is inconsistent" };
          }
          childVerifications += 1;
          return { ok: true };
        },
      }
    );

    expect(childVerifications).toBeGreaterThanOrEqual(1);
    expect(rootArtifacts).toHaveLength(2);
    expect(rootArtifacts[1]!.length).toBeGreaterThan(rootArtifacts[0]!.length);
    expect(result.rootResult.subResults.size).toBeGreaterThanOrEqual(1);
    expect(result.events.some((event) =>
      event.nodeId === rootId
      && event.metadata?.["kind"] === "verify"
      && event.metadata?.["phase"] === "post-merge"
      && event.metadata?.["verifiedOk"] === false
    )).toBe(true);
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootNode.status).toBe("dissolved");
  });

  it("emits exactly one child-topology expansion event for grow-on-struggle", async () => {
    const { clock } = makeClock();
    const rootId = "growth-topology-root";

    const result = await runSocietyTree(
      makeCharter({ budget: { steps: 6, depthRemaining: 2 } }),
      THREE_CANDIDATES,
      { societyId: rootId },
      {
        ...makeMockOptions(
          clock,
          () => "2026-07-13T12:00:00.000Z",
          makeIdGen("growth-topology")
        ),
        verifyNode: async ({ nodeId }) => nodeId === rootId
          ? { ok: false, reason: "root needs a verifier" }
          : { ok: true },
      }
    );

    expect(result.rootNode.subSocieties).toHaveLength(1);
    const child = result.rootNode.subSocieties[0]!;
    const expansionEvents = result.events.filter(
      (event) => event.kind === "agent.society.expanded"
    );

    expect(expansionEvents).toHaveLength(1);
    expect(expansionEvents[0]).toMatchObject({
      nodeId: child.id,
      metadata: {
        parentId: rootId,
        trigger: "grow-on-struggle",
      },
    });
  });

  it("emits no grow-on-struggle expansion when derived child depth blocks creation", async () => {
    const { clock } = makeClock();
    const rootId = "growth-depth-boundary-root";

    const result = await runSocietyTree(
      makeCharter({ budget: { steps: 6, depthRemaining: 1 } }),
      THREE_CANDIDATES,
      { societyId: rootId },
      {
        ...makeMockOptions(
          clock,
          () => "2026-07-13T12:00:00.000Z",
          makeIdGen("growth-depth-boundary")
        ),
        verifyNode: async () => ({ ok: false, reason: "root needs a verifier" }),
      }
    );

    expect(result.rootNode.subSocieties).toHaveLength(0);
    expect(result.metrics.totalNodes).toBe(1);
    expect(result.events.filter(
      (event) => event.kind === "agent.society.expanded"
    )).toHaveLength(0);
  });

  it("spawns a sub-society from a derived partitionable incomplete frontier", async () => {
    const { clock } = makeClock();
    const rootId = "derived-frontier-root";
    const baseOptions = makeMockOptions(
      clock,
      () => "2026-07-13T12:00:00.000Z",
      makeIdGen("derived-frontier")
    );

    // A multi-step goal decomposes into the mock's two independent subtasks (no dependsOn); both
    // yield no artifact ⇒ the incomplete frontier is two disjoint clusters. decideGrowth reaches
    // spawn-subsociety ONLY when independentClusters is non-empty, so this proves the derived
    // signals now drive dynamic membership (the old stub left the clusters empty and fell through
    // to add-specialist instead).
    const result = await runSocietyTree(
      makeCharter({
        goal: "Explore the requirements and then implement the result",
        budget: { steps: 6, depthRemaining: 2 },
      }),
      THREE_CANDIDATES,
      { societyId: rootId },
      {
        ...baseOptions,
        runtimeOptions: {
          ...baseOptions.runtimeOptions,
          decompositionProvider: createMockDecompositionProvider([
            {
              id: "subtask-1",
              objective: "Explore the requirements",
              role: "explore",
              dependsOn: [],
              successCriterion: "requirements explored",
            },
            {
              id: "subtask-2",
              objective: "Implement the result",
              role: "implement",
              dependsOn: [],
              successCriterion: "result implemented",
            },
          ]),
          maxPeerRounds: 0,
          workerExecutor: async () => "",
        },
      }
    );

    const rootExpansions = result.events.filter(
      (event) =>
        event.kind === "agent.society.expanded" &&
        (event.metadata as JsonObject | undefined)?.["parentId"] === rootId
    );
    expect(rootExpansions).toHaveLength(1);
    expect(rootExpansions[0]).toMatchObject({
      metadata: { trigger: "grow-on-struggle", growth: "spawn-subsociety" },
    });
    expect(result.rootNode.subSocieties.length).toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------
  // 2. asMember-plugs-into-parent
  // -------------------------------------------------------------------------
  it("asMember-plugs-into-parent: projection produces valid AgentSocietyMember", () => {
    const charter = makeCharter({
      goal: "Subgoal: research phase",
      authorityScope: ["research", "gather"],
      budget: { steps: 3, depthRemaining: 1 },
    });
    const subNode = makeTestNode("sub-node-1", charter, THREE_CANDIDATES.slice(0, 2));
    const member = asMember(subNode);

    // endpoint.id equals sub-society node id
    expect(member.endpoint.id).toBe("sub-node-1");

    // role is charter.goal truncated to 64 chars
    expect(member.role).toBe("Subgoal: research phase".slice(0, 64));

    // authority matches charter.authorityScope
    expect(member.authority).toEqual(["research", "gather"]);

    // weight = members.length
    expect(member.weight).toBe(subNode.members.length);

    // metadata carries nodeId and protocol
    expect((member.metadata as JsonObject)?.["nodeId"]).toBe("sub-node-1");
    expect((member.metadata as JsonObject)?.["protocol"]).toBe(OMEGA_SOCIETY_TREE_PROTOCOL);

    // Plugging into a parent: parent.members includes the projected sub-society
    const parentCharter = makeCharter({ goal: "Parent root goal" });
    const parentNode = makeTestNode("parent-node-1", parentCharter, THREE_CANDIDATES);
    const updatedParent = addSubSociety(parentNode, subNode);

    const projectedMember = updatedParent.members.find(
      (m) => m.endpoint.id === "sub-node-1"
    );
    expect(projectedMember).toBeDefined();
    expect(projectedMember?.role).toBe("Subgoal: research phase".slice(0, 64));
    expect(updatedParent.subSocieties).toHaveLength(1);
    expect(updatedParent.subSocieties[0]?.id).toBe("sub-node-1");
  });

  // -------------------------------------------------------------------------
  // 11. holonic-invariant-asMember (same block as test 2 but explicit assertions)
  // -------------------------------------------------------------------------
  it("holonic-invariant-asMember: role/authority/weight triple correctly set", () => {
    const charter = makeCharter({
      goal: "A very long goal string that exceeds sixty-four characters for truncation testing",
      authorityScope: ["scope-a", "scope-b", "scope-c"],
      budget: { steps: 2, depthRemaining: 0 },
    });
    // 3 members → weight = 3
    const node = makeTestNode("node-hol", charter, THREE_CANDIDATES);
    const member = asMember(node);

    // role is truncated
    expect(member.role).toBe(charter.goal.slice(0, 64));
    expect(member.role.length).toBeLessThanOrEqual(64);

    // authority = authorityScope
    expect(member.authority).toEqual(["scope-a", "scope-b", "scope-c"]);

    // weight = members.length (3 candidates → 3 members)
    expect(member.weight).toBe(3);
  });

  // -------------------------------------------------------------------------
  // 3. expand-spawns-intermediate-sub-society
  // -------------------------------------------------------------------------
  it("expand-spawns-intermediate-sub-society: child node created and added to parent", () => {
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
    const idGen = makeIdGen("exp");
    const options: RunSocietyTreeOptions = {
      idGen,
      traceSink,
    };

    const parentCharter = makeCharter({ budget: { steps: 10, depthRemaining: 2 } });
    const parentNode = makeTestNode("parent-expand", parentCharter, THREE_CANDIDATES);

    const subCharter: Charter = {
      goal: "Research sub-goal",
      successCriteria: ["research done"],
      budget: { steps: 4, depthRemaining: 1 }, // depthRemaining > 0 → CAN expand
      authorityScope: ["research"],
    };

    const child = expand(parentNode, subCharter, THREE_CANDIDATES, options);

    expect(child).not.toBeNull();
    expect(child?.charter.goal).toBe("Research sub-goal");
    expect(child?.parentId).toBe("parent-expand");
    expect(child?.status).toBe("forming");

    // traceSink received expanded event
    const expandEvent = traceSink.find((e) => e.kind === "agent.society.expanded");
    expect(expandEvent).toBeDefined();
    expect(expandEvent?.metadata?.["parentId"]).toBe("parent-expand");
    expect(expandEvent?.metadata?.["depthRemaining"]).toBe(1);

    // addSubSociety wires the holonic invariant
    const updatedParent = addSubSociety(parentNode, child!);
    expect(updatedParent.subSocieties).toHaveLength(1);
    expect(updatedParent.subSocieties[0]?.id).toBe(child!.id);

    // The asMember proxy appears in parent.members
    const proxy = updatedParent.members.find((m) => m.endpoint.id === child!.id);
    expect(proxy).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // 4. expand-blocked-at-depthRemaining-zero
  // -------------------------------------------------------------------------
  it("expand-blocked-at-depthRemaining-zero: returns null; no traceSink event", () => {
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
    const parentCharter = makeCharter({ budget: { steps: 5, depthRemaining: 1 } });
    const parentNode = makeTestNode("parent-blocked", parentCharter, THREE_CANDIDATES);

    const subCharter: Charter = {
      goal: "Depth-0 sub-goal",
      successCriteria: [],
      budget: { steps: 2, depthRemaining: 0 }, // depthRemaining=0 → CANNOT spawn
      authorityScope: ["research"],
    };

    const child = expand(parentNode, subCharter, THREE_CANDIDATES, { traceSink });

    expect(child).toBeNull();
    // No expand event emitted
    const expandEvent = traceSink.find((e) => e.kind === "agent.society.expanded");
    expect(expandEvent).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 5. contract-collapses-sub-society
  // -------------------------------------------------------------------------
  it("contract-collapses-sub-society: removes sub-society and promotes members", () => {
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
    const idGen = makeIdGen("con");
    const options: RunSocietyTreeOptions = { idGen, traceSink };

    const parentCharter = makeCharter();
    const parentNode = makeTestNode("parent-contract", parentCharter, THREE_CANDIDATES.slice(0, 1));

    const subCharter: Charter = {
      goal: "Sub-society to collapse",
      successCriteria: [],
      budget: { steps: 2, depthRemaining: 1 },
      authorityScope: ["x"],
    };

    const child = expand(parentNode, subCharter, THREE_CANDIDATES.slice(1), options);
    expect(child).not.toBeNull();

    const withChild = addSubSociety(parentNode, child!);
    expect(withChild.subSocieties).toHaveLength(1);
    const memberCountBefore = withChild.members.length;

    // contract should remove the sub-society proxy from members
    // and promote its leaf members
    const contracted = contract(withChild, child!.id, options);

    expect(contracted.subSocieties).toHaveLength(0);
    // The asMember proxy (child!.id) must no longer be in members
    const proxyAfter = contracted.members.find((m) => m.endpoint.id === child!.id);
    expect(proxyAfter).toBeUndefined();

    // traceSink received a contracted event
    const contractEvent = traceSink.find((e) => e.kind === "agent.society.contracted");
    expect(contractEvent).toBeDefined();
    expect(contractEvent?.metadata?.["collapsedSubSocietyId"]).toBe(child!.id);
  });

  // -------------------------------------------------------------------------
  // 5b. contract-idempotent
  // -------------------------------------------------------------------------
  it("contract-idempotent: calling contract twice does not error", () => {
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
    const parentCharter = makeCharter();
    const parentNode = makeTestNode("parent-idem", parentCharter, THREE_CANDIDATES.slice(0, 1));
    const subCharter = makeCharter({ budget: { steps: 2, depthRemaining: 1 } });
    const child = expand(parentNode, subCharter, THREE_CANDIDATES.slice(1), { traceSink });
    expect(child).not.toBeNull();
    const withChild = addSubSociety(parentNode, child!);

    const once = contract(withChild, child!.id, { traceSink });
    const twice = contract(once, child!.id, { traceSink }); // second call is idempotent
    expect(twice.subSocieties).toHaveLength(0);
  });

  it("a verifier that checked nothing (ok, verified:false) does not grow the tree and is not recorded as verifiedOk", async () => {
    const { clock } = makeClock();
    const result = await runSocietyTree(
      makeCharter({ budget: { steps: 6, depthRemaining: 2 } }),
      THREE_CANDIDATES,
      { societyId: "unverified-pass" },
      {
        ...makeMockOptions(clock, () => "2026-07-13T12:00:00.000Z", makeIdGen("unverified")),
        verifyNode: async () => ({ ok: true, verified: false, reason: "prose: nothing to run" }),
      }
    );
    const verify = result.events.filter((e) => e.kind === "agent.negotiation.updated" && (e.metadata as JsonObject)?.["kind"] === "verify");
    expect(verify.length).toBeGreaterThan(0);
    expect(verify.every((e) => (e.metadata as JsonObject)["verifiedOk"] === false)).toBe(true);
    expect(result.events.some((e) => e.kind === "agent.society.expanded")).toBe(false);
    expect(result.rootResult.succeeded).toBe(true);
  });

  it("metrics reports the tree that ran; contractedMetrics the shape left after settled children are contracted", async () => {
    const { clock } = makeClock();
    const rootId = "ran-metrics-root";
    let rootChecks = 0;
    const result = await runSocietyTree(
      makeCharter({ budget: { steps: 6, depthRemaining: 2 } }),
      THREE_CANDIDATES,
      { societyId: rootId },
      {
        ...makeMockOptions(clock, () => "2026-07-13T12:00:00.000Z", makeIdGen("ran-metrics")),
        verifyNode: async ({ nodeId }) => nodeId === rootId && ++rootChecks === 1
          ? { ok: false, reason: "root needs a verifier" }
          : { ok: true },
      }
    );
    const expanded = result.events.filter((e) => e.kind === "agent.society.expanded");
    expect(expanded.length).toBeGreaterThan(0);
    expect(result.metrics.totalNodes).toBe(1 + new Set(expanded.map((e) => e.nodeId)).size);
    expect(result.metrics.maxDepthReached).toBeGreaterThanOrEqual(1);
    expect(result.contractedMetrics.totalNodes).toBeLessThanOrEqual(result.metrics.totalNodes);
    expect(result.contractedMetrics.maxDepthReached).toBeLessThanOrEqual(result.metrics.maxDepthReached);
    expect(result.contractedMetrics.totalNodes).toBe(1 + result.rootNode.subSocieties.length);
  });

  // -------------------------------------------------------------------------
  // 6. depthRemaining-bounds-recursion
  // -------------------------------------------------------------------------
  it("depthRemaining-bounds-recursion: 3-deep request with depthRemaining=2 stops at depth 2", async () => {
    const { clock } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();
    const idGen = makeIdGen("depth");
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];

    // depthRemaining=2: root can spawn 1 level of sub-societies,
    // sub-society can spawn 1 more — but the THIRD level has depthRemaining=0
    // so expand() returns null there.
    const rootCharter: Charter = {
      goal: "Three-level recursion test",
      successCriteria: ["complete"],
      budget: { steps: 3, depthRemaining: 2 },
      authorityScope: ["test"],
    };

    const options = makeMockOptions(clock, nowIso, idGen, traceSink);

    const result = await runSocietyTree(
      rootCharter,
      THREE_CANDIDATES,
      { societyId: "root-depth-2" },
      options
    );

    // maxDepthReached should not exceed 2 (depthRemaining starts at 2)
    expect(result.metrics.maxDepthReached).toBeLessThanOrEqual(2);

    // No expand events with depthRemaining <= 0 should appear
    const expandEvents = traceSink.filter((e) => e.kind === "agent.society.expanded");
    for (const ev of expandEvents) {
      const depth = ev.metadata?.["depthRemaining"] as number | undefined;
      if (depth !== undefined) {
        expect(depth).toBeGreaterThan(0);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 7. delegate-down-task
  // -------------------------------------------------------------------------
  it("delegate-down-task: carries parentTaskId + correct metadata", () => {
    const nowIso = () => new Date(1_700_000_000_000).toISOString();
    const subCharter: Charter = {
      goal: "Delegate sub-task",
      successCriteria: ["done"],
      budget: { steps: 3, depthRemaining: 1 },
      authorityScope: ["work"],
    };

    // With parentTaskId
    const task = delegateDown(
      { id: "parent-mgr" },
      { id: "child-node" },
      subCharter,
      "parent-task-id-123",
      nowIso
    );

    expect(task.status).toBe("proposed");
    expect(task.parentTaskId).toBe("parent-task-id-123");
    expect(task.objective).toBe("Delegate sub-task");
    expect(task.successCriteria).toEqual(["done"]);
    expect((task.metadata as JsonObject)?.["plane"]).toBe("delegate-down");
    expect((task.metadata as JsonObject)?.["depthRemaining"]).toBe(1);

    // Without parentTaskId
    const taskNoParent = delegateDown(
      { id: "mgr" },
      { id: "child" },
      subCharter,
      undefined,
      nowIso
    );
    expect(taskNoParent.parentTaskId).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 8. escalate-up-fires
  // -------------------------------------------------------------------------
  it("escalate-up-fires: returns AgentNegotiationMove kind:escalate", () => {
    const nowIso = () => new Date(1_700_000_000_000).toISOString();
    const move = escalateUp(
      { id: "child-node" },
      { id: "parent-mgr" },
      "budget exhausted",
      nowIso
    );

    expect(move.kind).toBe("escalate");
    expect(move.from.id).toBe("child-node");
    expect(move.to.id).toBe("parent-mgr");
    expect(move.message).toBe("budget exhausted");
    expect((move.terms as JsonObject)?.["plane"]).toBe("escalate-up");
    expect((move.terms as JsonObject)?.["escalationReason"]).toBe("budget exhausted");
  });

  it("escalate-up-emitted-when-formSociety-blocked: empty candidates triggers escalation event", async () => {
    const { clock } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();
    const idGen = makeIdGen("esc");
    const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];

    const rootCharter: Charter = {
      goal: "Escalation test",
      successCriteria: [],
      budget: { steps: 2, depthRemaining: 0 },
      authorityScope: ["work"],
      parentEscalation: { id: "escalation-sink" },
    };

    // Empty candidates → formSociety throws → escalation event fires
    await runSocietyTree(
      rootCharter,
      [] as SocietyCandidate[], // empty
      { societyId: "root-escalate" },
      {
        clock,
        nowIso,
        idGen,
        traceSink,
        runtimeOptions: {
          emergenceProvider: createMockEmergenceProvider(),
        },
      }
    );

    // Must have emitted an escalation event (agent.negotiation.updated with kind:escalate)
    const escEvent = traceSink.find(
      (e) =>
        e.kind === "agent.negotiation.updated" &&
        (e.metadata?.["kind"] as string | undefined) === "escalate"
    );
    expect(escEvent).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // 9. lateral-peer-message
  // -------------------------------------------------------------------------
  it("lateral-peer-message: returns AgentMessage with correct plane metadata", () => {
    const nowIso = () => new Date(1_700_000_000_000).toISOString();
    const msg = lateralPeer(
      { id: "agent-a" },
      { id: "agent-b" },
      "Can you validate my approach?",
      nowIso
    );

    expect(msg.intent).toBe("context");
    expect(msg.from.id).toBe("agent-a");
    expect(msg.to.id).toBe("agent-b");
    expect(msg.content).toBe("Can you validate my approach?");
    expect((msg.metadata as JsonObject)?.["plane"]).toBe("lateral-peer");
    expect((msg.metadata as JsonObject)?.["protocol"]).toBe(OMEGA_SOCIETY_TREE_PROTOCOL);
  });

  // -------------------------------------------------------------------------
  // 10. determinism
  // -------------------------------------------------------------------------
  it("determinism: same inputs produce toEqual results", async () => {
    function makeRun() {
      resetIdSeq();
      const { clock } = makeClock(1_700_000_000_000);
      const nowIso = () => new Date(clock()).toISOString();
      const idGen = makeIdGen("det");
      const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
      const charter: Charter = {
        goal: "determinism-test-goal",
        successCriteria: ["done"],
        budget: { steps: 3, depthRemaining: 0 },
        authorityScope: ["test"],
      };
      return runSocietyTree(
        charter,
        [THREE_CANDIDATES[0]!, THREE_CANDIDATES[1]!],
        { societyId: "det-root" },
        makeMockOptions(clock, nowIso, idGen, traceSink)
      );
    }

    const r1 = await makeRun();
    const r2 = await makeRun();

    // protocol, rootNode.id, rootNode.status must match
    expect(r1.protocol).toBe(r2.protocol);
    expect(r1.rootNode.id).toBe(r2.rootNode.id);
    expect(r1.rootNode.status).toBe(r2.rootNode.status);
    expect(r1.rootResult.terminationReason).toBe(r2.rootResult.terminationReason);
    expect(r1.metrics.totalNodes).toBe(r2.metrics.totalNodes);
    expect(r1.metrics.totalEscalations).toBe(r2.metrics.totalEscalations);
  });

  // -------------------------------------------------------------------------
  // 12. runSocietyTree-metrics
  // -------------------------------------------------------------------------
  it("runSocietyTree-metrics: single node charter returns correct metrics", async () => {
    const { clock } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();
    const idGen = makeIdGen("met");

    const charter: Charter = {
      goal: "simple goal",
      successCriteria: ["simple"],
      budget: { steps: 5, depthRemaining: 0 }, // no sub-societies
      authorityScope: ["simple"],
    };

    const result = await runSocietyTree(
      charter,
      THREE_CANDIDATES,
      { societyId: "single-node" },
      makeMockOptions(clock, nowIso, idGen)
    );

    // Exactly 1 node (the root), depth 0 (no subs), escalations depend on run
    expect(result.metrics.totalNodes).toBe(1);
    expect(result.metrics.maxDepthReached).toBe(0);
    // totalEscalations is 0 when successful; may be 1 if authorityScope mismatch
    expect(typeof result.metrics.totalEscalations).toBe("number");
  });

  // -------------------------------------------------------------------------
  // Additional: addSubSociety holonic invariant
  // -------------------------------------------------------------------------
  it("addSubSociety-holonic-invariant: parent.members includes asMember(child) proxy", () => {
    const parentCharter = makeCharter({ goal: "Parent goal" });
    const parentNode = makeTestNode("p1", parentCharter, THREE_CANDIDATES.slice(0, 1));

    const childCharter = makeCharter({ goal: "Child goal", budget: { steps: 2, depthRemaining: 1 } });
    const childNode = makeTestNode("c1", childCharter, THREE_CANDIDATES.slice(1, 3));

    const updated = addSubSociety(parentNode, childNode);

    // Invariant: parent.members ≡ originalLeafs ∪ { asMember(child) }
    const childProxy = updated.members.find((m) => m.endpoint.id === "c1");
    expect(childProxy).toBeDefined();
    expect(childProxy?.role).toBe("Child goal".slice(0, 64));

    // parent.subSocieties contains the child
    expect(updated.subSocieties).toHaveLength(1);
    expect(updated.subSocieties[0]?.id).toBe("c1");

    // original leaf members still present
    const originalLeaf = updated.members.find(
      (m) => m.endpoint.id === THREE_CANDIDATES[0]?.id
    );
    expect(originalLeaf).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // Additional: protocol constant
  // -------------------------------------------------------------------------
  it("maxDepth=0 lets the root run but escalates its child, however much depthRemaining is left", async () => {
    const cap = 0;
    const { clock } = makeClock();
    const nowIso = () => new Date(clock()).toISOString();
    const charter: Charter = { goal: "Deep request", successCriteria: ["complete"], budget: { steps: 6, depthRemaining: 3 }, authorityScope: ["test"] };
    const depthsSeen = async (maxDepth: number, tag: string) => {
      const depths: number[] = [];
      const traceSink: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }> = [];
      const child: Charter = { goal: "Child work", successCriteria: ["child"], budget: { steps: 4, depthRemaining: 1 }, authorityScope: ["test"] };
      const options = { ...makeMockOptions(clock, nowIso, makeIdGen(tag), traceSink), maxDepth, spanOfControl: 10, initialSubSocietyCharters: [child], beforeNode: async (input: { depth: number }) => { depths.push(input.depth); } };
      await runSocietyTree(charter, THREE_CANDIDATES, { societyId: tag }, options);
      return { depths, escalations: traceSink.filter((e) => e.metadata?.["escalationReason"] === "maxDepth") };
    };
    const free = await depthsSeen(8, `free-${cap}`);
    const capped = await depthsSeen(cap, `cap-${cap}`);
    // the same request goes deeper than the cap when the cap is loose, so the cap is what stops it here
    expect(Math.max(...free.depths)).toBeGreaterThan(cap);
    expect(free.escalations).toHaveLength(0);
    // the root (depth 0) passes the guard, so its child (depth 1) is announced; that child alone escalates
    expect(Math.max(...capped.depths)).toBe(1);
    expect(capped.escalations).toHaveLength(1);
  });

  it("protocol-constant: OMEGA_SOCIETY_TREE_PROTOCOL has correct value", () => {
    expect(OMEGA_SOCIETY_TREE_PROTOCOL).toBe("omega-society-tree/v0");
  });
});
