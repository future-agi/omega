import { InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { runTestScript, throwingLauncher } from "./orchestration-script.test-helper.js";

// The gate loads the parser with a dynamic import of `typescript`; in this file that import fails.
vi.mock("typescript", () => {
  throw Object.assign(new Error("Cannot find module 'typescript'"), { code: "ERR_MODULE_NOT_FOUND" });
});

describe("orchestration script shape gate: parser unavailable", () => {
  it("refuses every script when the parser cannot be loaded", async () => {
    const { checkOrchestrationScriptShape, loadOrchestrationScriptParser } = await import("./orchestration-script-scan.js");
    await loadOrchestrationScriptParser();
    for (const script of ["return 1;", ""]) {
      const findings = checkOrchestrationScriptShape(script);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ reason: "parser_unavailable", line: 1, column: 1 });
      expect(findings[0]!.message).toContain("typescript");
    }
  });

  it("does not guess agent ids for the card when the parser cannot load", async () => {
    const [{ buildOrchestrationScriptCard }, { loadOrchestrationScriptParser }] = await Promise.all([
      import("./orchestration-script-card.js"), import("./orchestration-script-scan.js")
    ]);
    await loadOrchestrationScriptParser();
    expect(buildOrchestrationScriptCard({ script: 'return agent("read", { agent: "editor" });' }, { env: {} })).toMatchObject({
      ok: true, staticAgentIds: [], text: expect.stringContaining("Agents it names: not checked")
    });
  });

  it("a run is refused with parser_unavailable before host.open and before any journal record", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const noLaunch = throwingLauncher();
    let opens = 0;
    const host: OrchestrationInterpreterHost = {
      kind: "inline",
      async open() {
        opens += 1;
        throw new Error("the run reached the interpreter host without a parser");
      }
    };
    const snapshot = await runTestScript({ script: "return 1;", launcher: noLaunch, journal, host });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("parser_unavailable");
    expect(snapshot).toMatchObject({ shapeFindings: [{ reason: "parser_unavailable" }] });
    expect(opens).toBe(0);
    expect(noLaunch.calls()).toBe(0);
    expect(await journal.list()).toEqual([]);
  });
});
