import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { OMEGA_HANDOFF_TOOL_NAME, agent, createOmega, type ModelProvider, type ModelRequest } from "./index.js";

describe("app.run handoff routing", () => {
  it("does not route a provider-set handoff from an agent that declares no handoffs", async () => {
    const model: ModelProvider = {
      id: "mock-handoff",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.agent.id === "billing") return { content: "billing answered" };
        return { content: "Passing on.", handoff: { toAgentId: "billing", reason: "billing question" } };
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id }),
        agent({ id: "billing", name: "Billing", instructions: "Fix billing.", model: model.id })
      ],
      defaultAgent: "triage"
    });
    const output = await app.run("I was charged twice.", { maxHandoffs: 1 });
    expect(output.agentId).toBe("triage");
    expect(output.handoff?.toAgentId).toBe("billing");
    expect(output.metadata?.handoffChain).toBeUndefined();
    expect(output.metadata?.handoffBlocked).toEqual({
      toAgentId: "billing",
      reason: "Handoff target billing is not in triage's handoffs allowlist; app.run does not route it."
    });
  });

  it("a routed hop stores the customer's words with the handoff note, and the target model is shown them", async () => {
    const shown: string[] = [];
    const model: ModelProvider = {
      id: "desk-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.agent.id === "billing") {
          const last = request.messages.at(-1);
          shown.push(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content));
          return { content: "I have refunded the second charge." };
        }
        return {
          content: "Passing you to billing.",
          toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "double charge" } }]
        };
      }
    };
    const store = new InMemoryMemoryStore();
    const app = createOmega({
      providers: [model],
      memory: store,
      agents: [
        agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, handoffs: ["billing"], memory: "session" }),
        agent({ id: "billing", name: "Billing", instructions: "Fix billing.", model: model.id, memory: "session" })
      ]
    });
    await app.run("triage", "My card ending 4242 was charged twice.", { sessionId: "chat-9", userId: "alice", maxHandoffs: 1 });
    const stored = (await store.list()).map((record) => `${record.agentId}: ${record.content}`);
    const billingTurn = stored.find((line) => line.startsWith("billing:") && !line.includes("refunded"));
    expect(billingTurn).toContain("My card ending 4242 was charged twice.");
    expect(billingTurn).toContain("double charge");
    expect(shown[0]).toContain("My card ending 4242 was charged twice.");
  });

  it.each([
    ["no memory", undefined],
    ["session memory", "session"]
  ] as const)("a multi-hop chain carries an attachment once and the original request once in each hop's history (%s)", async (_label, memory) => {
    const requests = new Map<string, ModelRequest>();
    const next: Record<string, string> = { intake: "billing", billing: "refunds" };
    const model: ModelProvider = {
      id: "chain-model",
      supports: ["text", "image"],
      async generate(request: ModelRequest) {
        // A snapshot: the runtime goes on appending to the request's message list after the call.
        requests.set(request.agent.id, { ...request, messages: [...request.messages] });
        const target = next[request.agent.id];
        if (target === undefined) return { content: "Refund issued." };
        return {
          content: `Passing to ${target}.`,
          toolCalls: [{ id: `h-${request.agent.id}`, name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: target, reason: `over to ${target}` } }]
        };
      }
    };
    const withMemory = memory !== undefined ? { memory } : {};
    const app = createOmega({
      providers: [model],
      ...(memory !== undefined ? { memory: new InMemoryMemoryStore() } : {}),
      agents: [
        agent({ id: "intake", name: "Intake", instructions: "Route.", model: model.id, handoffs: ["billing"], ...withMemory }),
        agent({ id: "billing", name: "Billing", instructions: "Route.", model: model.id, handoffs: ["refunds"], ...withMemory }),
        agent({ id: "refunds", name: "Refunds", instructions: "Refund.", model: model.id, ...withMemory })
      ]
    });
    const output = await app.run(
      "intake",
      [
        { type: "text", text: "I was charged twice for this receipt." },
        { type: "image", url: "https://files.example/receipt.png", mimeType: "image/png" }
      ],
      { maxHandoffs: 2, ...(memory !== undefined ? { sessionId: "chat-1", userId: "alice" } : {}) }
    );
    expect(output.metadata?.handoffChain).toEqual(["intake", "billing", "refunds"]);
    const messages = requests.get("refunds")?.messages ?? [];
    const serialized = (message: (typeof messages)[number]) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    const occurrences = (text: string, list: typeof messages) => list.filter((message) => serialized(message).includes(text)).length;
    const hopTurn = messages.at(-1);
    const history = messages.slice(0, -1);
    // The image travels once, in the customer's own turn; the hop turn names it instead of sending it again.
    expect(occurrences("receipt.png", messages)).toBe(1);
    expect(typeof hopTurn?.content).toBe("string");
    expect(hopTurn?.content).toContain("Original request: I was charged twice for this receipt.");
    expect(hopTurn?.content).toContain("over to refunds");
    // The earlier hop's turn is kept as its handoff note only, so the request does not pile up hop by hop.
    expect(occurrences("I was charged twice for this receipt.", history)).toBe(1);
    expect(history.some((message) => message.role === "user" && serialized(message).includes("over to billing"))).toBe(true);
  });
});

describe("app.run handoff routes without returnToSource", () => {
  it("a route without returnToSource ends on the specialist answer as before", async () => {
    const leads: ModelRequest[] = [];
    const model: ModelProvider = {
      id: "no-return-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.agent.id === "researcher") return { content: "Paris is the capital of France." };
        leads.push(request);
        return {
          content: "",
          toolCalls: [{ id: "to-researcher", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "researcher", reason: "Find the capital." } }]
        };
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ id: "lead", name: "Lead", instructions: "Lead.", model: model.id, tools: [], handoffs: ["researcher"],
          handoffPolicies: [{ toAgentId: "researcher", contextMode: "full" }] }),
        agent({ id: "researcher", name: "Researcher", instructions: "Research.", model: model.id, tools: [] })
      ]
    });
    const out = await app.run("lead", "Which city is the capital of France?", { maxHandoffs: 2 });
    expect(out.metadata?.handoffChain).toEqual(["lead", "researcher"]);
    expect(out.agentId).toBe("researcher");
    expect(out.content).toBe("Paris is the capital of France.");
    expect(leads).toHaveLength(1);
    expect(out.metadata !== undefined && Object.hasOwn(out.metadata, "handoffReturn")).toBe(false);
  });
});
