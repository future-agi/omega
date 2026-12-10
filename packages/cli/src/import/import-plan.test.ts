import { describe, expect, it } from "vitest";
import { buildImportPlan, describeImportAction, formatImportPlan } from "./import-plan.js";
import type { AgentImportables, ImportSelections } from "./types.js";

const bundles: AgentImportables[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    installed: true,
    configDir: "/home/.claude",
    credentials: "present",
    mcpServers: [
      { name: "github", transport: "stdio", command: "npx", env: { GITHUB_TOKEN: "secret" } },
      { name: "linear", transport: "http", url: "https://mcp.linear.app/sse" }
    ],
    instructions: [{ name: "-claude-CLAUDE.md", sourcePath: ".claude/CLAUDE.md", content: "rules", chars: 5 }],
    modelPref: { model: "claude-sonnet-4-5", provider: "anthropic", sourcePath: ".claude/settings.json" },
    subagents: 1,
    warnings: []
  },
  {
    id: "cursor",
    displayName: "Cursor",
    installed: true,
    configDir: "/home/.cursor",
    credentials: "none",
    mcpServers: [{ name: "fs", transport: "stdio", command: "fs-mcp" }],
    instructions: [],
    subagents: 0,
    warnings: []
  }
];

describe("buildImportPlan", () => {
  it("imports only the selected categories, MCP servers always trusted:false", () => {
    const selections: ImportSelections = {
      agents: [{ id: "claude-code", credentials: true, mcpServers: true, instructions: true, modelPref: true }]
    };
    const plan = buildImportPlan(bundles, selections);
    // A Claude Code login is never imported: the credentials choice is skipped with a note.
    expect(plan.summary).toEqual({ credentials: 0, mcpServers: 2, instructions: 1, modelPref: 1 });
    for (const action of plan.actions) {
      if (action.kind === "mcpServer") {
        expect(action.trusted).toBe(false);
      }
    }
    expect(plan.skipped).toContain("claude-code: no reusable credential vendor");
  });

  it("supports selecting a subset of servers by name", () => {
    const plan = buildImportPlan(bundles, { agents: [{ id: "claude-code", mcpServers: ["linear"] }] });
    expect(plan.summary.mcpServers).toBe(1);
    expect(plan.actions[0]).toMatchObject({ kind: "mcpServer", server: { name: "linear" } });
  });

  it("skips (with a note) when a selected category has nothing, or the vendor is unsupported", () => {
    const plan = buildImportPlan(bundles, {
      agents: [
        { id: "cursor", credentials: true, instructions: true }, // cursor has no reuse vendor + no instructions
        { id: "codex", mcpServers: true } // codex not in the bundle set
      ]
    });
    expect(plan.actions).toHaveLength(0);
    expect(plan.skipped).toEqual(
      expect.arrayContaining([
        expect.stringContaining("cursor: no reusable credential vendor"),
        expect.stringContaining("cursor: instructions selected but none available"),
        expect.stringContaining("codex: not in scan")
      ])
    );
  });

  it("does not import a category that was not selected", () => {
    const plan = buildImportPlan(bundles, { agents: [{ id: "claude-code", modelPref: true }] });
    expect(plan.summary).toEqual({ credentials: 0, mcpServers: 0, instructions: 0, modelPref: 1 });
  });

  it("skips credentials when selected but not present", () => {
    const noCred: AgentImportables[] = [{ ...bundles[0]!, id: "codex", displayName: "Codex", credentials: "none" }];
    const plan = buildImportPlan(noCred, { agents: [{ id: "codex", credentials: true }] });
    expect(plan.summary.credentials).toBe(0);
    expect(plan.skipped).toEqual(expect.arrayContaining([expect.stringContaining("credentials selected but none detected")]));
  });
});

describe("plan formatting is secret-free", () => {
  it("describeImportAction renders MCP env NAMES only, never values", () => {
    const plan = buildImportPlan(bundles, { agents: [{ id: "claude-code", mcpServers: ["github"] }] });
    const line = describeImportAction(plan.actions[0]!);
    expect(line).toContain("GITHUB_TOKEN");
    expect(line).not.toContain("secret");
  });

  it("formatImportPlan never leaks an env value", () => {
    const plan = buildImportPlan(bundles, { agents: [{ id: "claude-code", mcpServers: true, modelPref: true }] });
    const text = formatImportPlan(plan);
    expect(text).not.toContain("secret");
    expect(text).toContain('add MCP server "github"');
    expect(text).toContain("set model preference → anthropic/claude-sonnet-4-5");
  });

  it("formats an empty plan cleanly", () => {
    expect(formatImportPlan(buildImportPlan(bundles, { agents: [] }))).toContain("nothing selected");
  });
});
