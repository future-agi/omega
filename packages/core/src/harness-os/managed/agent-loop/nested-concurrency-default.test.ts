/**
 * The society fan-out is a SWARM by default, or it is a queue whose receipt says "parallel".
 *
 * `delegate_to_society` runs each member as its own nested drive through the executor's bounded
 * nested runtime. Fan-out admission could decide `parallel: true` with four children and the nested
 * cap would still admit one lane at a time afterwards — members executed strictly serially while
 * every receipt above them described parallel specialists. The cap was 1 by default, and the managed
 * daemon shipped a permanent startup warning about its own default.
 *
 * The default is now 4 and the hard ceiling 32, both single-sourced from `fan-out-limits.ts` (the
 * one contract the TUI, managed loop, and os-daemon env all derive from). These tests pin every
 * half of that, through the executor's REAL nested path rather than a re-created scheduler:
 *   1. an executor built with NO concurrency option hands `buildTools` a nested runtime whose proven
 *      capability is a bounded swarm, and an explicit `1` still downgrades it;
 *   2. the raised ceiling is real both ways: 32 is accepted and PROVEN to the tools, 33 is refused
 *      at construction — the ceiling is a bound, not a suggestion;
 *   3. six members dispatched under a cap of 8 genuinely OVERLAP — wider than the old ceiling of 4
 *      could ever admit; and
 *   4. nested fan-out draws from the SAME task-wide model-call budget as the root — a wider swarm
 *      cannot spend past the task's quota, it can only arrive at it sooner.
 *
 * Timing is never asserted. Overlap is proven by a barrier in the provider: each member reports entry
 * and then waits for all of them to have entered. A serial (or narrower-capped) scheduler cannot get
 * the last member into that body, so a regression fails by timeout instead of passing on a lucky
 * interleaving.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { createAgentLoopExecutor } from "./executor.js";
import type { ManagedNestedAgentRuntime } from "./nested-runtime.js";
import type { MemoryEvent, ModelProvider, ModelRequest } from "../../../index.js";

const scratchDirs: string[] = [];
const MEMBER_IDS = ["member-a", "member-b", "member-c"] as const;
const WIDE_MEMBER_IDS = ["wide-a", "wide-b", "wide-c", "wide-d", "wide-e", "wide-f"] as const;

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** True for a nested member's own model call; the root drive's call must never block. */
function memberIdOf(request: ModelRequest, ids: readonly string[] = MEMBER_IDS): string | undefined {
  return ids.find((id) => request.agent.id.includes(id));
}

function plainProvider(): ModelProvider {
  return {
    id: "managed-nested-concurrency-fixture",
    supports: ["text"],
    async generate() {
      return { content: "fixture completed", usage: { inputTokens: 3, outputTokens: 2 } };
    }
  };
}

/**
 * Drive one managed task to completion and return the nested runtime the executor handed its tools,
 * which is the exact object `delegate_to_society` dispatches members through.
 */
async function nestedRuntimeForDrive(
  provider: ModelProvider,
  options: { readonly maxConcurrentNestedRuns?: number; readonly maxTurns?: number } = {}
): Promise<ManagedNestedAgentRuntime> {
  let captured: ManagedNestedAgentRuntime | undefined;
  const executor = createAgentLoopExecutor({
    provider,
    ...(options.maxConcurrentNestedRuns !== undefined
      ? { maxConcurrentNestedRuns: options.maxConcurrentNestedRuns }
      : {}),
    ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
    buildTools: (_p, _spec, _context, nestedRuntime) => {
      captured = nestedRuntime;
      return [];
    }
  });

  const outcome = await executor.executeTask(await agentGoalContext());
  expect(outcome.kind).toBe("completed");
  if (captured === undefined) throw new Error("buildTools was never handed a nested runtime");
  return captured;
}

function memberRun(runtime: ManagedNestedAgentRuntime, agentId: string, sessionId: string) {
  return runtime.run({
    agentId,
    name: agentId,
    instructions: "Read only. Report what the tool returned.",
    input: "Do this lane's read.",
    toolNames: [],
    sessionId
  });
}

