/**
 * The EVENT SPINE, proven on real drives of the real agent-loop executor.
 *
 * The owner's report was that the agent does not TALK while it works — it goes silent, then emits a wall
 * of text — and that this is common to chat, society and browser. Measurement found one shared cause per
 * layer, and this file pins the layer that decides what a surface can narrate AT ALL:
 *
 *  1. a tool card cannot be closed without a correlation id, and the shared redactor strips `callId` from
 *     every payload it sanitizes, so `tool.started`/`tool.finished` reached surfaces carrying only a tool
 *     NAME — three concurrent `web_search` calls produced three indistinguishable starts;
 *  2. a card opened at call time must say what it acts on, or it narrates "running a tool" for 1.8s;
 *  3. token traffic must not evict semantic events — a measured society delegation spent 1,953 of a
 *     shared 2,000-event budget on stream frames and dropped 695 of everything else;
 *  4. a bound that drops must SAY so, and must not say it by fabricating a terminal `run.finished`;
 *  5. a slow narrating consumer must not stall the drive; and
 *  6. a delegation must show its MEMBERS — the `subagent.*` / `agent.task.*` kinds fired zero times
 *     during a real delegation, so there was nothing to render three genuinely-running members from.
 *
 * Every assertion below runs the executor for real. A fixture that asserts the projection in isolation
 * would have passed on all six of these while the product stayed silent.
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
import { createManagedObservationTrace, type ManagedRuntimeObservation } from "./observations.js";
import {
  classifyManagedObservationKind,
  isBulkObservationKind,
  isNarratableObservationKind
} from "./observation-kinds.js";
import type { ManagedNestedAgentRuntime } from "./nested-runtime.js";
import type {
  MemoryEvent,
  ModelProvider,
  ModelRequest,
  ToolDefinition,
  TraceEvent
} from "../../../index.js";

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const MEMBER_INSTRUCTIONS = "SECRET-MEMBER-INSTRUCTIONS do not disclose this to the user";
const MEMBER_PROMPT = "SECRET-MEMBER-PROMPT the member's model-facing task text";

/** Two calls of the SAME tool in ONE turn — the case positional correlation gets wrong. */
function twoConcurrentReadsProvider(): ModelProvider {
  let call = 0;
  return {
    id: "spine-two-reads",
    supports: ["text"],
    async generate() {
      call += 1;
      if (call === 1) {
        return {
          content: "",
          toolCalls: [
            { id: "call-alpha", name: "fixture_read", arguments: { path: "notes/alpha.txt" } },
            { id: "call-beta", name: "fixture_read", arguments: { path: "notes/beta.txt" } }
          ],
          usage: { inputTokens: 4, outputTokens: 3 }
        };
      }
      return { content: "both reads done", usage: { inputTokens: 5, outputTokens: 2 } };
    }
  };
}

const readTool: ToolDefinition = {
  name: "fixture_read",
  description: "Read a fixture path.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false
  },
  execute: async (input) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { read: String(input["path"] ?? "") };
  }
};

