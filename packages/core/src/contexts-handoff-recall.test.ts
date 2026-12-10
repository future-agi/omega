import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { OMEGA_HANDOFF_TOOL_NAME, agent, createOmega, type ModelProvider, type ModelRequest } from "./index.js";

// A handoff target recalls the session records of the agents the conversation came through, but only the ones
// its own history does not already carry.
function desk() {
  const seen: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "desk-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      seen.push({ ...request, messages: [...request.messages] });
      if (request.agent.id === "triage") {
        return { content: "Passing you on.", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "charge question" } }] };
      }
      return { content: "Looked into it." };
    }
  };
  const memory = new InMemoryMemoryStore();
  const policy = { memory: "session" as const };
  const app = createOmega({
    providers: [model],
    memory,
    agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, handoffs: ["billing"], ...policy }),
      agent({ id: "billing", name: "Billing", instructions: "Fix billing.", model: model.id, ...policy })
    ]
  });
  return { app, seen, memory };
}
const ID = { sessionId: "s-1", userId: "alice" };
const systemOf = (request: ModelRequest | undefined): string =>
  (request?.messages ?? []).filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");

describe("handoff target recall", () => {
  it("recalls what the earlier agent stored in an EARLIER turn of the session", async () => {
    const { app, seen } = desk();
    await app.run("triage", "My card ending 4242 was charged twice.", { ...ID, maxHandoffs: 1 });
    seen.length = 0;
    const second = await app.run("triage", "Please re-check the refund on my card.", { ...ID, maxHandoffs: 1 });
    expect(second.metadata?.handoffChain).toEqual(["triage", "billing"]);
    const billingSystem = systemOf(seen.find((request) => request.agent.id === "billing"));
    expect(billingSystem).toContain("My card ending 4242 was charged twice.");
    expect(new Set((second.memoriesRecalled ?? []).map((record) => record.agentId))).toContain("triage");
  });

  it("does not recall a record the hop already carries, so the request is not said twice", async () => {
    const { app, seen } = desk();
    await app.run("triage", "My card ending 4242 was charged twice.", { ...ID, maxHandoffs: 1 });
    const billing = seen.find((request) => request.agent.id === "billing")!;
    // everything before the hop's own turn (which names the original request once, by design)
    const everything = billing.messages.slice(0, -1).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    expect(everything.split("My card ending 4242 was charged twice.").length - 1).toBe(1);
  });

  it("a direct run of the second agent still recalls only its own records (no chain, no upstream)", async () => {
    const { app } = desk();
    await app.run("triage", "My card ending 4242 was charged twice.", { ...ID, maxHandoffs: 1 });
    const direct = await app.run("billing", "Was my card ending 4242 charged twice?", ID);
    expect(new Set((direct.memoriesRecalled ?? []).map((record) => record.agentId))).not.toContain("triage");
  });

  it("a caller cannot name other agents' records by passing metadata.handoffFrom itself", async () => {
    const { app } = desk();
    await app.run("triage", "My card ending 4242 was charged twice.", { ...ID, maxHandoffs: 1 });
    const forged = await app.run("billing", "Was my card ending 4242 charged twice?", { ...ID, metadata: { handoffFrom: ["triage"] } });
    expect(new Set((forged.memoriesRecalled ?? []).map((record) => record.agentId))).not.toContain("triage");
  });
});