describe("managed nested-run concurrency default", () => {
  it("gives an unconfigured executor a bounded PARALLEL nested runtime, not a single lane", async () => {
    const runtime = await nestedRuntimeForDrive(plainProvider());

    expect(runtime.capabilities).toMatchObject({
      protocol: "omega-managed-nested-runtime-capabilities/v0",
      scheduling: "bounded",
      activeAbortPolicy: "quarantine"
    });
    expect(runtime.capabilities!.maxConcurrentRuns).toBeGreaterThan(1);
    expect(runtime.capabilities!.maxConcurrentRuns).toBe(4);
  });

  it("still honours an explicit serial downgrade for a route that cannot take concurrent calls", async () => {
    const runtime = await nestedRuntimeForDrive(plainProvider(), { maxConcurrentNestedRuns: 1 });

    expect(runtime.capabilities!.maxConcurrentRuns).toBe(1);
  });

  it("accepts the full raised ceiling of 32 and proves exactly that width to the tools", async () => {
    const runtime = await nestedRuntimeForDrive(plainProvider(), { maxConcurrentNestedRuns: 32 });

    // The capability the tools read is the width the scheduler runs — the receipt cannot drift
    // from the mechanism it describes.
    expect(runtime.capabilities!.maxConcurrentRuns).toBe(32);
  });

  it("refuses a cap above the ceiling at construction — never a silent clamp", async () => {
    await expect(nestedRuntimeForDrive(plainProvider(), { maxConcurrentNestedRuns: 33 }))
      .rejects.toThrowError(/maxConcurrentNestedRuns must be at most 32/u);
  });

  it("runs three members with overlapping model calls under the default cap", async () => {
    const entered: string[] = [];
    let releaseAll!: () => void;
    const allEntered = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const barrierProvider: ModelProvider = {
      id: "managed-nested-concurrency-barrier",
      supports: ["text"],
      async generate(request) {
        const member = memberIdOf(request);
        if (member === undefined) return { content: "fixture completed", usage: { inputTokens: 3, outputTokens: 2 } };
        if (!entered.includes(member)) entered.push(member);
        // No member may leave until every member is inside one. Serial dispatch never reaches three.
        if (entered.length === MEMBER_IDS.length) releaseAll();
        await allEntered;
        return { content: `member completed: ${member}`, usage: { inputTokens: 3, outputTokens: 2 } };
      }
    };

    const runtime = await nestedRuntimeForDrive(barrierProvider);
    const outputs = await Promise.all(
      MEMBER_IDS.map((agentId) => memberRun(runtime, agentId, `nested-parallel-${agentId}`))
    );

    expect(new Set(entered)).toEqual(new Set(MEMBER_IDS));
    // Each member kept its own identity and its own answer — concurrency did not merge the lanes.
    for (const [index, agentId] of MEMBER_IDS.entries()) {
      expect(String(outputs[index]!.content)).toContain(agentId);
      expect(outputs[index]!.agentId).toContain(agentId);
    }
  });

  // The raised ceiling made physical: SIX members inside their provider calls at once — wider than
  // the old hard cap of 4 could ever admit. The barrier only releases when all six have entered, so
  // a stale cap fails this test by timeout, never by a lucky interleaving.
  it("runs six members with overlapping model calls under an explicit cap of 8", async () => {
    const entered: string[] = [];
    let releaseAll!: () => void;
    const allEntered = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const barrierProvider: ModelProvider = {
      id: "managed-nested-concurrency-wide-barrier",
      supports: ["text"],
      async generate(request) {
        const member = memberIdOf(request, WIDE_MEMBER_IDS);
        if (member === undefined) return { content: "fixture completed", usage: { inputTokens: 3, outputTokens: 2 } };
        if (!entered.includes(member)) entered.push(member);
        if (entered.length === WIDE_MEMBER_IDS.length) releaseAll();
        await allEntered;
        return { content: `member completed: ${member}`, usage: { inputTokens: 3, outputTokens: 2 } };
      }
    };

    const runtime = await nestedRuntimeForDrive(barrierProvider, { maxConcurrentNestedRuns: 8 });
    const outputs = await Promise.all(
      WIDE_MEMBER_IDS.map((agentId) => memberRun(runtime, agentId, `nested-wide-${agentId}`))
    );

    expect(new Set(entered)).toEqual(new Set(WIDE_MEMBER_IDS));
    for (const [index, agentId] of WIDE_MEMBER_IDS.entries()) {
      expect(String(outputs[index]!.content)).toContain(agentId);
      expect(outputs[index]!.agentId).toContain(agentId);
    }
  });

  // QUOTA INTERACTION: a wider fan-out is wider, not richer. Root and nested members share ONE
  // task-wide model-call budget, so the swarm can only reach the budget sooner, never spend past it.
  // Root spends 1 call; a budget of 3 admits exactly two of three members.
  //
  // The budget is `maxTurns + MANAGED_FINALIZATION_ATTEMPT_HEADROOM` — the executor must be able to
  // admit the runtime's forced finalization turn, which is the turn that writes the answer, so the gate
  // sits two calls above the turn bound. `maxTurns: 1` is therefore the input that produces the same
  // 3-call budget this test has always exercised; the quota behaviour asserted below is unchanged.
  it("draws every nested lane from the SAME task-wide model-call budget as the root", async () => {
    let generateCalls = 0;
    const countingProvider: ModelProvider = {
      id: "managed-nested-concurrency-budget",
      supports: ["text"],
      async generate() {
        generateCalls += 1;
        return { content: "fixture completed", usage: { inputTokens: 3, outputTokens: 2 } };
      }
    };

    const runtime = await nestedRuntimeForDrive(countingProvider, { maxConcurrentNestedRuns: 8, maxTurns: 1 });
    const settled = await Promise.allSettled(
      MEMBER_IDS.map((agentId) => memberRun(runtime, agentId, `nested-budget-${agentId}`))
    );

    const fulfilled = settled.filter((outcome) => outcome.status === "fulfilled");
    const rejected = settled.filter((outcome) => outcome.status === "rejected");
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain("task-wide 3-model-call limit");
    // The budget, not the swarm, had the last word: exactly three model calls ever happened.
    expect(generateCalls).toBe(3);
  });

  // The contrast that makes the overlap above mean something. At cap 1 no second member can be
  // inside its model call while the first still is.
  it("admits exactly one member at a time when the cap is explicitly 1", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const countingProvider: ModelProvider = {
      id: "managed-nested-concurrency-counter",
      supports: ["text"],
      async generate(request) {
        const member = memberIdOf(request);
        if (member === undefined) return { content: "fixture completed", usage: { inputTokens: 3, outputTokens: 2 } };
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { content: `member completed: ${member}`, usage: { inputTokens: 3, outputTokens: 2 } };
      }
    };

    const runtime = await nestedRuntimeForDrive(countingProvider, { maxConcurrentNestedRuns: 1 });
    await Promise.all(
      MEMBER_IDS.map((agentId) => memberRun(runtime, agentId, `nested-serial-${agentId}`))
    );

    expect(peakInFlight).toBe(1);
  });
});

