import { describe, expect, it } from "vitest";

import {
  OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
  OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE,
  OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION,
  OMEGA_CANONICAL_AGENT_CONTROLLER_TOOL_POLICY,
  OMEGA_CANONICAL_AGENT_CONTROLLER_TURN_POLICY,
  createCanonicalAgentController
} from "./canonical-agent-controller.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ModelProvider } from "./types.js";

const agent: AgentSpec = {
  id: "canonical-controller-test",
  name: "Canonical Controller Test",
  instructions: "A prompt is run input semantics, not controller identity.",
  model: "controller-model"
};

function provider(secret: string, content = "controller output"): ModelProvider {
  return {
    id: "controller-model",
    supports: ["text"],
    async generate() {
      void secret;
      return { content };
    }
  };
}

function providers(secret: string, content?: string): ProviderRegistry {
  return new ProviderRegistry().register(provider(secret, content));
}

describe("canonical agent controller", () => {
  it("builds a stable secret-free identity from controller semantics only", () => {
    const first = createCanonicalAgentController({
      runtimeOptions: {
        providers: providers("secret-one"),
        maxTurns: 5,
        toolConcurrency: 3,
        approveTool: async () => ({ approved: true, reason: "first private hook" })
      },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "block"
    });
    const second = createCanonicalAgentController({
      runtimeOptions: {
        providers: providers("different-secret"),
        maxTurns: 5,
        toolConcurrency: 3,
        approveTool: async () => ({ approved: false, reason: "different private hook" })
      },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "block"
    });

    expect(first.protocol).toBe(OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL);
    expect(first.receipt).toEqual(second.receipt);
    expect(first.receipt).toMatchObject({
      protocol: "omega-canonical-agent-controller/v1",
      version: 1,
      identity: {
        runtime: {
          engine: OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE,
          version: OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION
        },
        scheduling: {
          turns: { policy: OMEGA_CANONICAL_AGENT_CONTROLLER_TURN_POLICY, maxTurns: 5 },
          tools: {
            policy: OMEGA_CANONICAL_AGENT_CONTROLLER_TOOL_POLICY,
            defaultConcurrency: 3,
            agentConcurrencyOverride: true
          }
        },
        organProfileId: "omega-organ-profile/test-v1",
        budgetMode: "block",
        resolvedRuntime: {
          organs: [],
          approval: { mode: "require-approval", riskThreshold: "high" },
          memory: { mode: "in-memory", durability: "none" },
          sandbox: { kind: "runtime-sandbox-factory" },
          policy: { mode: "none", budgetMode: "block" }
        }
      },
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(JSON.stringify(first.receipt)).not.toContain("secret");
    expect(JSON.stringify(first.receipt)).not.toContain("private hook");
    expect(Object.isFrozen(first.receipt.identity.resolvedRuntime)).toBe(true);
    expect(Object.isFrozen(first.receipt.identity.resolvedRuntime.organs)).toBe(true);

    const differentScheduling = createCanonicalAgentController({
      runtimeOptions: { maxTurns: 6, toolConcurrency: 3 },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "block"
    });
    const differentProfile = createCanonicalAgentController({
      runtimeOptions: { maxTurns: 5, toolConcurrency: 3 },
      organProfileId: "omega-organ-profile/other-v1",
      budgetMode: "block"
    });
    const differentBudget = createCanonicalAgentController({
      runtimeOptions: { maxTurns: 5, toolConcurrency: 3 },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "warn"
    });

    expect(differentScheduling.receipt.fingerprint).not.toBe(first.receipt.fingerprint);
    expect(differentProfile.receipt.fingerprint).not.toBe(first.receipt.fingerprint);
    expect(differentBudget.receipt.fingerprint).not.toBe(first.receipt.fingerprint);

    const differentTransport = createCanonicalAgentController({
      runtimeOptions: { maxTurns: 5, toolConcurrency: 3 },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "block",
      transportPolicy: { maxRetries: 0, baseDelayMs: 500, maxDelayMs: 8_000 }
    });
    expect(first.receipt.identity.transportPolicy).toEqual({
      protocol: "omega-model-retry/v1",
      maxRetries: 3,
      baseDelayMs: 500,
      maxDelayMs: 8_000
    });
    expect(differentTransport.receipt.fingerprint).not.toBe(first.receipt.fingerprint);
  });

  it("binds observable organ and approval activation while rejecting credential-bearing manifests", () => {
    const denied = createCanonicalAgentController({
      runtimeOptions: { maxTurns: 5, toolConcurrency: 3 },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "unbounded"
    });
    const approvalRequired = createCanonicalAgentController({
      runtimeOptions: {
        maxTurns: 5,
        toolConcurrency: 3,
        approveTool: async () => ({ approved: true })
      },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "unbounded"
    });
    const explicitDeny = createCanonicalAgentController({
      runtimeOptions: {
        maxTurns: 5,
        toolConcurrency: 3,
        approveTool: async () => ({ approved: false, reason: "managed policy denies" })
      },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "unbounded",
      approvalMode: "deny"
    });

    expect(denied.receipt.identity.resolvedRuntime.approval.mode).toBe("deny");
    expect(approvalRequired.receipt.identity.resolvedRuntime.approval.mode).toBe("require-approval");
    expect(explicitDeny.receipt.identity.resolvedRuntime.approval.mode).toBe("deny");
    expect(denied.receipt.fingerprint).not.toBe(approvalRequired.receipt.fingerprint);
    expect(explicitDeny.receipt.fingerprint).not.toBe(approvalRequired.receipt.fingerprint);
    expect(() => createCanonicalAgentController({
      runtimeOptions: { maxTurns: 5 },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "unbounded",
      resolvedRuntime: {
        organs: [],
        approval: { mode: "deny", riskThreshold: "high" },
        memory: { mode: "in-memory", durability: "none" },
        sandbox: { kind: "local" },
        policy: { mode: "none", budgetMode: "unbounded", secret: "must-not-hash" }
      } as never
    })).toThrow(/unsupported fields|not allowed/i);
  });

  it("forwards runtime options and per-run hooks without changing runtime output", async () => {
    const modelResponses: string[] = [];
    const committedTurns: number[] = [];
    const toolProvider: ModelProvider = {
      id: "controller-model",
      supports: ["text"],
      async generate(request) {
        return request.messages.some((message) => message.role === "tool")
          ? { content: "unchanged output" }
          : {
              content: "checking",
              toolCalls: [{ id: "controller-call", name: "controller_probe", arguments: {} }]
            };
      }
    };
    const tools = new ToolRegistry().register({
      name: "controller_probe",
      description: "Exercise a controller-forwarded committed-turn hook.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true, approval: { mode: "never", reason: "test probe" } },
      execute: () => ({ ok: true })
    });
    const controller = createCanonicalAgentController({
      runtimeOptions: {
        providers: new ProviderRegistry().register(toolProvider),
        tools
      },
      organProfileId: "omega-organ-profile/test-v1",
      budgetMode: "unbounded"
    });
    const fingerprintBeforeRun = controller.receipt.fingerprint;

    const output = await controller.run(agent, { input: "prompt text is not identity" }, {
      onModelResponse(response) {
        modelResponses.push(String(response.content));
      },
      onTurnCommitted(turn) {
        committedTurns.push(turn.index);
      }
    });

    expect(output.content).toBe("unchanged output");
    expect(modelResponses).toEqual(["checking", "unchanged output"]);
    expect(committedTurns).toEqual([0]);
    expect(controller.receipt.fingerprint).toBe(fingerprintBeforeRun);
    expect(controller.runtime.providers.get("controller-model")).toBeDefined();
  });
});
