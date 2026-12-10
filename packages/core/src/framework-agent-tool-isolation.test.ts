import { describe, expect, it } from "vitest";
import { OMEGA_HANDOFF_TOOL_NAME, agent, createOmega, tool, type ModelProvider, type ModelRequest } from "./index.js";

/** A tool declared on one agent is offered to that agent only, and only that agent can run it. */
describe("agent tool isolation in an app", () => {
  const secret = tool({ name: "lookup_account", description: "Look up an account.", inputSchema: { accountId: "string" }, execute: ({ accountId }: { accountId: string }) => ({ accountId, balance: 42 }) });

  it("with tools: [] an agent is not offered a registered tool, and refuses a call from an agent that does not", async () => {
    const offered: Record<string, string[]> = {};
    const model: ModelProvider = {
      id: "iso",
      supports: ["text"],
      async generate(request: ModelRequest) {
        const id = request.agent.id;
        offered[id] = (request.tools ?? []).map((t) => t.name);
        if (id === "triage" && request.messages.every((m) => m.role !== "tool")) {
          // a model that tries a tool it was never offered
          return { content: "", toolCalls: [{ id: "c1", name: "lookup_account", arguments: { accountId: "A" } }] };
        }
        return { content: `${id} done` };
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [], handoffs: ["billing"] }),
        agent({ id: "billing", name: "Billing", instructions: "Bill.", model: model.id, tools: [secret] })
      ],
      defaultAgent: "triage"
    });
    const out = await app.run("hello", { maxHandoffs: 1 });
    expect(offered.triage).toContain(OMEGA_HANDOFF_TOOL_NAME);
    expect(offered.triage).not.toContain("lookup_account");
    const ran = out.toolResults.find((r) => r.name === "lookup_account");
    expect(ran).toBeDefined();
    expect(ran?.ok).toBe(false);
    // refused by the allowlist guard, not merely unknown: the tool IS registered on the app
    expect(JSON.stringify(ran)).toMatch(/runtimeToolDenied|allow|not (permitted|allowed)/i);
  });

  it("after a handoff the target is offered the tool and can run it", async () => {
    const offered: Record<string, string[]> = {};
    const model: ModelProvider = {
      id: "iso2",
      supports: ["text"],
      async generate(request: ModelRequest) {
        const id = request.agent.id;
        offered[id] = (request.tools ?? []).map((t) => t.name);
        const used = request.messages.some((m) => m.role === "tool" && JSON.stringify(m.content).includes("balance"));
        if (id === "triage") return { content: "", toolCalls: [{ id: "h", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "bill" } }] };
        if (!used) return { content: "", toolCalls: [{ id: "c1", name: "lookup_account", arguments: { accountId: "A" } }] };
        return { content: "billing done" };
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [], handoffs: ["billing"] }),
        agent({ id: "billing", name: "Billing", instructions: "Bill.", model: model.id, tools: [secret] })
      ],
      defaultAgent: "triage"
    });
    const out = await app.run("hello", { maxHandoffs: 1 });
    expect(offered.billing).toContain("lookup_account");
    expect(out.agentId).toBe("billing");
    expect(out.toolResults.find((r) => r.name === "lookup_account")?.ok).toBe(true);
  });
});
