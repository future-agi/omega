import { describe, expect, it } from "vitest";
import {
  frameworkStatusModelProjection,
  memoryStatusModelProjection,
  organismStatusModelProjection,
  toolingStatusModelProjection,
} from "./status-tool-model-projection.js";

describe("status tool model projections", () => {
  it("keeps tooling decisions and omits verbose inventory detail", () => {
    const projected = toolingStatusModelProjection({
      ok: true,
      protocol: "tooling/v1",
      capability: "tooling",
      workspaceRoot: "/private/workspace",
      tools: {
        total: 4,
        builtin: 4,
        mcp: 0,
        readOnly: 4,
        writesOrActs: 0,
        destructive: 0,
        risks: { low: 4 },
        toolSearchEnabled: false,
        statusOrgans: ["framework_status"],
        names: ["framework_status"],
        sample: [{ description: "x".repeat(10_000) }],
      },
      drivers: {
        browser: {
          available: false,
          partial: false,
          presentTools: [],
          missingTools: Array.from({ length: 100 }, (_, index) => `browser_${index}`),
          engine: "Playwright",
        },
      },
      connectors: { configured: 0 },
      mcp: {
        servers: { total: 0, names: [] },
        bridgedTools: { total: 0, names: [] },
        diagnostics: [{ error: "x".repeat(10_000) }],
        supervision: { tracked: 0, ready: 0, degraded: 0, dead: 0, breakersOpen: 0, guidance: [] },
      },
      platform: { skills: { runtimeToolForge: false } },
      nextActions: ["Answer from the receipt."],
      safety: { readOnly: true },
    });

    const serialized = JSON.stringify(projected);
    expect(serialized).toContain("framework_status");
    expect(serialized).toContain("Playwright");
    expect(serialized).not.toContain("workspace");
    expect(serialized).not.toContain("browser_99");
    expect(serialized).not.toContain("diagnostics");
    expect(serialized.length).toBeLessThan(2_000);
  });

  it("compacts organism capability rows to readiness fields", () => {
    const projected = organismStatusModelProjection({
      ok: true,
      protocol: "organism/v1",
      capability: "organism",
      organism: { fullCapabilityVisible: false },
      route: { mode: "direct", valid: ["elastic", "direct"], recommended: "elastic" },
      lanes: { direct: { available: true } },
      capabilities: {
        browser: {
          available: false,
          partial: false,
          tools: [],
          missing: ["browser_open"],
          verbose: "x".repeat(10_000),
        },
      },
      nextActions: ["Do not claim browser control."],
      safety: { readOnly: true },
    });

    const serialized = JSON.stringify(projected);
    expect(serialized).toContain("browser_open");
    expect(serialized).not.toContain("verbose");
    expect(serialized).not.toContain("\"valid\"");
    expect(serialized.length).toBeLessThan(1_000);
  });

  it("preserves framework enablement and omits operational prose", () => {
    const projected = frameworkStatusModelProjection({
      ok: true,
      protocol: "framework/v1",
      capability: "framework",
      runtimeOrgans: {
        flagship: { enabled: false, partial: false, leanMode: true, organs: { contextManager: false } },
        recursiveSelfImprovement: { enabled: false, optInFlag: "--rsi", persistsAgentSpec: false },
        toolForge: {
          enabled: false,
          visibleTools: [],
          optInFlag: "--forge-tools",
          howToEnable: "x".repeat(10_000),
        },
      },
      tools: { forgeTools: [] },
      nextActions: ["Keep claims bounded."],
      safety: { readOnly: true },
    });

    const serialized = JSON.stringify(projected);
    expect(serialized).toContain("--rsi");
    expect(serialized).toContain("--forge-tools");
    expect(serialized).not.toContain("howToEnable");
    expect(serialized.length).toBeLessThan(1_500);
  });

  it("keeps memory counts, scopes, and safety without commands", () => {
    const projected = memoryStatusModelProjection({
      ok: true,
      protocol: "memory/v1",
      capability: "memory",
      memory: {
        summary: "records 0",
        recordCount: 0,
        learnedCount: 0,
        scopes: { counts: { workspace: 0, session: 0 } },
        capabilities: {
          searchSupported: true,
          opsSupported: true,
          rollbackSupported: true,
          rollbackMode: "receipted",
          safety: { noSecretReads: true, noModelTurn: true, noNetwork: true, noServerStart: true },
        },
        recentRecords: [],
      },
      sharedBrain: { attached: true, shared: false },
      commands: { memory: "/memory --json", verbose: "x".repeat(10_000) },
      nextActions: ["No records are visible."],
      safety: { readOnly: true },
    });

    const serialized = JSON.stringify(projected);
    expect(serialized).toContain("records 0");
    expect(serialized).toContain("receipted");
    expect(serialized).not.toContain("commands");
    expect(serialized.length).toBeLessThan(1_500);
  });
});