async function agentGoalContext(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-nested-concurrency-"));
  scratchDirs.push(rootDir);
  const task = taskRecord({ kind: "agent-goal", goal: "Return the fixture answer." });
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Managed Fixture Agent",
    purpose: "Complete a hermetic managed fixture.",
    accountId: "account-fixture",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-managed-nested-concurrency",
      scope: "process",
      agentId: task.agentId
    },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" }
  });
  let memorySequence = 0;
  return {
    task,
    spec,
    workspace: {
      id: "workspace-managed-nested-concurrency",
      rootDir,
      providerId: "local-fixture",
      createdAt: "2026-07-27T00:00:00.000Z"
    },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (input: { tokenBudget?: number } | undefined) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-07-27T00:00:00.000Z",
      tokenBudget: input?.tokenBudget ?? 1024,
      tokensUsed: 0,
      items: [],
      dropped: []
    }),
    verify: async () => {
      throw new Error("unexpected verification");
    },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

function taskRecord(input: ManagedTaskRecord["input"]): ManagedTaskRecord {
  return {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: `task-nested-${input.kind}`,
    agentId: "managed-fixture-agent",
    title: "Managed fixture",
    status: "running",
    input,
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: `tree-nested-${input.kind}`,
      rootTaskId: `task-nested-${input.kind}`,
      nodeId: "root",
      kind: "root",
      depth: 0,
      dependencies: []
    },
    cursor: 0,
    approvedStepIndexes: [],
    stepResults: [],
    approvals: [],
    spend: { costUsd: 0, tokens: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}
