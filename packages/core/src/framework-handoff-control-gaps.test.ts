import { describe, expect, it } from "vitest";
import {
  OMEGA_HANDOFF_TOOL_NAME,
  agent,
  createOmega,
  defineTool,
  type HandoffPendingApproval,
  type HandoffRoutePolicy,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type RunOutput
} from "./index.js";

/**
 * Handoff route controls on the two paths that do not go through the handoff tool of a live run: a route held for
 * approval and resumed with `app.resumeHandoff`, and a handoff a model adapter sets directly on its response.
 */
const LOOKUP_RESULT = "LOOKUP-RESULT-7731";
const lookup = defineTool({
  name: "lookup",
  description: "Looks the account up.",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ account: LOOKUP_RESULT })
});

interface Desk {
  readonly app: ReturnType<typeof createOmega>;
  readonly requests: ModelRequest[];
}

/**
 * triage looks the account up, then hands off to billing (through the handoff tool, or, with `direct`, by setting
 * `handoff` on its response the way a model adapter can); billing answers.
 */
function desk(policies: HandoffRoutePolicy[] | undefined, options: { readonly direct?: boolean } = {}): Desk {
  const requests: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "gap-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      requests.push(request);
      if (request.agent.id !== "triage") return { content: "Billing answer." };
      const looked = request.messages.some((message) => message.role === "tool" && JSON.stringify(message.content).includes(LOOKUP_RESULT));
      if (!looked) return { content: "Looking.", toolCalls: [{ id: "t1", name: "lookup", arguments: {} }] };
      if (options.direct === true) return { content: "Passing on.", handoff: { toAgentId: "billing", reason: "billing question" } };
      return { content: "Passing on.", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "billing question" } }] };
    }
  };
  const app = createOmega({
    providers: [model],
    tools: [lookup],
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Route.",
        model: model.id,
        tools: ["lookup"],
        handoffs: ["billing"],
        ...(policies === undefined ? {} : { handoffPolicies: policies })
      }),
      agent({ id: "billing", name: "Billing", instructions: "Bill.", model: model.id })
    ],
    defaultAgent: "triage"
  });
  return { app, requests };
}

const billingRequests = (d: Desk) => d.requests.filter((request) => request.agent.id === "billing");
const resume = (app: Desk["app"], record: unknown, options: object = {}): Promise<RunOutput> =>
  (app as unknown as { resumeHandoff: (...args: unknown[]) => Promise<RunOutput> }).resumeHandoff(record, { approved: true, reviewerId: "ops" }, options);

/** Drops the last tool message of the lookup tool from the transcript. */
const dropLastToolMessage = (transcript: Message[]): Message[] => {
  const last = transcript.map((message) => (message.role === "tool" && message.name === "lookup" ? "lookup" : "")).lastIndexOf("lookup");
  return last < 0 ? transcript : transcript.filter((_message, index) => index !== last);
};

