import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createMemoryPromotionQueue, writeInstitutionalMemory, type MemoryPolicy } from "@omega/memory";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import {
  OmegaRuntime, ProviderRegistry, omegaAgentSpecSchema, proposeProceduralInstructions,
  type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse
} from "./index.js";

const identity = { orgId: "org-one", workspaceId: "workspace-one", userId: "user-one", sessionId: "session-one" };
const trajectory = { id: "traj-1", transcript: "user: restore the db\nassistant: restored from last night", feedback: "You skipped the backup check." };
const reviewer = { reviewer: { kind: "human", id: "reviewer-one" }, authenticatedCaller: { id: "reviewer-one" } } as const;

function spec(memory: Partial<MemoryPolicy> | object = { proceduralLearning: true }): AgentSpec {
  const policy = Object.assign(Object.create(Object.getPrototypeOf(memory) as object | null) as object,
    { enabled: true, scopes: ["agent", "org"], kinds: ["semantic"] });
  Object.defineProperties(policy, Object.getOwnPropertyDescriptors(memory));
  return { id: "assistant", name: "Assistant", instructions: "Answer briefly.", model: "learner-model", memory: policy as MemoryPolicy };
}

function recorder(reply = '["Check the backup before restoring."]') {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "learner-model", supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      return { content: reply };
    }
  };
  return { provider, requests };
}

/** Input whose trajectories, queue and provider throw when read: an "off" gate must not touch them. */
function trapped(agent: AgentSpec) {
  const reads: string[] = [];
  const input = { agent } as Record<string, unknown>;
  for (const key of ["trajectories", "queue", "provider", "currentInstructions", "scope", "maxProposals"]) {
    Object.defineProperty(input, key, { enumerable: true, get() { reads.push(key); throw new Error(`read ${key}`); } });
  }
  return { input: input as unknown as Parameters<typeof proposeProceduralInstructions>[0], reads };
}

async function propose(agent: AgentSpec) {
  const { provider, requests } = recorder();
  const queue = createMemoryPromotionQueue();
  const result = await proposeProceduralInstructions({ agent, provider, queue, trajectories: [trajectory] });
  return { result, requests, queue };
}

describe("procedural learner default on", () => {
  it("PROCEDURAL_LEARNING_DEFAULT_ON", async () => {
    const agent = spec({});
    expect(Object.hasOwn(agent.memory!, "proceduralLearning")).toBe(false);
    const { result, requests } = await propose(agent);
    expect(result.outcome).toBe("proposed");
    expect(requests).toHaveLength(1);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ status: "pending", proposedKind: "procedural" });
  });

  it("PROCEDURAL_LEARNING_INHERITED_FALSE_STAYS_ON", async () => {
    const { result } = await propose(spec(Object.create({ proceduralLearning: false }) as object));
    expect(result.outcome).toBe("proposed");
  });

  it("PROCEDURAL_LEARNING_ACCESSOR_STAYS_ON_WITHOUT_GETTER", async () => {
    const getter = vi.fn(() => false);
    const accessor = {};
    Object.defineProperty(accessor, "proceduralLearning", { enumerable: true, get: getter });
    const { result } = await propose(spec(accessor));
    expect(result.outcome).toBe("proposed");
    expect(getter).not.toHaveBeenCalled();
  });

  it("PROCEDURAL_LEARNING_NON_BOOLEAN_STAYS_ON", async () => {
    for (const value of ["false", 0, null]) {
      const { result } = await propose(spec({ proceduralLearning: value } as unknown as Partial<MemoryPolicy>));
      expect(result.outcome).toBe("proposed");
    }
  });

  it("PROCEDURAL_SCHEMA_DEFAULTS_TRUE", () => {
    const defs = omegaAgentSpecSchema.$defs as Record<string, { properties: Record<string, unknown> }>;
    const committed = JSON.parse(fs.readFileSync(new URL("../../../schemas/agent-spec.schema.json", import.meta.url), "utf8")) as
      { $defs: Record<string, { properties: Record<string, unknown> }> };
    for (const properties of [defs.MemoryPolicy!.properties, committed.$defs.MemoryPolicy!.properties]) {
      expect(properties.proceduralInstructions).toEqual({ type: "boolean", default: true });
      expect(properties.proceduralLearning).toEqual({ type: "boolean", default: true });
    }
  });

  it("PROCEDURAL_LEARNING_DEFAULT_LOOP_IS_REVERSIBLE", async () => {
    const agent: AgentSpec = { id: "assistant", name: "Assistant", instructions: "Answer briefly.", model: "learner-model", memory: { enabled: true, scopes: ["agent"] } };
    const queue = createMemoryPromotionQueue();
    const { candidates } = await proposeProceduralInstructions({ agent, provider: recorder().provider, queue, trajectories: [trajectory] });
    expect(candidates).toHaveLength(1);
    const decision = queue.decide({ candidateId: candidates[0]!.id, verdict: "approve", ...reviewer });
    const store = new InMemoryMemoryStore();
    await writeInstitutionalMemory(store, decision, { queue, tenancy: { agentId: agent.id } });
    let system = "";
    const provider: ModelProvider = {
      id: "learner-model", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
        return { content: "Done." };
      }
    };
    const runtime = new OmegaRuntime({
      memory: store, proceduralInstructionApprovals: queue, providers: new ProviderRegistry().register(provider),
      contextCapture: "off", autoTracing: false
    });
    await runtime.run(agent, { input: "Restore the database.", ...identity });
    const start = system.indexOf("Learned procedures:");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(system.slice(start)).toContain("Check the backup before restoring.");
    queue.decide({ candidateId: candidates[0]!.id, verdict: "reopen", ...reviewer });
    system = "";
    await runtime.run(agent, { input: "Restore the database again.", ...identity });
    expect(system).not.toContain("Learned procedures:");
  });
});

