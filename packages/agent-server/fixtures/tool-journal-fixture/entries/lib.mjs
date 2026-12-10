// Shared pieces of the tool-journal fixture project. The test names a scratch directory in TJ_DIR: every effect a
// tool has is one line in `effects.log` there, so a test counts how many times a tool really ran.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool } from "@omega/core";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const effectsFile = () => path.join(process.env.TJ_DIR, "effects.log");
export const effectLines = () => (existsSync(effectsFile()) ? readFileSync(effectsFile(), "utf8").split("\n").filter(Boolean) : []);

/** A tool with an external effect that must never be repeated: one line in effects.log per real run. */
export const charge = defineTool({
  name: "charge", description: "Charge a card.", annotations: { idempotent: false },
  inputSchema: { type: "object", properties: { amount: { type: "number" } } },
  execute() { appendFileSync(effectsFile(), "charge\n"); return "charged"; }
});

/**
 * Blocks the run until the charge has happened, then (first call only) blocks for two minutes, so a test can kill the
 * worker with the charge done and the superstep it ran in not yet checkpointed. After that it returns at once.
 */
export const hold = defineTool({
  name: "hold", description: "Hold the run.", annotations: { idempotent: true }, inputSchema: { type: "object", properties: {} },
  async execute() {
    const marker = path.join(process.env.TJ_DIR, "held");
    if (existsSync(marker)) return "released";
    while (!effectLines().includes("charge")) await sleep(20);
    writeFileSync(marker, "1");
    await sleep(120_000);
    return "never released";
  }
});

/** Asks for one `charge` call with the same arguments every time, then answers once the result is in. */
export class Charger {
  id = "charger";
  supports = ["text"];
  async generate(request) {
    const answered = request.messages.some((message) => message.role === "tool");
    return answered ? { content: "charged" } : { content: "", toolCalls: [{ id: "call_1", name: "charge", arguments: { amount: 5 } }] };
  }
}

export const tools = (...list) => { const registry = new ToolRegistry(); for (const tool of list) registry.register(tool); return registry; };
export const providers = () => new ProviderRegistry().register(new Charger());
export const runtimeWith = (options = {}) => new OmegaRuntime({ providers: providers(), tools: tools(charge, hold), ...options });

const node = (id, kind, config) => ({ id, kind, ...(config === undefined ? {} : { config }) });
const edge = (source, target) => ({ id: `${source}-${target}`, source, target });

/** input -> charge and hold in one superstep -> final. */
export const chargeHoldGraph = (id) => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [node("input", "input"), node("charge", "tool", { tool: "charge", arguments: { amount: 5 } }), node("hold", "tool", { tool: "hold", arguments: {} }), node("final", "output")],
  edges: [edge("input", "charge"), edge("input", "hold"), edge("charge", "final"), edge("hold", "final")]
});

/** input -> charge (one tool node) -> final. */
export const chargeOnlyGraph = (id) => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [node("input", "input"), node("charge", "tool", { tool: "charge", arguments: { amount: 5 } }), node("final", "output")],
  edges: [edge("input", "charge"), edge("charge", "final")]
});

/** input -> an agent step whose model asks for one `charge` call -> final. */
export const payAgentGraph = (id) => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    node("input", "input"),
    node("pay", "agent", { agent: { id: "payer", name: "Payer", instructions: "Charge once.", model: "charger", tools: ["charge"] } }),
    node("final", "output", { inputFrom: "nodes.pay.content" })
  ],
  edges: [edge("input", "pay"), edge("pay", "final")]
});

/** input -> two agent steps, each asking for the same `charge` call with the same arguments and no history -> final. */
export const payTwiceGraph = (id) => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    node("input", "input"),
    node("first", "agent", { agent: { id: "payer-first", name: "First payer", instructions: "Charge once.", model: "charger", tools: ["charge"] } }),
    node("second", "agent", { agent: { id: "payer-second", name: "Second payer", instructions: "Charge once.", model: "charger", tools: ["charge"] } }),
    node("final", "output", { inputFrom: "nodes.second.content" })
  ],
  edges: [edge("input", "first"), edge("first", "second"), edge("second", "final")]
});

export const plainGraph = (id) => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [node("input", "input"), node("final", "output")], edges: [edge("input", "final")]
});
