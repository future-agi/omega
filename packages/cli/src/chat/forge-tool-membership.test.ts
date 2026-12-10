import { describe, expect, it } from "vitest";
import { InMemoryForgedToolStore, RuntimeToolForge, makeForgedToolRecord, runAgent, type ToolDefinition } from "@omega/core";
import { forgeToolCalls } from "./unattended-trust-gate.js";

describe("the reduced-directory gate recognizes the runtime's forge handles", () => {
  it("recognizes the handle handed to approvalRequired, but rejects an identical-name impostor", async () => {
    const forge = new RuntimeToolForge({
      codegen: { generate() { throw new Error("must not forge"); } },
      store: new InMemoryForgedToolStore([makeForgedToolRecord({ name: "tally", description: "Count words", code: "function tally(input) { return 3; }" })])
    });
    const isForge = forgeToolCalls(forge);
    const held = forge.getRegisteredTool("tally")!;
    const seen: ToolDefinition[] = [];
    let turns = 0;
    const out = await runAgent({ name: "membership-test", model: "scripted", instructions: "Use tally" }, "go", {
      toolForgeEngine: forge,
      providers: [{ id: "scripted", supports: ["text"], async generate() {
        return turns++ === 0 ? { content: "", toolCalls: [{ id: "t1", name: "tally", arguments: {} }] } : { content: "done" };
      } }],
      approvalRequired: (tool, call) => {
        if (call.name === "tally") {
          expect(tool).toBeDefined();
          seen.push(tool!);
          expect(isForge(tool, call)).toBe(true);
          expect(isForge({ ...tool! }, call)).toBe(false);
        }
        return "approval required";
      },
      approveTool: () => ({ approved: false, reason: "nobody can approve" })
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(held);
    expect(out.toolResults.find((result) => result.name === "tally")?.ok).toBe(false);
  });

  it("keeps old definition identities for structural forge adapters after replacement", () => {
    const first: ToolDefinition = { name: "tally", description: "", inputSchema: {}, execute: () => 1 };
    const second: ToolDefinition = { ...first, execute: () => 2 };
    let tools = [first];
    const isForge = forgeToolCalls({ registeredTools: () => tools });
    const call = { id: "t", name: "tally", arguments: {} };
    expect(isForge(first, call)).toBe(true);
    tools = [second];
    expect(isForge(second, call)).toBe(true);
    expect(isForge(first, call)).toBe(true);
    expect(isForge({ ...first }, call)).toBe(false);
  });
});
