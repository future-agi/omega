import { describe, it, expect } from "vitest";
import { applyImportPlan, formatImportApplyResult, type ImportApplySinks } from "./apply-import-plan.js";
import type { ImportPlan } from "./types.js";

/** A recording set of mock sinks; each returns a configurable outcome. */
function mockSinks(overrides: Partial<ImportApplySinks> = {}): ImportApplySinks & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    addMcpServer: overrides.addMcpServer ?? (async (s) => { calls.push(`mcp:${s.name}`); return { added: true, note: "connected (5ms)" }; }),
    appendInstruction: overrides.appendInstruction ?? (async (i) => { calls.push(`instr:${i.name}`); return { ref: `r-${i.name}` }; }),
    reuseCredential: overrides.reuseCredential ?? (async (v) => { calls.push(`cred:${v}`); return { ok: true, note: "oauth" }; }),
    setModelPref: overrides.setModelPref ?? (async (m) => { calls.push(`model:${m}`); return { ok: true, note: "saved for this project" }; }),
  };
}

function plan(actions: ImportPlan["actions"]): ImportPlan {
  const count = (k: string) => actions.filter((a) => a.kind === k).length;
  return { actions, summary: { credentials: count("credentials"), mcpServers: count("mcpServer"), instructions: count("instruction"), modelPref: count("modelPref") }, skipped: [] };
}

describe("applyImportPlan", () => {
  it("drives each sink and tallies what landed", async () => {
    const sinks = mockSinks();
    const result = await applyImportPlan(plan([
      { kind: "credentials", agentId: "codex", vendor: "openai", via: "reuse" },
      { kind: "mcpServer", agentId: "cursor", server: { name: "linear", transport: "stdio", command: "linear-mcp" }, trusted: false },
      { kind: "instruction", agentId: "codex", instruction: { name: "AGENTS.md", sourcePath: "AGENTS.md", content: "be terse", chars: 8 }, target: ".omega/instructions.md" },
      { kind: "modelPref", agentId: "codex", model: "gpt-5-codex", provider: "openai" },
    ]), sinks);
    expect(result.applied).toEqual({ credentials: 1, mcpServers: 1, instructions: 1, modelPref: 1 });
    expect(result.failures).toEqual([]);
  });

  it("applies in a stable order: credentials → mcp → instruction → model", async () => {
    const sinks = mockSinks();
    await applyImportPlan(plan([
      { kind: "modelPref", agentId: "codex", model: "gpt-5-codex" },
      { kind: "instruction", agentId: "codex", instruction: { name: "AGENTS.md", sourcePath: "AGENTS.md", content: "x", chars: 1 }, target: ".omega/instructions.md" },
      { kind: "mcpServer", agentId: "cursor", server: { name: "linear", transport: "stdio", command: "l" }, trusted: false },
      { kind: "credentials", agentId: "codex", vendor: "openai", via: "reuse" },
    ]), sinks);
    expect(sinks.calls).toEqual(["cred:openai", "mcp:linear", "instr:AGENTS.md", "model:gpt-5-codex"]);
  });

  it("an already-configured MCP server counts as not-added but is still reported", async () => {
    const sinks = mockSinks({ addMcpServer: async () => ({ added: false, note: "already configured" }) });
    const result = await applyImportPlan(plan([
      { kind: "mcpServer", agentId: "cursor", server: { name: "linear", transport: "stdio", command: "l" }, trusted: false },
    ]), sinks);
    expect(result.applied.mcpServers).toBe(0);
    expect(result.notes.join("\n")).toContain("already configured");
  });

  it("one failing action is recorded and the rest still apply (isolation)", async () => {
    const sinks = mockSinks({
      reuseCredential: async () => ({ ok: false, note: "no token on disk" }),
      appendInstruction: async () => { throw new Error("disk full"); },
    });
    const result = await applyImportPlan(plan([
      { kind: "credentials", agentId: "codex", vendor: "openai", via: "reuse" },
      { kind: "instruction", agentId: "codex", instruction: { name: "AGENTS.md", sourcePath: "AGENTS.md", content: "x", chars: 1 }, target: ".omega/instructions.md" },
      { kind: "mcpServer", agentId: "cursor", server: { name: "linear", transport: "stdio", command: "l" }, trusted: false },
    ]), sinks);
    expect(result.applied.mcpServers).toBe(1); // survived past the two failures
    expect(result.failures.some((f) => f.includes("no token on disk"))).toBe(true);
    expect(result.failures.some((f) => f.includes("disk full"))).toBe(true);
  });

  it("formats an empty plan honestly", async () => {
    const result = await applyImportPlan(plan([]), mockSinks());
    expect(formatImportApplyResult(result)).toBe("Nothing new to import.");
  });
});
