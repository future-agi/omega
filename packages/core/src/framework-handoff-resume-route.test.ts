import { describe, expect, it } from "vitest";
import { agent, createOmega, OMEGA_HANDOFF_TOOL_NAME, type HandoffPendingApproval, type HandoffRoutePolicy, type ModelProvider, type ModelRequest, type RunOutput } from "./index.js";

/**
 * A route held for approval is resumed on an app built later. The target runs only while the source agent is registered, still lists
 * the target in `handoffs`, and the route's current `isEnabled` allows it.
 */
interface Desk { readonly app: ReturnType<typeof createOmega>; readonly requests: ModelRequest[] }

function desk(options: { readonly sourceHandoffs?: string[]; readonly omitSource?: boolean; readonly policies?: HandoffRoutePolicy[] }): Desk {
  const requests: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "resume-model", supports: ["text"],
    async generate(request: ModelRequest) {
      requests.push(request);
      if (request.agent.id !== "triage") return { content: "Billing answer." };
      return { content: "Passing on.", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "billing question" } }] };
    }
  };
  const app = createOmega({
    providers: [model],
    agents: [
      ...(options.omitSource === true ? [] : [agent({
        id: "triage", name: "Triage", instructions: "Route.", model: model.id,
        handoffs: options.sourceHandoffs ?? ["billing"],
        ...(options.policies === undefined ? {} : { handoffPolicies: options.policies })
      })]),
      agent({ id: "billing", name: "Billing", instructions: "Bill.", model: model.id }),
      agent({ id: "other", name: "Other", instructions: "Other.", model: model.id })
    ],
    defaultAgent: options.omitSource === true ? "other" : "triage"
  });
  return { app, requests };
}
const held = async (policies?: HandoffRoutePolicy[]): Promise<HandoffPendingApproval> => {
  const source = desk({ policies: policies ?? [{ toAgentId: "billing", requireApproval: true } as HandoffRoutePolicy] });
  const output = await source.app.run("check my account", { maxHandoffs: 2 });
  const record = output.metadata?.handoffPending as unknown as HandoffPendingApproval;
  expect(record).toBeDefined();
  return JSON.parse(JSON.stringify(record)) as HandoffPendingApproval;
};
const resume = (app: Desk["app"], record: unknown): Promise<RunOutput> =>
  (app as unknown as { resumeHandoff: (...args: unknown[]) => Promise<RunOutput> }).resumeHandoff(record, { approved: true, reviewerId: "ops" }, {});
const billing = (d: Desk) => d.requests.filter((request) => request.agent.id === "billing");

describe("RESUME-ROUTE-GONE a resumed handoff whose route is gone", () => {
  it("(i) is refused when the source does not list the target at resume: the target does not run", async () => {
    const record = await held();
    const fresh = desk({ sourceHandoffs: [], policies: [{ toAgentId: "billing", requireApproval: true } as HandoffRoutePolicy] });
    await expect(resume(fresh.app, record)).rejects.toThrow("handoffResume: billing is not in triage's handoffs allowlist; nothing was run.");
    expect(billing(fresh)).toEqual([]);
  });

  it("(ii) is refused when the source agent is not registered at resume: the target does not run", async () => {
    const record = await held();
    const fresh = desk({ omitSource: true });
    await expect(resume(fresh.app, record)).rejects.toThrow("handoffResume: chain[0] is not an agent registered on this app; nothing was run.");
    expect(billing(fresh)).toEqual([]);
  });

  it("(iii) pin: the source still lists the target, so the target runs and onHandoff runs once", async () => {
    let calls = 0;
    const record = await held();
    const fresh = desk({ policies: [{ toAgentId: "billing", requireApproval: true, onHandoff: () => { calls += 1; } } as HandoffRoutePolicy] });
    const output = await resume(fresh.app, record);
    expect(output.agentId).toBe("billing");
    expect(billing(fresh)).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it("(iv) is refused with handoff_route_disabled when the route's isEnabled is false at resume: the target does not run", async () => {
    const record = await held();
    const fresh = desk({ policies: [{ toAgentId: "billing", requireApproval: true, isEnabled: () => false } as HandoffRoutePolicy] });
    const output = await resume(fresh.app, record);
    expect(billing(fresh)).toEqual([]);
    expect(output.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing", code: "handoff_route_disabled" });
  });

  it("(iv) is refused when isEnabled throws at resume, without echoing the error", async () => {
    const record = await held();
    const fresh = desk({ policies: [{ toAgentId: "billing", requireApproval: true, isEnabled: () => { throw new Error("ENABLED-SECRET"); } } as HandoffRoutePolicy] });
    const output = await resume(fresh.app, record);
    expect(billing(fresh)).toEqual([]);
    expect(output.metadata?.handoffBlocked).toMatchObject({ code: "handoff_route_disabled" });
    expect(JSON.stringify(output.metadata)).not.toContain("ENABLED-SECRET");
  });

  it("(iv) pin: isEnabled true at resume routes the target", async () => {
    const record = await held();
    const fresh = desk({ policies: [{ toAgentId: "billing", requireApproval: true, isEnabled: () => true } as HandoffRoutePolicy] });
    expect((await resume(fresh.app, record)).agentId).toBe("billing");
    expect(billing(fresh)).toHaveLength(1);
  });
});
