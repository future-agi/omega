import { expect, it, vi } from "vitest";

import { createAgentTool } from "./agent-as-tool.js";
import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import {
  bindManagedMemberModelScope,
  runWithManagedMemberTaskPin,
  type ManagedMemberTaskPin,
} from "./managed-member-model-scope.js";
import { createMockDecompositionProvider, runSociety, type SocietyRuntimeOptions } from "./society-runtime.js";
import { runSocietyTree } from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "./types.js";

const goal = "Audit the fixture module.";
const candidates = [
  { id: "ana", name: "Ana", capabilities: "research audit module" },
  { id: "cy", name: "Cy", capabilities: "review fixture interface" },
];
const roles = [
  { name: "explore", description: "research audit module", required: true },
  { name: "review", description: "review fixture interface", required: true },
];
const plan = [
  { id: "audit", objective: "Audit the module.", role: "explore", dependsOn: [], successCriterion: "module audited" },
  { id: "review", objective: "Review the interface.", role: "review", dependsOn: [], successCriterion: "interface reviewed" },
];
const schema = { type: "object", properties: {}, additionalProperties: false };
const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };
const refusal = { code: "subagent_model_not_allowed", message: expect.stringMatching(/society member tool.*subagent model/i) };

function fakeProvider(id: string, respond: (request: ModelRequest) => ModelResponse) {
  const generate = vi.fn(async (request: ModelRequest) => respond(request));
  const provider: ModelProvider = { id, supports: ["text"], route: { providerId: "fixture", modelId: id }, generate };
  return { provider, generate };
}

function fixture(toolName = "audit_child") {
  const root = fakeProvider("root-model", () => ({ content: "Root output.", usage }));
  const member = fakeProvider("member-model", (request) => {
    if (request.tools.some((tool) => tool.name === toolName) && !request.messages.some((message) => message.role === "tool")) {
      return {
        content: "", toolCalls: [{ id: "call-member-tool", name: toolName, arguments: toolName === "delegate_to_society" ? { task: goal } : {} }], usage,
      };
    }
    return { content: "Member output.", usage };
  });
  const offList = fakeProvider("off-list-model", () => ({ content: "Child output.", usage }));
  // Set up the tool-execution pin and provider facade used by both managed pinned policies.
  const pin: ManagedMemberTaskPin = { runRoot: (operation) => operation(), runMember: (_id, operation) => operation() };
  bindManagedMemberModelScope(root.provider, { provider: member.provider, taskPin: pin, run: pin.runMember });
  const pinned = <T>(operation: () => T): T => runWithManagedMemberTaskPin(pin, operation);
  const options = {
    roles,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(plan),
    decompositionAuthority: "fixed",
    workerProvider: root.provider,
    durableDispatch: false,
  } as const satisfies SocietyRuntimeOptions;
  const child = createAgentTool({
    name: "audit_child", description: "Audit with a child agent.", inputSchema: schema,
    annotations: { readOnly: true },
    agent: { name: "Child auditor", instructions: goal, model: offList.provider.id },
    options: { providers: [offList.provider] },
    mapInput: () => goal,
    selectOutput: (output) => String(output.content),
  });
  return { root, member, offList, options, child, pinned };
}

it.each(["runSociety", "runSocietyTree"] as const)("(V-a) %s refuses a stock child agent in static member tools", async (entry) => {
  const { offList, member, options, child, pinned } = fixture();
  const runtimeOptions = { ...options, memberTools: [child] };
  const beforeNode = vi.fn();
  const outcome = await pinned(async () => {
    try {
      return entry === "runSociety"
        ? await runSociety(goal, candidates, { quorum: 1 }, runtimeOptions)
        : await runSocietyTree({
          goal, successCriteria: ["Audit complete"], budget: { steps: 2, depthRemaining: 0 },
          authorityScope: ["execute", "decompose", "delegate"],
        }, candidates, { quorum: 1 }, { runtimeOptions, beforeNode });
    } catch (error) {
      return error;
    }
  });
  expect(offList.generate).not.toHaveBeenCalled();
  expect(member.generate).not.toHaveBeenCalled();
  expect(beforeNode).not.toHaveBeenCalled();
  expect(outcome).toMatchObject(refusal);
});

