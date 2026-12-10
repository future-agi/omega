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
import {
  MANAGED_AGENT_GOAL_EXECUTION_COMPOSITION_SURFACE,
  MANAGED_COMMAND_PLAN_EXECUTION_COMPOSITION_SURFACE,
  createAgentLoopExecutor
} from "./executor.js";
import type {
  MemoryEvent,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  OmegaExecutionCompositionAttestation,
  ToolDefinition
} from "../../../index.js";

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) =>
    rm(dir, { recursive: true, force: true })
  ));
});

const provider: ModelProvider = {
  id: "managed-fixture-model",
  supports: ["text"],
  async generate() {
    return {
      content: "managed fixture completed",
      usage: { inputTokens: 3, outputTokens: 2 }
    };
  }
};

describe("managed execution composition observation", () => {
  it("re-projects media after the durable model-attempt gate downgrades the physical provider", async () => {
    let capable = true;
    const physicalRequests: ModelRequest[] = [];
    const dynamicProvider: ModelProvider = {
      id: "managed-dynamic-media",
      supports: ["text", "image"],
      get toolResultMedia() { return capable ? ["image"] as const : undefined; },
      async generate(request) {
        physicalRequests.push(request);
        if (physicalRequests.length === 1) {
          return {
            content: "Inspecting.",
            toolCalls: [{ id: "managed-media-call", name: "managed_media_probe", arguments: {} }],
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }
          };
        }
        return {
          content: "Completed safely.",
          usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 }
        };
      }
    };
    const mediaTool: ToolDefinition = {
      name: "managed_media_probe",
      description: "Return a managed image.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, resultMedia: ["image"] },
      execute(_input, context) {
        context.emitMedia?.([{
          type: "image",
          mimeType: "image/png",
          data: "MANAGED_ATTEMPT_RACE_SECRET"
        }]);
        return { attached: true };
      }
    };
    const executor = createAgentLoopExecutor({
      provider: dynamicProvider,
      buildTools: () => [mediaTool]
    });
    const baseContext = await agentGoalContext();
    let attempts = 0;
    const context = {
      ...baseContext,
      async recordModelAttempt() {
        attempts += 1;
        if (attempts === 2) capable = false;
        return "created" as const;
      }
    } as ManagedTaskExecutionContext;

    const outcome = await executor.executeTask(context);

    expect(outcome.kind).toBe("completed");
    expect(physicalRequests).toHaveLength(2);
    expect(physicalRequests[1]?.messages.find((message) => message.toolCallId === "managed-media-call")).toMatchObject({
      role: "tool",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(physicalRequests[1]?.tools.map((tool) => tool.name)).not.toContain("managed_media_probe");
    expect(JSON.stringify(physicalRequests[1])).not.toContain("MANAGED_ATTEMPT_RACE_SECRET");
  });

  it("emits and returns a canonical live observation derived by the agent-goal controller", async () => {
    const observed: OmegaExecutionCompositionAttestation[] = [];
    const executor = createAgentLoopExecutor({
      provider,
      buildTools: () => [],
      onExecutionCompositionAttestation: (attestation) => observed.push(attestation)
    });
    const ctx = await agentGoalContext();

    const outcome = await executor.executeTask(ctx);

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(observed).toHaveLength(1);
    expect(outcome.result.executionCompositionAttestation).toEqual(observed[0]);
    expect(observed[0]).toMatchObject({
      canonicality: "canonical",
      executionId: ctx.task.id,
      surface: MANAGED_AGENT_GOAL_EXECUTION_COMPOSITION_SURFACE,
      composition: {
        runtime: {
          engine: "OmegaRuntime",
          implementationRevision: expect.stringMatching(/^[a-f0-9]{64}$/)
        },
        tools: { count: 0 },
        model: {
          agentModel: provider.id,
          providerId: provider.id,
          providerImplementationRevision: expect.stringMatching(/^[a-f0-9]{64}$/)
        },
        approval: { mode: "deny" },
        rsi: { enabled: false }
      }
    });
    expect(JSON.stringify(observed[0])).not.toMatch(/alpha|benchmark|receipt/i);
  });

  it("labels command-plan composition as non-canonical and never supplies a parity fingerprint", async () => {
    const observed: OmegaExecutionCompositionAttestation[] = [];
    const executor = createAgentLoopExecutor({
      provider,
      buildTools: () => [],
      onExecutionCompositionAttestation: (attestation) => observed.push(attestation)
    });
    const task = taskRecord({
      kind: "command-plan",
      steps: []
    });

    const outcome = await executor.executeTask({
      task
    } as unknown as ManagedTaskExecutionContext);

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(observed).toHaveLength(1);
    expect(outcome.result.executionCompositionAttestation).toEqual(observed[0]);
    expect(observed[0]).toMatchObject({
      canonicality: "non-canonical",
      executionId: task.id,
      surface: MANAGED_COMMAND_PLAN_EXECUTION_COMPOSITION_SURFACE,
      bypass: { kind: "command-plan" }
    });
    expect("compositionFingerprint" in observed[0]!).toBe(false);
  });

  it("does not let a throwing observation callback change either execution path", async () => {
    const executor = createAgentLoopExecutor({
      provider,
      buildTools: () => [],
      onExecutionCompositionAttestation: () => {
        throw new Error("observer unavailable");
      }
    });

    const commandOutcome = await executor.executeTask({
      task: taskRecord({ kind: "command-plan", steps: [] })
    } as unknown as ManagedTaskExecutionContext);
    expect(commandOutcome.kind).toBe("completed");

    const agentOutcome = await executor.executeTask(await agentGoalContext());
    expect(agentOutcome.kind).toBe("completed");
  });

  it("deep-freezes the observation before an untrusted observer can inspect it", async () => {
    let observed: OmegaExecutionCompositionAttestation | undefined;
    const executor = createAgentLoopExecutor({
      provider,
      buildTools: () => [],
      onExecutionCompositionAttestation: (attestation) => {
        observed = attestation;
        (
          attestation as unknown as {
            composition: { model: { providerId: string } };
          }
        ).composition.model.providerId = "observer-forgery";
      }
    });

    const outcome = await executor.executeTask(await agentGoalContext());

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(observed?.canonicality).toBe("canonical");
    expect(Object.isFrozen(observed)).toBe(true);
    expect(
      outcome.result.executionCompositionAttestation?.canonicality === "canonical"
        ? outcome.result.executionCompositionAttestation.composition.model.providerId
        : undefined
    ).toBe(provider.id);
  });

  it("preserves a rejected secret-bearing schema as the managed sealing failure", async () => {
    let providerCalls = 0;
    const rejectingProvider: ModelProvider = {
      id: "managed-secret-schema-fixture",
      supports: ["text"],
      async generate() {
        providerCalls += 1;
        return { content: "must not run" };
      }
    };
    const unsafeTool: ToolDefinition = {
      name: "unsafe_remote_call",
      description: "A deliberately invalid model-visible credential surface.",
      inputSchema: {
        type: "object",
        properties: { apiKey: { type: "string" } },
        required: ["apiKey"],
        additionalProperties: false
      },
      execute: async () => ({ ok: true })
    };
    const executor = createAgentLoopExecutor({
      provider: rejectingProvider,
      buildTools: () => [unsafeTool]
    });

    await expect(executor.executeTask(await agentGoalContext())).rejects.toThrow(/secret-bearing key/);
    expect(providerCalls).toBe(0);
  });
});