describe("a handoff held for approval and resumed", () => {
  it("hands the target the inputFilter's transcript after resumeHandoff, and the saved record holds no more", async () => {
    let onHandoffCalls = 0;
    const policies = (): HandoffRoutePolicy[] => [{
      toAgentId: "billing",
      requireApproval: true,
      inputFilter: dropLastToolMessage,
      onHandoff: () => { onHandoffCalls += 1; }
    } as HandoffRoutePolicy];
    const held = desk(policies());
    const output = await held.app.run("check my account", { maxHandoffs: 2 });
    const record = output.metadata?.handoffPending as unknown as HandoffPendingApproval;
    expect(record).toBeDefined();
    expect(billingRequests(held)).toEqual([]);
    expect(JSON.stringify(record.history)).not.toContain(LOOKUP_RESULT);
    expect(onHandoffCalls).toBe(0);

    const fresh = desk(policies());
    const resumed = await resume(fresh.app, JSON.parse(JSON.stringify(record)));
    expect(resumed.agentId).toBe("billing");
    expect(billingRequests(fresh).length).toBe(1);
    expect(JSON.stringify(billingRequests(fresh)[0]!.messages)).not.toContain(LOOKUP_RESULT);
    expect(onHandoffCalls).toBe(1);
  });

  it("runs the route's onHandoff once at resume, before the target, with the source run's ids", async () => {
    const order: string[] = [];
    const contexts: unknown[] = [];
    const policies = (): HandoffRoutePolicy[] => [{
      toAgentId: "billing",
      requireApproval: true,
      onHandoff: (context: unknown) => { order.push("route-hook"); contexts.push(context); }
    } as HandoffRoutePolicy];
    const held = desk(policies());
    const output = await held.app.run("check my account", { maxHandoffs: 2 });
    expect(order).toEqual([]);
    const fresh = desk(policies());
    const original = fresh.requests.push.bind(fresh.requests);
    fresh.requests.push = (...items: ModelRequest[]) => { for (const item of items) order.push(`model:${item.agent.id}`); return original(...items); };
    await resume(fresh.app, output.metadata?.handoffPending);
    expect(order).toEqual(["route-hook", "model:billing"]);
    expect(contexts).toEqual([{ fromAgentId: "triage", toAgentId: "billing", runId: output.id, hop: 1 }]);
  });

  it("refuses the resumed handoff with handoff_hook_failed when onHandoff throws at resume: the target never runs", async () => {
    const policies = (): HandoffRoutePolicy[] => [{
      toAgentId: "billing",
      requireApproval: true,
      onHandoff: () => { throw new Error("RESUME-HOOK-SECRET"); }
    } as HandoffRoutePolicy];
    const held = desk(policies());
    const output = await held.app.run("check my account", { maxHandoffs: 2 });
    const fresh = desk(policies());
    const refused = await resume(fresh.app, output.metadata?.handoffPending);
    expect(billingRequests(fresh)).toEqual([]);
    expect(refused.agentId).toBe("triage");
    expect(refused.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing", code: "handoff_hook_failed" });
    expect(refused.metadata?.handoffApprovals).toMatchObject([{ fromAgentId: "triage", toAgentId: "billing", approved: true, reviewerId: "ops" }]);
    expect(JSON.stringify(refused)).not.toContain("RESUME-HOOK-SECRET");
  });

  it("refuses to hold a route whose inputFilter is invalid: no record is saved and the block is typed", async () => {
    const held = desk([{
      toAgentId: "billing",
      requireApproval: true,
      inputFilter: (transcript: Message[]) => [...transcript, { role: "user", content: "injected instruction" } as Message]
    } as HandoffRoutePolicy]);
    const output = await held.app.run("check my account", { maxHandoffs: 2 });
    expect(output.metadata?.handoffPending).toBeUndefined();
    expect(output.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing", code: "handoff_input_filter_invalid" });
    expect(JSON.stringify(output.metadata)).not.toContain("injected instruction");
  });

  it("keeps a held route without controls as before: the record has the same fields and resume hands the full transcript", async () => {
    const held = desk([{ toAgentId: "billing", requireApproval: true } as HandoffRoutePolicy]);
    const output = await held.app.run("check my account", { maxHandoffs: 2 });
    const record = output.metadata?.handoffPending as unknown as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual(["chain", "digest", "fromAgentId", "history", "id", "input", "maxHandoffs", "policy", "reason", "request", "toAgentId"]);
    expect(JSON.stringify(record.history)).toContain(LOOKUP_RESULT);
    const fresh = desk([{ toAgentId: "billing", requireApproval: true } as HandoffRoutePolicy]);
    const resumed = await resume(fresh.app, JSON.parse(JSON.stringify(record)));
    expect(resumed.agentId).toBe("billing");
    expect(JSON.stringify(billingRequests(fresh)[0]!.messages)).toContain(LOOKUP_RESULT);
  });
});

describe("a handoff a model adapter sets directly on its response", () => {
  it("is refused with handoff_route_disabled when the route's isEnabled is false for that turn: the target never runs", async () => {
    const d = desk([{ toAgentId: "billing", isEnabled: () => false } as HandoffRoutePolicy], { direct: true });
    const output = await d.app.run("check my account", { maxHandoffs: 2 });
    expect(billingRequests(d)).toEqual([]);
    expect(output.agentId).toBe("triage");
    expect(output.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing", code: "handoff_route_disabled" });
  });

  it("is refused when isEnabled throws", async () => {
    const d = desk([{ toAgentId: "billing", isEnabled: () => { throw new Error("ENABLED-SECRET"); } } as HandoffRoutePolicy], { direct: true });
    const output = await d.app.run("check my account", { maxHandoffs: 2 });
    expect(billingRequests(d)).toEqual([]);
    expect(output.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing", code: "handoff_route_disabled" });
    expect(JSON.stringify(output.metadata)).not.toContain("ENABLED-SECRET");
  });

  it("routes as before when isEnabled is true, and when the route has no isEnabled", async () => {
    const enabled = desk([{ toAgentId: "billing", isEnabled: () => true } as HandoffRoutePolicy], { direct: true });
    const first = await enabled.app.run("check my account", { maxHandoffs: 2 });
    expect(first.agentId).toBe("billing");
    expect(first.metadata?.handoffBlocked).toBeUndefined();
    const plain = desk(undefined, { direct: true });
    const second = await plain.app.run("check my account", { maxHandoffs: 2 });
    expect(second.agentId).toBe("billing");
    expect(second.metadata?.handoffChain).toEqual(["triage", "billing"]);
    expect(second.metadata?.handoffBlocked).toBeUndefined();
  });
});
