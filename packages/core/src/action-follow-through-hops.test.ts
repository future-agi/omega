import { expect, it } from "vitest";
import { agent, createOmega, OMEGA_HANDOFF_TOOL_NAME, type ModelProvider, type ModelRequest } from "./index.js";

const question = "Found record 7. Shall I run update_record?";

it.each(["return-full", "return-last", "forward-last", "provider-handoff"] as const)(
  "a %s hop is not a user reply to a proposal", async (shape) => {
    const returning = shape.startsWith("return");
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = { id: "route-model", supports: ["text"], async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      if (requests.length === 1) {
        const content = returning ? "" : question;
        return shape === "provider-handoff" ? { content, handoff: { toAgentId: "researcher", reason: "Review." } }
          : { content, toolCalls: [{ id: "route", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "researcher", reason: "Review." } }] };
      }
      return { content: returning && request.agent.id === "researcher" ? question : "Noted." };
    } };
    const app = createOmega({ providers: [provider], streaming: "off", autoTracing: false,
      tools: [{ name: "update_record", description: "Update the record.", mutating: true,
        inputSchema: { type: "object" }, execute: () => ({ updated: true }) }],
      agents: [agent({ id: "lead", instructions: "Lead.", model: provider.id, tools: ["update_record"], handoffs: ["researcher"],
        handoffPolicies: [{ toAgentId: "researcher", returnToSource: returning, contextMode: shape.endsWith("last") ? "last" : "full" }] }),
      agent({ id: "researcher", instructions: "Research.", model: provider.id, tools: ["update_record"] })] });
    await app.run("lead", "Check the record.", { maxHandoffs: 2 });
    expect(requests.map((r) => r.agent.id)).toEqual(returning ? ["lead", "researcher", "lead"] : ["lead", "researcher"]);
    for (const request of requests.slice(1)) expect(request.messages.at(-1)?.metadata?.runtimeContinuation).toBe("handoff");
  }
);
