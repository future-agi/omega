import { describe, expect, it, vi } from "vitest";
import { createMemoryPromotionQueue, writeInstitutionalMemory, type MemoryPolicy } from "@omega/memory";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { OmegaRuntime, ProviderRegistry, type AgentSpec, type ModelProvider } from "./index.js";
import { renderProceduralInstructions } from "./runtime-procedural-instructions.js";

const procedure = "Check the backup before starting.";
const instructions = "Answer briefly.";

async function fixture() {
  const memory = new InMemoryMemoryStore();
  const queue = createMemoryPromotionQueue();
  const candidate = queue.propose({ content: procedure, proposedKind: "procedural", proposedScope: "org",
    proposedBy: { kind: "agent", id: "learner" } });
  const decision = queue.decide({ candidateId: candidate.id, verdict: "approve",
    reviewer: { kind: "human", id: "reviewer" }, authenticatedCaller: { id: "reviewer" } });
  await writeInstitutionalMemory(memory, decision, { queue, tenancy: { orgId: "org-one" } });
  const list = vi.spyOn(memory, "list");
  const policy: MemoryPolicy = { enabled: true, scopes: ["org"], kinds: ["semantic"] };
  const agent: AgentSpec = { id: "assistant", name: "Assistant", instructions, model: "recorder", memory: policy };
  async function run(withApprovals = true) {
    let system = "";
    const provider: ModelProvider = {
      id: "recorder", supports: ["text"],
      async generate(request) {
        system = request.messages.filter((message) => message.role === "system")
          .map((message) => message.content).join("\n\n");
        return { content: "Complete." };
      }
    };
    await new OmegaRuntime({ memory, providers: new ProviderRegistry().register(provider),
      ...(withApprovals ? { proceduralInstructionApprovals: queue } : {}),
      contextCapture: "off", autoTracing: false,
      memoryMaintenance: false // the automatic maintenance sweep lists the store; this test is about the procedure lookup alone
    }).run(agent, { input: "Help with the next step.", orgId: "org-one" });
    return system;
  }
  return { policy, list, run, memory, queue, agent };
}

function expectApproved(system: string) {
  expect(system).toBe(`${instructions}\n\nLearned procedures:\n- ${procedure}`);
}

describe("procedural instructions default on", () => {
  it("PROCEDURAL_DEFAULT_ON_WITH_APPROVALS", async () => {
    const f = await fixture();
    expect(Object.hasOwn(f.policy, "proceduralInstructions")).toBe(false);
    expectApproved(await f.run());
  });

  it("PROCEDURAL_DEFAULT_ON_WITHOUT_APPROVALS_INJECTS_NOTHING", async () => {
    const f = await fixture();
    expect(await f.run(false)).toBe(instructions);
    expect(f.list).not.toHaveBeenCalled();
  });

  it("PROCEDURAL_OWN_FALSE_OFF", async () => {
    const f = await fixture();
    for (const enumerable of [true, false]) {
      Object.defineProperty(f.policy, "proceduralInstructions", { value: false, enumerable, configurable: true });
      expect(await f.run()).toBe(instructions);
    }
    expect(f.list).not.toHaveBeenCalled();
  });

  it("PROCEDURAL_INHERITED_FALSE_STAYS_ON", async () => {
    const f = await fixture();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "proceduralInstructions");
    try {
      Object.defineProperty(Object.prototype, "proceduralInstructions", { value: false, configurable: true });
      expect(Object.hasOwn(f.policy, "proceduralInstructions")).toBe(false);
      expectApproved(await f.run());
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "proceduralInstructions", previous);
      else Reflect.deleteProperty(Object.prototype, "proceduralInstructions");
    }
  });

  it("PROCEDURAL_ACCESSOR_FALSE_STAYS_ON", async () => {
    const f = await fixture();
    const getter = vi.fn(() => false);
    Object.defineProperty(f.policy, "proceduralInstructions", { get: getter, enumerable: true });
    const system = await f.run();
    expect(getter).not.toHaveBeenCalled();
    expectApproved(system);
  });

  it("accessor descriptors ignore an inherited false value", async () => {
    const f = await fixture();
    const getter = vi.fn(() => false);
    Object.defineProperty(f.policy, "proceduralInstructions", { get: getter });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "value");
    let rendering: ReturnType<typeof renderProceduralInstructions>;
    try {
      Object.defineProperty(Object.prototype, "value", { value: false, configurable: true });
      // Activation is synchronous, before the first await; restore before unrelated async work runs.
      rendering = renderProceduralInstructions(f.memory, f.agent, { input: "Help.", orgId: "org-one" },
        { agent: f.agent, runId: "run", traceId: "trace", sessionId: "session" }, f.queue);
    } finally {
      Reflect.deleteProperty(Object.prototype, "value");
      if (previous) Object.defineProperty(Object.prototype, "value", previous);
    }
    expect((await rendering).text).toBe(`Learned procedures:\n- ${procedure}`);
    expect(getter).not.toHaveBeenCalled();
  });

  it.each([true, undefined, null, 0, 1, "", "false", {}, []])("other own value %j stays on", async (value) => {
    const f = await fixture();
    Object.defineProperty(f.policy, "proceduralInstructions", { value });
    expectApproved(await f.run());
  });
});