describe("managed surfaced reasoning", () => {
  it("commits each turn's reasoning separately from its assistant text", async () => {
    const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 } as const;
    const reasoningProvider: ModelProvider = {
      id: "managed-reasoning-fixture",
      supports: ["text"],
      async generate() {
        throw new Error("stream should be used");
      },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        const probed = request.messages.some(
          (message) => message.role === "tool" && message.name === "probe"
        );
        yield { kind: "model.stream.started" };
        if (!probed) {
          yield { kind: "model.stream.reasoning", content: "Inspect first. " };
          yield { kind: "model.stream.reasoning", content: "Then answer." };
          yield { kind: "model.stream.delta", content: "Probing." };
          yield {
            kind: "model.stream.tool_call",
            toolCall: { id: "call-probe", name: "probe", arguments: {} }
          };
          yield {
            kind: "model.stream.completed",
            response: {
              content: "Probing.",
              toolCalls: [{ id: "call-probe", name: "probe", arguments: {} }],
              usage
            }
          };
          return;
        }
        yield { kind: "model.stream.reasoning", content: "The probe passed; answer now." };
        yield { kind: "model.stream.delta", content: "Done." };
        yield {
          kind: "model.stream.completed",
          response: { content: "Done.", usage }
        };
      }
    };
    const probe: ToolDefinition = {
      name: "probe",
      description: "Read-only fixture probe.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        readOnly: true,
        approval: { mode: "never", reason: "read-only fixture" }
      },
      execute: async () => ({ ok: true })
    };
    const executor = createAgentLoopExecutor({
      provider: reasoningProvider,
      buildTools: () => [probe]
    });

    const outcome = await executor.executeTask(await agentGoalContext());

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(outcome.result.stepResults).toHaveLength(1);
    expect(outcome.result.stepResults[0]).toMatchObject({
      assistantText: "Probing.",
      reasoning: "Inspect first. Then answer."
    });
    expect(outcome.result.finalMessage).toEqual({
      text: "Done.",
      reasoning: "The probe passed; answer now."
    });
    expect(outcome.result.finalMessage?.text).not.toContain("probe passed");
  });

  it("retains a risky tool turn's reasoning across approval suspension and resume", async () => {
    let providerCalls = 0;
    const provider: ModelProvider = {
      id: "managed-reasoning-approval-fixture",
      supports: ["text"],
      async generate() {
        throw new Error("stream should be used");
      },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        providerCalls += 1;
        const reviewed = request.messages.some(
          (message) => message.role === "tool" && message.name === "reviewed_action"
        );
        yield { kind: "model.stream.started" };
        if (!reviewed) {
          yield { kind: "model.stream.reasoning", content: "This action needs human review." };
          yield { kind: "model.stream.delta", content: "Requesting review." };
          yield {
            kind: "model.stream.tool_call",
            toolCall: { id: "call-reviewed", name: "reviewed_action", arguments: {} }
          };
          yield {
            kind: "model.stream.completed",
            response: {
              content: "Requesting review.",
              toolCalls: [{ id: "call-reviewed", name: "reviewed_action", arguments: {} }],
              usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }
            }
          };
          return;
        }
        yield { kind: "model.stream.reasoning", content: "The reviewed action completed." };
        yield { kind: "model.stream.delta", content: "Done." };
        yield {
          kind: "model.stream.completed",
          response: {
            content: "Done.",
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }
          }
        };
      }
    };
    const reviewedAction: ToolDefinition = {
      name: "reviewed_action",
      description: "A fixture action that requires human review.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        readOnly: false,
        risk: "high",
        approval: { mode: "always", reason: "fixture review" }
      },
      execute: async () => ({ ok: true })
    };
    const executor = createAgentLoopExecutor({
      provider,
      buildTools: () => [reviewedAction]
    });
    const base = await agentGoalContext();
    const committed: unknown[] = [];
    let approved = false;
    const ctx = {
      ...base,
      spec: createManagedAgentSpec({
        id: base.task.agentId,
        name: "Managed Fixture Agent",
        purpose: "Complete a hermetic managed fixture.",
        accountId: "account-fixture",
        memoryScope: {
          protocol: "omega-memory-scope-ref/v0",
          id: "scope-managed-fixture",
          scope: "process",
          agentId: base.task.agentId
        },
        sandboxPolicy: { kind: "local" },
        approvalPolicy: { riskyActions: "require_approval" }
      }),
      requestApproval: async () => approved
        ? { status: "approved" as const }
        : {
            status: "suspend" as const,
            request: {
              id: "approval-reviewed",
              taskId: base.task.id,
              agentId: base.task.agentId,
              stepIndex: 0,
              command: ["reviewed_action"],
              reason: "fixture review",
              requestedAt: "2026-08-13T00:00:00.000Z",
              approvers: []
            }
          },
      commitStep: async (result: unknown) => {
        committed.push(result);
      }
    } as unknown as ManagedTaskExecutionContext;

    const waiting = await executor.executeTask(ctx);
    expect(waiting.kind).toBe("awaiting_approval");
    expect(providerCalls).toBe(1);

    approved = true;
    const completed = await executor.executeTask(ctx);
    expect(completed.kind).toBe("completed");
    expect(providerCalls).toBe(2);
    expect(committed[0]).toMatchObject({
      assistantText: "Requesting review.",
      reasoning: "This action needs human review."
    });
  });
});

