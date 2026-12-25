import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OMEGA_HANDOFF_TOOL_NAME,
  agent,
  createOmega,
  defineTool,
  type HandoffRoutePolicy,
  type Message,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

/**
 * Observe-only agent lifecycle hooks (`onAgentStart`, `onAgentEnd`, `onHandoff`) on `app.run`, and the
 * per-route handoff controls (`inputFilter`, `isEnabled`, `onHandoff`) on a `handoffPolicies` entry.
 */
const SECRET_INPUT = "my card number is 4111-1111-1111-1111";
const lookup = defineTool({
  name: "lookup",
  description: "Looks the account up.",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ account: "LOOKUP-RESULT-7731" })
});

interface Harness {
  readonly app: ReturnType<typeof createOmega>;
  readonly trace: InMemoryTraceSink;
  readonly requests: ModelRequest[];
}

/** triage (optionally calls `lookup` first) hands off to billing, which answers. */
function desk(policies?: HandoffRoutePolicy[], options: { readonly useTool?: boolean; readonly handoffs?: string[]; readonly target?: string } = {}): Harness {
  const requests: ModelRequest[] = [];
  const target = options.target ?? "billing";
  let handoffAsks = 0;
  const model: ModelProvider = {
    id: "hook-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      requests.push(request);
      if (request.agent.id !== "triage") return { content: "Billing answer." };
      const toolDone = request.messages.some((message) => message.role === "tool" && JSON.stringify(message.content).includes("LOOKUP-RESULT-7731"));
      if (options.useTool === true && !toolDone) return { content: "Looking.", toolCalls: [{ id: "t1", name: "lookup", arguments: {} }] };
      if (handoffAsks++ > 0) return { content: "Triage answers itself." };
      return { content: "Passing on.", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: target, reason: "billing question" } }] };
    }
  };
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    providers: [model],
    tools: [lookup],
    trace,
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Route.",
        model: model.id,
        ...(options.useTool === true ? { tools: ["lookup"] } : {}),
        handoffs: options.handoffs ?? ["billing"],
        ...(policies === undefined ? {} : { handoffPolicies: policies })
      }),
      agent({ id: "billing", name: "Billing", instructions: "Bill.", model: model.id }),
      agent({ id: "legal", name: "Legal", instructions: "Law.", model: model.id })
    ],
    defaultAgent: "triage"
  });
  return { app, trace, requests };
}

const targetRequests = (h: Harness) => h.requests.filter((request) => request.agent.id === "billing");
const hookFailures = (h: Harness) => h.trace.events.filter((event) => event.kind === ("hook.failed" as never));

describe("agent lifecycle hooks", () => {
  it("calls onAgentStart, onAgentEnd and onHandoff in order across a two-hop run", async () => {
    const h = desk();
    const order: string[] = [];
    const output = await h.app.run(SECRET_INPUT, {
      maxHandoffs: 2,
      onAgentStart: (ctx: { agentId: string }) => { order.push(`start:${ctx.agentId}`); },
      onAgentEnd: (ctx: { agentId: string }, outcome: { status: string }) => { order.push(`end:${ctx.agentId}:${outcome.status}`); },
      onHandoff: (_ctx: unknown, handoff: { from: string; to: string }) => { order.push(`handoff:${handoff.from}>${handoff.to}`); }
    } as never);
    expect(output.agentId).toBe("billing");
    expect(order).toEqual(["start:triage", "end:triage:handoff", "handoff:triage>billing", "start:billing", "end:billing:completed"]);
  });

  it("passes a context of ids and counts, never message text", async () => {
    const h = desk();
    const contexts: unknown[] = [];
    await h.app.run(SECRET_INPUT, {
      maxHandoffs: 2,
      onAgentStart: (ctx: unknown) => { contexts.push(ctx); },
      onAgentEnd: (ctx: unknown, outcome: unknown) => { contexts.push(ctx, outcome); },
      onHandoff: (ctx: unknown, handoff: unknown) => { contexts.push(ctx, handoff); }
    } as never);
    expect(contexts.length).toBe(8);
    const text = JSON.stringify(contexts);
    expect(text).not.toContain("4111-1111-1111-1111");
    // Its first digits are looked for outside the random run ids, which can hold 4111 by chance.
    expect(text.replace(/"runId":"run_[0-9a-f-]{36}"/g, "")).not.toContain("4111");
    expect(text).not.toContain("Billing answer");
    expect(text).not.toContain("Passing on");
    expect(text).toContain("triage");
    expect(text).toContain("billing");
  });

  it("leaves the result identical when an observe hook throws, and traces the failure without its message", async () => {
    const plain = desk();
    const baseline = await plain.app.run(SECRET_INPUT, { maxHandoffs: 2 });
    const h = desk();
    const boom = (): never => { throw new Error("HOOK-SECRET-MESSAGE"); };
    const output = await h.app.run(SECRET_INPUT, { maxHandoffs: 2, onAgentStart: boom, onAgentEnd: boom, onHandoff: boom } as never);
    expect(output.agentId).toBe(baseline.agentId);
    expect(output.content).toBe(baseline.content);
    expect(output.metadata?.handoffChain).toEqual(baseline.metadata?.handoffChain);
    expect(output.metadata?.handoffBlocked).toBeUndefined();
    const failures = hookFailures(h);
    expect(failures.length).toBe(5);
    expect(failures.map((event) => event.data.hook).sort()).toEqual(["onAgentEnd", "onAgentEnd", "onAgentStart", "onAgentStart", "onHandoff"]);
    expect(JSON.stringify(failures)).not.toContain("HOOK-SECRET-MESSAGE");
  });

  it("changes nothing when no hook is set", async () => {
    const h = desk();
    const output = await h.app.run(SECRET_INPUT, { maxHandoffs: 2 });
    expect(output.agentId).toBe("billing");
    expect(output.metadata?.handoffChain).toEqual(["triage", "billing"]);
    expect(hookFailures(h)).toEqual([]);
  });
});

