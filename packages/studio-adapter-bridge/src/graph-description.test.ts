import { describe, expect, it } from "vitest";
import { bridgeWorkflow } from "./kind.js";
import { BridgeProtocolError, parseDescription } from "./protocol.js";

// Describe contract: a langgraph.json { "path": ..., "description": ... } graph object
// (sdks/python/omega_bridge/registry.py selected_catalog) forwards its description on the entry.
function described(extra: Record<string, unknown>) {
  return parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{
    id: "chosen", label: "LangGraph", framework: "langgraph", state: "native", streams: ["update"],
    interrupts: true, requiredEnv: [], ...extra
  }] });
}

describe("bridge graph descriptions", () => {
  it("GRAPH-DESC-01 keeps a described entry's description and puts it on its workflow", () => {
    const entry = described({ description: "Answers questions about the docs." }).entries[0]!;
    expect(entry.description).toBe("Answers questions about the docs.");
    expect(bridgeWorkflow(entry).description).toBe("Answers questions about the docs.");
  });

  it("GRAPH-DESC-02 an entry without a description has none", () => {
    const entry = described({}).entries[0]!;
    expect(Object.hasOwn(entry, "description")).toBe(false);
    expect(Object.hasOwn(bridgeWorkflow(entry), "description")).toBe(false);
  });

  it("GRAPH-DESC-03 refuses a description that is not bounded text", () => {
    for (const description of [3, null, "", "x".repeat(4097)]) {
      expect(() => described({ description }), JSON.stringify(description).slice(0, 20)).toThrow(BridgeProtocolError);
    }
    expect(described({ description: "x".repeat(4096) }).entries[0]!.description).toHaveLength(4096);
  });
});