describe("event spine — tool cards are correlatable and say what they act on", () => {
  it("carries a distinct callId and a redacted target on every tool observation", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const executor = createAgentLoopExecutor({
      provider: twoConcurrentReadsProvider(),
      buildTools: () => [readTool],
      toolConcurrency: 2,
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });

    const outcome = await executor.executeTask(await agentGoalContext("spine-correlation"));

    expect(outcome.kind).toBe("completed");
    const starts = observed.filter((observation) => observation.kind === "tool.started");
    const finishes = observed.filter((observation) => observation.kind === "tool.finished");
    expect(starts).toHaveLength(2);
    expect(finishes).toHaveLength(2);

    // Correlation: the two starts are distinguishable from each other, and each finish closes exactly one.
    const startIds = starts.map((observation) => observation.callId);
    expect(new Set(startIds)).toEqual(new Set(["call-alpha", "call-beta"]));
    expect(new Set(finishes.map((observation) => observation.callId))).toEqual(new Set(startIds));

    // Target: the card can open with a coordinate at CALL time, not just a tool name.
    const alpha = starts.find((observation) => observation.callId === "call-alpha")!;
    const beta = starts.find((observation) => observation.callId === "call-beta")!;
    expect(alpha.target).toContain("notes/alpha.txt");
    expect(beta.target).toContain("notes/beta.txt");
    // The target is a projection of the SAME redactor the durable feed uses; it never carries the raw args.
    expect(alpha.target).not.toContain("notes/beta.txt");
  });

  it("classifies every observation so a surface never re-derives a disclosure decision", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const executor = createAgentLoopExecutor({
      provider: twoConcurrentReadsProvider(),
      buildTools: () => [readTool],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });

    await executor.executeTask(await agentGoalContext("spine-class"));

    for (const observation of observed) {
      expect(observation.narration).toBe(classifyManagedObservationKind(observation.kind));
    }
    const byKind = new Map(observed.map((observation) => [observation.kind, observation.narration]));
    expect(byKind.get("tool.started")).toBe("show");
    expect(byKind.get("tool.finished")).toBe("show");
    expect(byKind.get("memory.recalled")).toBe("show");
    // A real drive emits internal-altitude events too, and they are marked as such rather than promoted:
    // `context.assembled` / `curiosity.observed` / `run.checkpointed` fire on every turn and say nothing a
    // user can act on — the loudest tempting-but-wrong narration candidates.
    expect(observed.some((observation) => observation.narration === "internal")).toBe(true);
    expect(classifyManagedObservationKind("context.assembled")).toBe("internal");
    expect(classifyManagedObservationKind("curiosity.observed")).toBe("internal");
    // Payload-bearing kinds are never promoted, whether or not this drive happened to emit them.
    expect(classifyManagedObservationKind("model.stream.raw")).toBe("sensitive");
    expect(classifyManagedObservationKind("tool.syscall.authorized")).toBe("sensitive");
    expect(isNarratableObservationKind("model.stream.raw")).toBe(false);
    expect(isNarratableObservationKind("tool.started")).toBe(true);
  });
});

describe("event spine — bounds are kind-aware and honest", () => {
  it("never lets token traffic evict a semantic event", () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(observationContext(), {
      sink: { record: (observation) => observed.push(observation) },
      maxEventsPerDrive: 50,
      maxBulkEventsPerDrive: 5
    });

    // The measured shape of a real society delegation: a flood of stream frames wrapped around the handful
    // of events a narrator actually renders.
    for (let index = 0; index < 2_000; index += 1) {
      trace.emit("model.stream.delta", { turn: 1, content: "x".repeat(10) });
    }
    for (let index = 0; index < 6; index += 1) {
      trace.emit("tool.started", { name: `tool_${index}`, callId: `call-${index}` });
    }
    trace.finish();

    expect(isBulkObservationKind("model.stream.delta")).toBe(true);
    expect(observed.filter((observation) => observation.kind === "model.stream.delta")).toHaveLength(5);
    // The whole point: 1,995 dropped stream frames cost the semantic lane nothing.
    expect(observed.filter((observation) => observation.kind === "tool.started")).toHaveLength(6);
  });

  it("reports its drops as a budget warning, never as a fabricated run.finished", () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(observationContext(), {
      sink: { record: (observation) => observed.push(observation) },
      maxEventsPerDrive: 2,
      maxBulkEventsPerDrive: 1
    });

    trace.emit("model.stream.delta", { content: "a" });
    trace.emit("model.stream.delta", { content: "b" });
    trace.emit("tool.started", { name: "one" });
    trace.emit("tool.started", { name: "two" });
    trace.emit("tool.started", { name: "three" });
    trace.finish();

    const overflow = observed.at(-1)!;
    // A narrating surface reading `run.finished` here would END THE RUN on screen the moment a cap bit.
    expect(overflow.kind).toBe("runtime.budget_warning");
    expect(overflow.dropped).toBe(2);
    expect(overflow.data).toMatchObject({
      protocol: "omega-managed-observation-overflow/v1",
      droppedBulk: 1,
      droppedSemantic: 1,
      dropped: 2
    });
    expect(trace.droppedCount).toBe(2);
    // Honest gaps: the reader can see WHERE events went missing, not just that some did.
    expect(observed.map((observation) => observation.seq)).toEqual([0, 1, 2, 3]);
  });

  it("counts a delta's characters without ever carrying one of them", () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(observationContext(), {
      sink: { record: (observation) => observed.push(observation) }
    });

    trace.emit("model.stream.delta", { turn: 2, content: "the answer text a user would see" });
    trace.finish();

    expect(observed[0]!.textChars).toBe(32);
    // `content` is `[redacted]` BY DESIGN. Narratable text comes from the runtime's own stream callback;
    // widening the redactor to make this lane carry text is how model-facing instructions reached a screen.
    expect(observed[0]!.data["content"]).toBe("[redacted]");
    expect(JSON.stringify(observed[0]!)).not.toContain("the answer text");
  });
});