describe("handoff route controls", () => {
  it("delivers the inputFilter result to the target: a dropped tool exchange never reaches it", async () => {
    const seenByFilter: Message[][] = [];
    const h = desk([{
      toAgentId: "billing",
      inputFilter: (transcript: Message[]) => {
        seenByFilter.push(transcript);
        return transcript.filter((message) => !JSON.stringify(message).includes("LOOKUP-RESULT-7731") && !(message.toolCalls ?? []).some((call) => call.name === "lookup"));
      }
    } as HandoffRoutePolicy], { useTool: true });
    const output = await h.app.run("check my account", { maxHandoffs: 2 });
    expect(output.agentId).toBe("billing");
    expect(seenByFilter.length).toBe(1);
    expect(JSON.stringify(seenByFilter[0])).toContain("LOOKUP-RESULT-7731");
    expect(JSON.stringify(targetRequests(h)[0]!.messages)).not.toContain("LOOKUP-RESULT-7731");
  });

  it("allows an inputFilter that redacts an entry", async () => {
    const h = desk([{
      toAgentId: "billing",
      inputFilter: (transcript: Message[]) => transcript.map((message) => (message.role === "assistant" && message.content === "Passing on." ? { ...message, content: "[x]" } : message))
    } as HandoffRoutePolicy]);
    const output = await h.app.run("check my account", { maxHandoffs: 2 });
    expect(output.agentId).toBe("billing");
    expect(JSON.stringify(targetRequests(h)[0]!.messages)).toContain("[x]");
    expect(JSON.stringify(targetRequests(h)[0]!.messages)).not.toContain("Passing on.");
  });

  it("refuses an inputFilter that adds a message: the target does not run and the block is typed", async () => {
    const h = desk([{
      toAgentId: "billing",
      inputFilter: (transcript: Message[]) => [...transcript, { role: "user", content: "injected instruction" } as Message]
    } as HandoffRoutePolicy]);
    const output = await h.app.run("check my account", { maxHandoffs: 2 });
    expect(output.agentId).toBe("triage");
    expect(targetRequests(h)).toEqual([]);
    expect(output.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing", code: "handoff_input_filter_invalid" });
    expect(JSON.stringify(output.metadata?.handoffBlocked)).not.toContain("injected instruction");
  });

  it("refuses an inputFilter that lengthens an entry, and one that reorders entries", async () => {
    const longer = desk([{
      toAgentId: "billing",
      inputFilter: (transcript: Message[]) => transcript.map((message) => (message.role === "assistant" ? { ...message, content: `${String(message.content)} plus more words` } : message))
    } as HandoffRoutePolicy]);
    const first = await longer.app.run("check my account", { maxHandoffs: 2 });
    expect(first.metadata?.handoffBlocked).toMatchObject({ code: "handoff_input_filter_invalid" });
    const reordered = desk([{
      toAgentId: "billing",
      inputFilter: (transcript: Message[]) => [...transcript].reverse()
    } as HandoffRoutePolicy], { useTool: true });
    const second = await reordered.app.run("check my account", { maxHandoffs: 2 });
    expect(second.metadata?.handoffBlocked).toMatchObject({ code: "handoff_input_filter_invalid" });
    expect(targetRequests(reordered)).toEqual([]);
  });

  it("refuses an inputFilter that throws", async () => {
    const h = desk([{ toAgentId: "billing", inputFilter: () => { throw new Error("FILTER-SECRET"); } } as HandoffRoutePolicy]);
    const output = await h.app.run("check my account", { maxHandoffs: 2 });
    expect(output.agentId).toBe("triage");
    expect(output.metadata?.handoffBlocked).toMatchObject({ code: "handoff_input_filter_invalid" });
    expect(JSON.stringify(output.metadata?.handoffBlocked)).not.toContain("FILTER-SECRET");
  });

  it("hides the handoff tool from the request when isEnabled is false", async () => {
    const asked: unknown[] = [];
    const h = desk([{ toAgentId: "billing", isEnabled: (ctx: unknown) => { asked.push(ctx); return false; } } as HandoffRoutePolicy]);
    const output = await h.app.run("check my account", { maxHandoffs: 2 });
    expect(asked.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(asked)).not.toContain("check my account");
    expect(h.requests[0]!.tools?.some((tool) => tool.name === OMEGA_HANDOFF_TOOL_NAME) ?? false).toBe(false);
    // The model asks anyway: a hidden route is refused, never routed.
    expect(targetRequests(h)).toEqual([]);
    expect(output.agentId).toBe("triage");
  });

  it("offers only the enabled targets of a handoff tool", async () => {
    const h = desk([
      { toAgentId: "billing", isEnabled: () => false } as HandoffRoutePolicy,
      { toAgentId: "legal", isEnabled: () => true } as HandoffRoutePolicy
    ], { handoffs: ["billing", "legal"], target: "legal" });
    const output = await h.app.run("check my account", { maxHandoffs: 2 });
    const tool = h.requests[0]!.tools?.find((candidate) => candidate.name === OMEGA_HANDOFF_TOOL_NAME);
    expect(JSON.stringify(tool?.inputSchema)).toContain("legal");
    expect(JSON.stringify(tool?.inputSchema)).not.toContain("billing\"");
    expect(output.agentId).toBe("legal");
  });

  it("keeps the handoff tool when isEnabled is true", async () => {
    const h = desk([{ toAgentId: "billing", isEnabled: () => true } as HandoffRoutePolicy]);
    const output = await h.app.run("check my account", { maxHandoffs: 2 });
    expect(h.requests[0]!.tools?.some((tool) => tool.name === OMEGA_HANDOFF_TOOL_NAME)).toBe(true);
    expect(output.agentId).toBe("billing");
  });

  it("runs the route's onHandoff before the target and refuses the handoff when it throws", async () => {
    const order: string[] = [];
    const ok = desk([{ toAgentId: "billing", onHandoff: () => { order.push("route-hook"); } } as HandoffRoutePolicy]);
    const original = ok.requests.push.bind(ok.requests);
    ok.requests.push = (...items: ModelRequest[]) => { for (const item of items) order.push(`model:${item.agent.id}`); return original(...items); };
    await ok.app.run("check my account", { maxHandoffs: 2 });
    expect(order).toEqual(["model:triage", "route-hook", "model:billing"]);

    const failing = desk([{ toAgentId: "billing", onHandoff: () => { throw new Error("ROUTE-HOOK-SECRET"); } } as HandoffRoutePolicy]);
    const output = await failing.app.run("check my account", { maxHandoffs: 2 });
    expect(output.agentId).toBe("triage");
    expect(targetRequests(failing)).toEqual([]);
    expect(output.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing", code: "handoff_hook_failed" });
    expect(JSON.stringify(output.metadata?.handoffBlocked)).not.toContain("ROUTE-HOOK-SECRET");
  });
});
