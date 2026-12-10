// The studio server puts the bridge entry's `bridgeCommandInput` workflow metadata on the graph document as
// `commandInput`, only when it is "send-pairs-v1".
import { describe, expect, it } from "vitest";
import { bridgeWorkflow, parseDescription } from "@omega/studio-adapter-bridge";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";
import { projectStudioGraph } from "./projection.js";

const described = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{
  id: "chosen", label: "LangGraph", framework: "langgraph", state: "native", streams: ["message", "update", "custom"],
  interrupts: true, requiredEnv: [], graph: { schema: "langgraph-root/1", nodes: [{ id: "__start__", label: "__start__" }, { id: "a", label: "a" }, { id: "__end__", label: "__end__" }],
    edges: [{ source: "__start__", target: "a", conditional: false, label: null }, { source: "a", target: "__end__", conditional: false, label: null }] }
}] }).entries[0]!;
const base = bridgeWorkflow(described);
const entry: StudioProjectEntry = { id: "chosen", kind: "bridge", label: "LangGraph", source: { module: "langgraph.json", export: "chosen" } };
const withMetadata = (extra: Record<string, unknown>): StudioEntryBody =>
  ({ workflow: { ...base, metadata: { ...base.metadata, ...extra } } as typeof base, agents: [], tools: [] });
const graph = (body: StudioEntryBody, kind = "bridge") => projectStudioGraph({ ...entry, kind }, body, 0);

describe("graph document commandInput", () => {
  it("COMMAND-INPUT-SEND-PAIRS puts send-pairs-v1 from bridgeCommandInput on a bridge entry's graph", () => {
    const document = graph(withMetadata({ bridgeCommandInput: "send-pairs-v1" }));
    expect(Object.hasOwn(document, "commandInput")).toBe(true);
    expect(document.commandInput).toBe("send-pairs-v1");
  });

  it("COMMAND-INPUT-OTHER-VALUES leaves the field off for any other value or none", () => {
    for (const value of ["send-pairs-v2", "", null, true, 1, ["send-pairs-v1"]]) {
      expect(Object.hasOwn(graph(withMetadata({ bridgeCommandInput: value as never })), "commandInput"), JSON.stringify(value)).toBe(false);
    }
    expect(Object.hasOwn(graph(withMetadata({})), "commandInput")).toBe(false);
  });

  it("COMMAND-INPUT-NOT-INHERITED reads the metadata's own field only", () => {
    const metadata = Object.create({ bridgeCommandInput: "send-pairs-v1" }) as Record<string, unknown>;
    Object.assign(metadata, base.metadata);
    const document = graph({ workflow: { ...base, metadata } as typeof base, agents: [], tools: [] });
    expect(Object.hasOwn(document, "commandInput")).toBe(false);
  });

  it("COMMAND-INPUT-NON-BRIDGE never gives a non-bridge entry the field", () => {
    const body = withMetadata({ bridgeCommandInput: "send-pairs-v1" });
    expect(Object.hasOwn(graph(body, "omega-workflow"), "commandInput")).toBe(false);
    const agent = { id: "a", name: "A", instructions: "x", model: { provider: "mock", model: "m" } } as never;
    expect(Object.hasOwn(graph({ agent, agents: [agent], tools: [] }, "omega-agent"), "commandInput")).toBe(false);
  });
});