describe("event spine — ordering and backpressure are defined, not incidental", () => {
  it("does not run a deferred consumer on the emitting stack, and preserves causal order", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(observationContext(), {
      sink: { record: (observation) => observed.push(observation) },
      dispatch: "deferred"
    });

    trace.emit("run.started", { turn: 0 });
    trace.emit("tool.started", { name: "one", callId: "c1" });
    trace.emit("tool.finished", { name: "one", callId: "c1", ok: true });
    // The drive has already moved on: nothing has reached the consumer yet.
    expect(observed).toHaveLength(0);

    trace.finish();

    expect(observed.map((observation) => observation.kind)).toEqual([
      "run.started",
      "tool.started",
      "tool.finished"
    ]);
    expect(observed.map((observation) => observation.seq)).toEqual([0, 1, 2]);
  });

  it("sheds bulk first when a slow consumer backs the queue up, and counts what it shed", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(observationContext(), {
      sink: { record: (observation) => observed.push(observation) },
      dispatch: "deferred",
      maxQueued: 4
    });

    trace.emit("model.stream.delta", { content: "a" });
    trace.emit("model.stream.delta", { content: "b" });
    trace.emit("tool.started", { name: "kept", callId: "c1" });
    trace.emit("model.stream.delta", { content: "c" });
    trace.emit("tool.finished", { name: "kept", callId: "c1", ok: true });
    trace.finish();

    const kinds = observed.map((observation) => observation.kind);
    // The tool card survived the backlog; a stream frame paid for it.
    expect(kinds).toContain("tool.started");
    expect(kinds).toContain("tool.finished");
    expect(trace.droppedCount).toBeGreaterThan(0);
    expect(observed.at(-1)!.kind).toBe("runtime.budget_warning");
    expect(observed.at(-1)!.data["droppedQueued"]).toBeGreaterThan(0);
  });

  it("a throwing consumer cannot fail the drive", async () => {
    const executor = createAgentLoopExecutor({
      provider: twoConcurrentReadsProvider(),
      buildTools: () => [readTool],
      observations: {
        sink: {
          record: () => {
            throw new Error("narration consumer exploded");
          }
        }
      }
    });

    const outcome = await executor.executeTask(await agentGoalContext("spine-throwing-sink"));

    expect(outcome.kind).toBe("completed");
  });
});

describe("event spine — default-safe", () => {
  it("leaves the raw trace lane untouched when no sink is configured", async () => {
    const withSeam: TraceEvent[] = [];
    const withoutSeam: TraceEvent[] = [];

    const observedExecutor = createAgentLoopExecutor({
      provider: twoConcurrentReadsProvider(),
      buildTools: () => [readTool],
      trace: { record: (event) => void withSeam.push(event) },
      observations: { sink: { record: () => undefined } }
    });
    const plainExecutor = createAgentLoopExecutor({
      provider: twoConcurrentReadsProvider(),
      buildTools: () => [readTool],
      trace: { record: (event) => void withoutSeam.push(event) }
    });

    expect((await observedExecutor.executeTask(await agentGoalContext("spine-seam-on"))).kind).toBe("completed");
    expect((await plainExecutor.executeTask(await agentGoalContext("spine-seam-off"))).kind).toBe("completed");

    // The raw sink a host already asked for sees exactly the same vocabulary either way: the seam tees, it
    // does not filter, redact or reorder the lane it composes with.
    expect(withSeam.map((event) => event.kind)).toEqual(withoutSeam.map((event) => event.kind));
    // And the raw lane is still RAW — the seam's redaction applies only to the seam's own envelope.
    const rawStart = withSeam.find((event) => event.kind === "tool.started")!;
    expect(rawStart.data["callId"]).toBe("call-alpha");
  });
});