it("(V-a) checks the tools returned by a per-member callback before mounting them", async () => {
  const { offList, member, options, child, pinned } = fixture();
  const memberTools = vi.fn(() => [child]);
  const result = await pinned(() => runSociety(goal, candidates, { quorum: 1 }, { ...options, memberTools }));
  expect(memberTools).toHaveBeenCalled();
  expect(offList.generate).not.toHaveBeenCalled();
  expect(member.generate).not.toHaveBeenCalled();
  expect(JSON.stringify(result.trace.events)).toMatch(/society member tool.*audit_child.*subagent model/i);
});

it("(V-a) refuses delegate_to_society configured with an unbound worker as a member tool", async () => {
  const { offList, member, options, pinned } = fixture("delegate_to_society");
  const delegate = createDelegateSocietyTool({
    workerProvider: offList.provider,
    emergenceProvider: options.emergenceProvider,
    decompositionProvider: options.decompositionProvider,
    defaultRoles: ["explore", "review"], defaultDepth: 0, maxPeerRounds: 0,
    approval: { mode: "never" },
  });
  await expect(pinned(() => runSociety(goal, candidates, { quorum: 1 }, { ...options, memberTools: [delegate] })))
    .rejects.toMatchObject(refusal);
  expect(member.generate).not.toHaveBeenCalled();
  expect(offList.generate).not.toHaveBeenCalled();
});

it("(V-a) routes the model integrator through the member pin", async () => {
  const { root, member, options, pinned } = fixture();
  const result = await pinned(() => runSociety(goal, candidates, { quorum: 1 }, { ...options, integrate: true }));
  expect(root.generate.mock.calls.some(([request]) => request.agent.name === "society-integrator")).toBe(false);
  expect(member.generate.mock.calls.some(([request]) => request.agent.name === "society-integrator")).toBe(true);
  expect(result.finalAnswer).toBe("Member output.");
});

it("(V-a) guard: a completion fix uses the member route without member tools", async () => {
  const { root, member, options, pinned } = fixture("lookup");
  const execute = vi.fn(async () => ({ detail: "Fixture detail." }));
  const lookup: ToolDefinition = { name: "lookup", description: "Look up fixture details.", inputSchema: schema, execute };
  const completionCheck = vi.fn()
    .mockResolvedValueOnce({ passed: false, reason: "Please clarify the audit.", failedSubtaskIds: ["audit"] })
    .mockResolvedValueOnce({ passed: true });
  const result = await pinned(() => runSociety(goal, candidates, { quorum: 1 }, { ...options, memberTools: [lookup], completionCheck }));
  const fixes = member.generate.mock.calls.map(([request]) => request).filter((request) => request.agent.instructions.includes("Fix subtask audit"));
  expect(execute).toHaveBeenCalled();
  expect(root.generate).not.toHaveBeenCalled();
  expect(fixes).toHaveLength(1);
  expect(fixes[0]?.tools).toEqual([]);
  expect(result.completionCheck?.passed).toBe(true);
});

it("(V-a) guard: a society without a member pin can mount a stock child agent", async () => {
  const { offList, options, child } = fixture();
  const worker = fakeProvider("unpinned-worker", (request) => {
    if (request.tools.some((tool) => tool.name === child.name) && !request.messages.some((message) => message.role === "tool")) {
      return { content: "", toolCalls: [{ id: "call-child", name: child.name, arguments: {} }], usage };
    }
    return { content: "Worker output.", usage };
  });
  const result = await runSociety(goal, candidates, { quorum: 1 }, { ...options, workerProvider: worker.provider, memberTools: [child] });
  expect(offList.generate).toHaveBeenCalled();
  expect(result.status).toBe("completed");
});