/**
 * REGRESSION (managed abstention was invisible): the managed sandbox is `kind: "local"`, so
 * `createManagedRuntimeSandbox` wires no `beginExecutedVerificationAttempt` and the executed-spec
 * verifier can never run. The executor used to read ONLY `out.content` off the completed run, so the
 * durable managed result of an unverified drive was byte-identical to a verified one.
 */
describe("managed adversarial-verification account", () => {
  it("never shows a refuted draft: the held stream retracts it and releases only the repaired answer", async () => {
    class RefutedThenRepairedProvider implements ModelProvider {
      readonly id = "managed-streaming-repair-model";
      readonly supports = ["text"] as const;
      calls = 0;

      async generate(): Promise<ModelResponse> {
        throw new Error("stream should be used");
      }

      async *stream(): AsyncIterable<ModelStreamEvent> {
        this.calls += 1;
        const content = this.calls === 1 ? "refuted draft" : "repaired answer";
        yield { kind: "model.stream.delta", content };
        yield {
          kind: "model.stream.completed",
          response: { content, usage: { inputTokens: 3, outputTokens: 2 } }
        };
      }
    }

    const streamingProvider = new RefutedThenRepairedProvider();
    let verifierCalls = 0;
    const executor = createAgentLoopExecutor({
      provider: streamingProvider,
      buildTools: () => [],
      organs: () => ({
        adversarialVerify: {
          maxRetries: 1,
          verifier: {
            async verify() {
              verifierCalls += 1;
              return verifierCalls === 1
                ? {
                    protocol: "omega-adversarial-verify/v0",
                    verdict: "likely_wrong",
                    accept: false,
                    refutation: "replace the first draft"
                  } as const
                : {
                    protocol: "omega-adversarial-verify/v0",
                    verdict: "likely_correct",
                    accept: true
                  } as const;
            }
          }
        }
      })
    });
    const ctx = await agentGoalContext();
    const narration: string[] = [];
    ctx.reportAgentMessage = (delta) => narration.push(`delta:${delta}`);
    ctx.resetAgentMessage = () => narration.push("reset");

    const outcome = await executor.executeTask(ctx);

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(outcome.result.finalMessage?.text).toBe("repaired answer");
    // With adversarial verification armed, the runtime holds each streamed draft until it is accepted
    // (runtime-stream-hold.ts): a refuted draft is discarded, which emits model.stream.retracted (the "reset"),
    // and only the accepted final answer is released as a delta. The refuted text never reaches the narration.
    expect(narration).toEqual([
      "reset",
      "delta:repaired answer"
    ]);
    expect(narration.join("\n")).not.toContain("refuted draft");
  });

  it("carries an abstained verification into the durable managed result", async () => {
    const executor = createAgentLoopExecutor({
      provider,
      buildTools: () => [],
      organs: () => ({
        adversarialVerify: { mode: "executed_spec", isolationUnavailable: "abstain", maxRetries: 0 }
      })
    });

    const outcome = await executor.executeTask(await agentGoalContext());

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    // The turn still proceeds — surfacing the abstention must not change whether the run finishes.
    expect(outcome.result.status).toBe("completed");
    expect(outcome.result.finalMessage?.text).toContain("managed fixture completed");
    expect(outcome.result.adversarialVerification).toEqual({
      status: "abstained",
      mode: "executed_spec",
      capability: "isolated_attempt",
      policy: "abstain",
      claim: expect.stringContaining("UNVERIFIED")
    });
  });

  it("carries a verified pass distinguishably, and stays silent without a verifier", async () => {
    const verifiedExecutor = createAgentLoopExecutor({
      provider,
      buildTools: () => [],
      organs: () => ({
        adversarialVerify: {
          maxRetries: 0,
          verifier: {
            async verify() {
              return {
                protocol: "omega-adversarial-verify/v0",
                verdict: "likely_correct",
                accept: true
              } as const;
            }
          }
        }
      })
    });
    const verified = await verifiedExecutor.executeTask(await agentGoalContext());
    expect(verified.kind).toBe("completed");
    if (verified.kind !== "completed") return;
    expect(verified.result.adversarialVerification).toEqual({ status: "verified", mode: "injected" });

    const bare = await createAgentLoopExecutor({ provider, buildTools: () => [] })
      .executeTask(await agentGoalContext());
    expect(bare.kind).toBe("completed");
    if (bare.kind !== "completed") return;
    expect(bare.result.adversarialVerification).toBeUndefined();
  });
});

async function agentGoalContext(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-parity-"));
  scratchDirs.push(rootDir);
  const task = taskRecord({ kind: "agent-goal", goal: "Return the fixture answer." });
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Managed Fixture Agent",
    purpose: "Complete a hermetic managed fixture.",
    accountId: "account-fixture",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-managed-fixture",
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
      id: "workspace-managed-fixture",
      rootDir,
      providerId: "local-fixture",
      createdAt: "2026-07-23T00:00:00.000Z"
    },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 0
      }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (input) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-07-23T00:00:00.000Z",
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
    id: `task-${input.kind}`,
    agentId: "managed-fixture-agent",
    title: "Managed fixture",
    status: "running",
    input,
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: `tree-${input.kind}`,
      rootTaskId: `task-${input.kind}`,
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