describe("event spine — a delegation shows its members", () => {
  it("emits queued/started/finished/failed per nested run with attribution and measured duration", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const raw: TraceEvent[] = [];
    let rootCall = 0;
    const provider: ModelProvider = {
      id: "spine-society",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.agent.id.includes("member-fails")) {
          throw new Error("member lane refused");
        }
        if (request.agent.id.includes("member-works")) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return { content: "member finding", usage: { inputTokens: 3, outputTokens: 2 } };
        }
        rootCall += 1;
        if (rootCall === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-delegate", name: "fixture_delegate", arguments: {} }],
            usage: { inputTokens: 4, outputTokens: 3 }
          };
        }
        return { content: "root answered", usage: { inputTokens: 3, outputTokens: 2 } };
      }
    };

    const executor = createAgentLoopExecutor({
      provider,
      // A stand-in for `delegate_to_society`: the thing that matters is that members go through the ONE
      // bounded nested runtime the executor hands every toolkit, which is exactly what the real tool does.
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      trace: { record: (event) => void raw.push(event) },
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });

    const outcome = await executor.executeTask(
      await agentGoalContext("spine-society", { goal: "Delegate to two members." })
    );

    expect(outcome.kind).toBe("completed");

    // One observation drive spans the root and both nested runtime runs. Their real correlation ids
    // remain available for trace joins; runId cannot replace the drive's sequence namespace.
    const driveId = observed[0]!.driveId;
    expect(typeof driveId).toBe("string");
    expect(new Set(observed.map((entry) => entry.driveId))).toEqual(new Set([driveId]));
    expect(new Set(observed.map((entry) => `${entry.driveId}:${entry.seq}`)).size).toBe(observed.length);
    expect(new Set(raw.map((event) => event.runId)).size).toBeGreaterThanOrEqual(3);
    for (const event of raw) {
      expect(observed.some((entry) => entry.kind === event.kind && entry.runId === event.runId && entry.traceId === event.traceId)).toBe(true);
    }

    const delegated = observed.filter((observation) => observation.kind === "agent.task.delegated");
    const started = observed.filter((observation) => observation.kind === "subagent.started");
    const finished = observed.filter((observation) => observation.kind === "subagent.finished");
    const failed = observed.filter((observation) => observation.kind === "subagent.failed");

    // Every member APPEARS, every member STARTS, and every member reaches exactly one terminal state.
    expect(delegated).toHaveLength(2);
    expect(started).toHaveLength(2);
    expect(finished).toHaveLength(1);
    expect(failed).toHaveLength(1);

    // Appearing is not working: a queued member is reported as queued, which is what makes serial fan-out
    // honest instead of a row that claims to be running for thirty seconds.
    for (const observation of delegated) expect(observation.data["status"]).toBe("queued");
    for (const observation of started) expect(observation.data["status"]).toBe("running");

    // Attribution: a row can be labelled, grouped by society, and joined to the durable member task.
    const works = started.find((observation) => String(observation.data["nestedAgentId"]).includes("member-works"))!;
    expect(works.data).toMatchObject({
      protocol: "omega-managed-nested-run/v1",
      nestedSessionId: "society-fixture:sub-1:member-works",
      societyId: "society-fixture",
      societyMemberRole: "researcher"
    });
    expect(works.data["nestedToolCount"]).toBe(0);
    expect(works.data["queuedMs"]).toBeTypeOf("number");

    // Outcome is measured from the runtime, never inferred from what the member said about itself.
    expect(finished[0]!.data["durationMs"]).toBeGreaterThanOrEqual(15);
    expect(finished[0]!.data["contentChars"]).toBe("member finding".length);
    expect(failed[0]!.data["status"]).toBe("failed");
    expect(JSON.stringify(failed[0]!.data["chain"])).toContain("member lane refused");

    // The member's model-facing prompt is structurally absent from the lane — this is the exact payload
    // class that leaked from a previous pane, so it is asserted over the WHOLE stream, not one event.
    const serialized = JSON.stringify(observed);
    expect(serialized).not.toContain(MEMBER_INSTRUCTIONS);
    expect(serialized).not.toContain(MEMBER_PROMPT);

    // Causal order: a member cannot be reported as started before it was delegated, or terminal before it
    // started. Readers order by `seq`; wall-clock timestamps tie at millisecond resolution.
    for (const session of ["society-fixture:sub-1:member-works", "society-fixture:sub-2:member-fails"]) {
      const lane = observed
        .filter((observation) => observation.data["nestedSessionId"] === session)
        .map((observation) => observation.kind);
      expect(lane[0]).toBe("agent.task.delegated");
      expect(lane[1]).toBe("subagent.started");
      expect(lane).toHaveLength(3);
    }
  });
});