describe("procedural learner stays off", () => {
  it("PROCEDURAL_LEARNING_OWN_FALSE_OFF", async () => {
    const hidden = {};
    Object.defineProperty(hidden, "proceduralLearning", { value: false, enumerable: false });
    for (const flag of [{ proceduralLearning: false }, hidden]) {
      const { input, reads } = trapped(spec(flag));
      expect(await proposeProceduralInstructions(input)).toEqual({ outcome: "off", candidates: [] });
      expect(reads).toEqual([]);
    }
  });

  it("PROCEDURAL_LEARNING_NO_MEMORY_POLICY_OFF", async () => {
    const { input, reads } = trapped({ id: "assistant", name: "Assistant", instructions: "x", model: "learner-model" });
    expect((await proposeProceduralInstructions(input)).outcome).toBe("off");
    expect(reads).toEqual([]);
  });

  it("PROCEDURAL_LEARNING_BLANK_ID_STAYS_OFF", async () => {
    const agent = { ...spec({ proceduralLearning: true }), id: "  " };
    const { result, requests } = await propose(agent);
    expect(result.outcome).toBe("off");
    expect(requests).toHaveLength(0);
  });

  it("PROCEDURAL_LEARNING_MEMORY_DISABLED_OFF", async () => {
    const getter = vi.fn(() => true);
    const accessor = { scopes: ["agent"] };
    Object.defineProperty(accessor, "enabled", { enumerable: true, get: getter });
    const inheritedEnabled = Object.create({ enabled: true, scopes: ["agent"] }) as object;
    const cases: AgentSpec[] = [
      spec({ enabled: false }),
      { id: "assistant", name: "Assistant", instructions: "x", model: "learner-model", memory: inheritedEnabled as MemoryPolicy },
      { id: "assistant", name: "Assistant", instructions: "x", model: "learner-model", memory: accessor as unknown as MemoryPolicy }
    ];
    for (const agent of cases) {
      const { input, reads } = trapped(agent);
      expect(await proposeProceduralInstructions(input)).toEqual({ outcome: "off", candidates: [] });
      expect(reads).toEqual([]);
      const { result, requests } = await propose(agent);
      expect(result.outcome).toBe("off");
      expect(requests).toHaveLength(0);
    }
    expect(getter).not.toHaveBeenCalled();
  });
});
