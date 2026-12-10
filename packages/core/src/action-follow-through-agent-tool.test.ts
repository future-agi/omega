// Deterministic runtime tests with scripted models, not live-provider or external benchmark evidence.
// A createAgentTool delegation is lead-authored, so a thread-mode child does not read it as the user's reply.
import { describe, expect, it } from "vitest";
import { agent, createAgentTool, createOmega, runAgent, type ModelProvider, type ToolDefinition } from "./index.js";

const inputSchema = { type: "object", properties: { question: { type: "string" } }, required: ["question"] };

function writerTool(writes: number[]): ToolDefinition {
  return { name: "update_record", description: "Update the record.", mutating: true, inputSchema: { type: "object" },
    annotations: { approval: { mode: "never" } }, execute: () => { writes.push(1); return { updated: true }; } } as ToolDefinition;
}

/** The analyst proposes update_record for "Check record 7", acts on a follow-through note, and summarises otherwise. */
function analystModel(counts: { requests: number; notes: number }): ModelProvider {
  return { id: "analyst-model", supports: ["text", "tools", "json"], async generate(request) {
    counts.requests += 1;
    const last = request.messages.at(-1);
    if (last?.role === "user" && last.metadata?.["runtimeContinuation"] === "action_follow_through") {
      counts.notes += 1;
      return { content: "", toolCalls: [{ id: `write-${counts.notes}`, name: "update_record", arguments: { id: 7 } }] };
    }
    if (last?.role === "tool") return { content: "Updated." };
    const text = typeof last?.content === "string" ? last.content : "";
    return { content: text.includes("record 7") ? "Found record 7. Shall I run update_record?" : "Record 8 is current." };
  } };
}

/** The lead delegates its input to ask_analyst once per run, then answers. */
function leadModel(): ModelProvider {
  return { id: "lead-model", supports: ["text", "tools", "json"], async generate(request) {
    const last = request.messages.at(-1);
    if (last?.role === "tool") return { content: "Lead done." };
    const question = typeof last?.content === "string" ? last.content : "";
    return { content: "", toolCalls: [{ id: `ask-${request.messages.length}`, name: "ask_analyst", arguments: { question } }] };
  } };
}

const toolBase = { name: "ask_analyst", description: "Ask the analyst.", inputSchema, memoryMode: "thread" as const,
  mapInput: (input: { question?: unknown }) => String(input.question), selectOutput: (output: { content: unknown }) => String(output.content) };

describe("createAgentTool delegation in thread mode (A-F7)", () => {
  it("app path: a second delegation is not the user's reply to the analyst's proposal", async () => {
    const writes: number[] = [], counts = { requests: 0, notes: 0 };
    const analyst = analystModel(counts), lead = leadModel();
    const analystApp = createOmega({ providers: [analyst], streaming: "off", autoTracing: false, tools: [writerTool(writes)],
      agents: [agent({ id: "analyst", instructions: "Analyse records.", model: analyst.id, tools: ["update_record"], memory: false })] });
    const askAnalyst = createAgentTool({ ...toolBase, app: analystApp, agentId: "analyst" });
    const leadApp = createOmega({ providers: [lead], streaming: "off", autoTracing: false, tools: [askAnalyst],
      agents: [agent({ id: "lead", instructions: "Delegate.", model: lead.id, tools: ["ask_analyst"], memory: false })] });
    await leadApp.run("lead", { input: "Check record 7.", sessionId: "lead-thread" });
    await leadApp.run("lead", { input: "Now just summarise record 8.", sessionId: "lead-thread" });
    expect({ requests: counts.requests, notes: counts.notes, writes: writes.length }).toEqual({ requests: 2, notes: 0, writes: 0 });
  });

  it("agent path: a second delegation is not the user's reply to the analyst's proposal", async () => {
    const writes: number[] = [], counts = { requests: 0, notes: 0 };
    const analyst = analystModel(counts), lead = leadModel();
    const askAnalyst = createAgentTool({ ...toolBase,
      agent: { name: "Analyst", instructions: "Analyse records.", model: analyst.id, tools: [writerTool(writes)] },
      options: { providers: [analyst], autoTracing: false } });
    const leadAgent = { name: "Lead", instructions: "Delegate.", model: lead.id, tools: [askAnalyst] };
    await runAgent(leadAgent, { input: "Check record 7.", sessionId: "lead-thread" }, { providers: [lead], autoTracing: false });
    await runAgent(leadAgent, { input: "Now just summarise record 8.", sessionId: "lead-thread" }, { providers: [lead], autoTracing: false });
    expect({ requests: counts.requests, notes: counts.notes, writes: writes.length }).toEqual({ requests: 2, notes: 0, writes: 0 });
  });

  it("a genuine user reply sent to the analyst directly still sends back once", async () => {
    const writes: number[] = [], counts = { requests: 0, notes: 0 };
    const analyst = analystModel(counts);
    const analystApp = createOmega({ providers: [analyst], streaming: "off", autoTracing: false, tools: [writerTool(writes)],
      agents: [agent({ id: "analyst", instructions: "Analyse records.", model: analyst.id, tools: ["update_record"], memory: false })] });
    await analystApp.run("analyst", { input: "Yes, go ahead.", history: [
      { role: "user", content: "Check record 7." }, { role: "assistant", content: "Found record 7. Shall I run update_record?" }
    ] });
    expect({ requests: counts.requests, notes: counts.notes, writes: writes.length }).toEqual({ requests: 3, notes: 1, writes: 1 });
  });
});
