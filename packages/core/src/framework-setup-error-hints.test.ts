import { describe, expect, it, vi } from "vitest";
import { agent, createOmega, runAgent } from "./framework.js";
import { OMEGA_HANDOFF_TOOL_NAME } from "./index.js";
import { functionModel, scriptedModel } from "./testing/scripted-model.js";
import type { HandoffApprovalDecision } from "./framework.js";

const providerHint = "Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, " +
  "or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. " +
  "runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.";
const approvalHint = "Supply app.run's approveHandoff callback to review the request and return { approved: boolean }.";

function handoffDesk(registerTarget: boolean, requireApproval: boolean) {
  const model = scriptedModel({
    id: "scripted-desk",
    turns: [
      { toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "pricing", reason: "price question" } }] },
      "Pricing answered."
    ]
  });
  const lead = agent({
    id: "lead", name: "Lead", instructions: "Route.", model: model.id, handoffs: ["pricing"],
    ...(requireApproval ? { handoffPolicies: [{ toAgentId: "pricing", requireApproval: true }] } : {})
  });
  const pricing = agent({ id: "pricing", name: "Pricing", instructions: "Answer.", model: model.id });
  const app = createOmega({ providers: [model], agents: registerTarget ? [lead, pricing] : [lead] });
  return { app, model };
}

describe("setup error repair hints without changed decisions", () => {
  it.each(["scripted", "custom"] as const)("names providers for an unregistered bare %s id without invoking the factory", async (kind) => {
    const model = kind === "scripted"
      ? scriptedModel({ id: "scripted-ui", turns: ["Registered."] })
      : functionModel({ id: "custom-ui", respond: () => "Registered." });
    const providerFromModel = vi.fn(() => model);
    const onToolExecutionStarted = vi.fn();
    let failure: unknown;
    try {
      await runAgent({ name: "Helper", instructions: "Answer.", model: model.id }, "Hello.", {
        providerFromModel, run: { onToolExecutionStarted }
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).constructor).toBe(Error);
    expect(providerFromModel).not.toHaveBeenCalled();
    expect(onToolExecutionStarted).not.toHaveBeenCalled();
    expect(model.calls).toBe(0);
    // RC1 blocks correctly but omits this repair.
    expect((failure as Error).message).toBe(`Agent contract blocked:\n$.model: No provider is registered for model '${model.id}'. ${providerHint}`);
  });

  it("names providers for a mismatched registered id and never invokes the factory or provider", async () => {
    const model = scriptedModel({ id: "registered-model", turns: ["Must not run."] });
    const providerFromModel = vi.fn(() => model);
    let failure: unknown;
    try {
      await runAgent({ name: "Helper", instructions: "Answer.", model: "custom:missing" }, "Hello.", {
        providers: [model], providerFromModel
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(model.calls).toBe(0);
    expect(providerFromModel).not.toHaveBeenCalled();
    expect((failure as Error).message).toBe(`Agent contract blocked:\n$.model: No provider is registered for model 'custom:missing'. ${providerHint}`);
  });

  it("runs the bare scripted id once it is registered via providers", async () => {
    const model = scriptedModel({ id: "scripted-ui", turns: ["Registered."] });
    const providerFromModel = vi.fn(() => model);
    const output = await runAgent({ name: "Helper", instructions: "Answer.", model: model.id }, "Hello.", {
      providers: [model], providerFromModel
    });
    expect(output.content).toBe("Registered.");
    expect(model.calls).toBe(1);
    expect(providerFromModel).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps vendor:model inference when no providers are listed (empty array: %s)", async (emptyArray) => {
    const model = scriptedModel({ id: "custom:registered", turns: ["Inferred."] });
    const providerFromModel = vi.fn(() => model);
    const output = await runAgent({ name: "Helper", instructions: "Answer.", model: model.id }, "Hello.", {
      ...(emptyArray ? { providers: [] } : {}), providerFromModel
    });
    expect(output.content).toBe("Inferred.");
    expect(model.calls).toBe(1);
    expect(providerFromModel).toHaveBeenCalledExactlyOnceWith(model.id);
  });

  it("names createOmega agents for an unregistered target and does not route or ask for approval", async () => {
    const { app, model } = handoffDesk(false, false);
    const approveHandoff = vi.fn(() => ({ approved: true }));
    const output = await app.run("lead", "How much?", { maxHandoffs: 1, approveHandoff });
    expect(model.requests.map((request) => request.agent.id)).toEqual(["lead"]);
    expect(output.agentId).toBe("lead");
    expect(output.handoff).toEqual({ toAgentId: "pricing", reason: "price question" });
    expect(output.metadata?.handoffChain).toBeUndefined();
    expect(output.metadata?.handoffApprovals).toBeUndefined();
    expect(approveHandoff).not.toHaveBeenCalled();
    expect(output.metadata?.handoffBlocked).toEqual({
      toAgentId: "pricing",
      reason: "Handoff target pricing is not registered on this app; app.run does not route it. Register pricing in createOmega({ agents: [...] }) before rerunning."
    });
  });

  it("names approveHandoff when the callback is missing and keeps the specialist unexecuted", async () => {
    const { app, model } = handoffDesk(true, true);
    const output = await app.run("lead", "How much?", { maxHandoffs: 1 });
    expect(model.requests.map((request) => request.agent.id)).toEqual(["lead"]);
    expect(output.agentId).toBe("lead");
    expect(output.handoff).toEqual({ toAgentId: "pricing", reason: "price question" });
    expect(output.metadata?.handoffChain).toBeUndefined();
    expect(output.metadata?.handoffApprovals).toBeUndefined();
    expect(output.metadata?.handoffBlocked).toEqual({
      toAgentId: "pricing",
      reason: `Handoff from lead to pricing requires approval (handoffPolicies requireApproval); app.run does not route it. ${approvalHint}`
    });
  });

  it.each([false, undefined, "yes"])("still refuses a decision that is not approved: true (%s)", async (approved) => {
    const { app, model } = handoffDesk(true, true);
    const output = await app.run("lead", "How much?", {
      maxHandoffs: 1,
      approveHandoff: () => (approved === undefined ? undefined : { approved }) as HandoffApprovalDecision
    });
    expect(model.requests.map((request) => request.agent.id)).toEqual(["lead"]);
    expect(output.handoff?.toAgentId).toBe("pricing");
    expect(output.metadata?.handoffBlocked).toEqual({
      toAgentId: "pricing", reason: "Handoff from lead to pricing was not approved."
    });
    expect(output.metadata?.handoffApprovals).toEqual([{ fromAgentId: "lead", toAgentId: "pricing", approved: false }]);
  });

  it("routes a registered target after explicit approval", async () => {
    const { app, model } = handoffDesk(true, true);
    const output = await app.run("lead", "How much?", { maxHandoffs: 1, approveHandoff: () => ({ approved: true }) });
    expect(model.requests.map((request) => request.agent.id)).toEqual(["lead", "pricing"]);
    expect(output.agentId).toBe("pricing");
    expect(output.content).toBe("Pricing answered.");
    expect(output.metadata?.handoffBlocked).toBeUndefined();
    expect(output.metadata?.handoffChain).toEqual(["lead", "pricing"]);
    expect(output.metadata?.handoffApprovals).toEqual([{ fromAgentId: "lead", toAgentId: "pricing", approved: true }]);
  });
});