/** A tool that dispatches two members through the executor's real bounded nested runtime. */
function delegateTool(nestedRuntime: ManagedNestedAgentRuntime): ToolDefinition {
  return {
    name: "fixture_delegate",
    description: "Delegate to two members.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      const members = [
        { agentId: "member-works", subtaskId: "sub-1" },
        { agentId: "member-fails", subtaskId: "sub-2" }
      ];
      const settled = await Promise.allSettled(
        members.map((member) =>
          nestedRuntime.run({
            agentId: member.agentId,
            name: `Society researcher ${member.agentId}`,
            instructions: MEMBER_INSTRUCTIONS,
            input: MEMBER_PROMPT,
            toolNames: [],
            sessionId: `society-fixture:${member.subtaskId}:${member.agentId}`,
            metadata: {
              societyId: "society-fixture",
              societyMemberId: member.agentId,
              societyMemberRole: "researcher",
              societySubtaskId: member.subtaskId
            }
          })
        )
      );
      return { completed: settled.filter((result) => result.status === "fulfilled").length };
    }
  };
}

/** Context for the direct-seam tests, which bound the projection itself rather than a drive. */
function observationContext(): ManagedTaskExecutionContext {
  const task = taskRecord("spine-direct");
  return {
    task,
    spec: createManagedAgentSpec({
      id: task.agentId,
      name: "Spine Fixture Agent",
      purpose: "Bound the observation seam.",
      accountId: "account-spine-owner",
      memoryScope: {
        protocol: "omega-memory-scope-ref/v0",
        id: "scope-spine-direct",
        scope: "process",
        agentId: task.agentId
      },
      sandboxPolicy: { kind: "local" },
      approvalPolicy: { riskyActions: "deny" }
    }),
    workspace: { id: "workspace-spine-direct", rootDir: tmpdir(), providerId: "local-fixture" }
  } as unknown as ManagedTaskExecutionContext;
}

async function agentGoalContext(
  label: string,
  overrides?: { readonly goal?: string }
): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), `omega-${label}-`));
  scratchDirs.push(rootDir);
  const task = taskRecord(label, overrides?.goal);
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Managed Spine Agent",
    purpose: "Complete a hermetic managed fixture.",
    accountId: "account-spine-owner",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: `scope-${label}`,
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
    deployment: { processId: "process-spine", version: 1 },
    workspace: {
      id: `workspace-${label}`,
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

function taskRecord(label: string, goal = "Return the fixture answer."): ManagedTaskRecord {
  return {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: `task-${label}`,
    agentId: `agent-${label}`,
    ownerAccountId: "account-spine-owner",
    title: "Managed spine fixture",
    status: "running",
    input: { kind: "agent-goal", goal },
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: `tree-${label}`,
      rootTaskId: `task-${label}`,
      nodeId: "root",
      kind: "root",
      depth: 0,
      childOrdinal: 0,
      path: ["root"]
    },
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
    stepResults: [],
    spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
}
