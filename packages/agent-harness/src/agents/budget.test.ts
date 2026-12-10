import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { budgetExhaustion, ModelCallLedger, WriteLedger } from "./budget.js";
import { createOmegaAgent } from "./create.js";
import { sessionPaths } from "./session-store.js";
import { WORKSPACE_WRITE_TOOLS } from "./tools.js";

// Deterministic scripted/function models only.
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function workspace(): Promise<string> { const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-budget-"))); dirs.push(dir); return dir; }
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });

describe("Omega Agents budget exhaustion (Phase 2b)", () => {
  it("never reports a started-but-unfinished write as done, and the ledger never overdraws for a helper", () => {
    const writes = new WriteLedger(WORKSPACE_WRITE_TOOLS);
    writes.start("file_write", "a"); writes.settle("file_write", "a", true);
    writes.start("workspace_edit", "b");
    writes.start("memory_remember", "c"); writes.settle("memory_remember", "c", false);
    writes.start("file_read", "d"); writes.settle("file_read", "d", true);
    expect(writes.outcome()).toEqual({ completed: ["file_write:a"], uncertain: ["workspace_edit:b", "memory_remember:c"] });
    const ledger = new ModelCallLedger(3);
    ledger.claimRuntime(1); expect(ledger.claimHelper()).toBe(true); expect(ledger.claimHelper()).toBe(false);
    ledger.claimRuntime(2); expect(() => ledger.claimRuntime(3)).toThrow(/3/); expect(ledger.exhausted?.code).toBe("OMEGA_MODEL_CALL_LIMIT");
    expect(ledger.used).toBe(3);
    const interrupted = budgetExhaustion({ dimension: "time", limit: 100, used: 140, writes: writes.outcome(),
      session: { id: "s", persistence: "local", semantics: "conversation-continuation", durable: true, revision: 4, restoredMessages: 0, messages: 3, execution: "interrupted", uncommittedTools: ["workspace_edit:b"] } });
    expect(interrupted.continuation).toMatch(/marked interrupted.*new session id.*maxDurationMs \(CLI --timeout-ms\) above 100.*Completed writes: file_write:a.*UNKNOWN effect.*workspace_edit:b/);
    expect(budgetExhaustion({ dimension: "tool_calls", limit: 2, used: 3, writes: { completed: [], uncertain: [] } }).continuation)
      .toMatch(/^This run was independent: no conversation was saved\. To continue, raise maxToolCalls \(CLI --max-tool-calls\) above 2/);
  });

  it("a tool-call budget stop keeps the committed boundary, lists completed writes and continues in the next run", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [
      { toolCalls: [call("w1", "file_write", { path: "a.txt", content: "first" })] },
      { toolCalls: [call("r1", "file_list", { path: "." }), call("r2", "file_read", { path: "a.txt" })] }
    ] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxToolCalls: 2, approval: () => true });
    const stopped = await handle.run({ task: "Write then inspect.", sessionId: "tools" });
    expect(stopped.status).toBe("budget_exhausted"); expect(stopped.output).toBe("");
    expect(stopped.budget).toMatchObject({ dimension: "tool_calls", limit: 2, used: 3, completedWrites: ["file_write:w1"], uncertainWrites: [],
      committed: { sessionId: "tools", durable: true, execution: "idle", messages: 3 } });
    expect(stopped.budget?.continuation).toMatch(/Session "tools" is saved .*3 messages.*maxToolCalls \(CLI --max-tool-calls\) above 2/);
    const stored = JSON.parse(await readFile(sessionPaths(root, "tools").state, "utf8"));
    expect(stored.history.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(stored.lastRun.status).toBe("budget_exhausted");
    await handle.close();
    const resumed = functionModel({ id: "scripted", respond: (request) => { expect(JSON.stringify(request.messages)).toContain("w1"); return "continued"; } });
    const next = await createOmegaAgent({ provider: resumed, workspaceRoot: root, maxToolCalls: 5 });
    expect((await next.run({ task: "Continue.", sessionId: "tools" })).status).toBe("completed");
    await next.close();
  });

  it("an independent run that hits its deadline reports the time budget and no continuation state", async () => {
    const root = await workspace();
    const provider = functionModel({ respond: () => new Promise(() => {}) });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxDurationMs: 60, persistence: "ephemeral" });
    const result = await handle.run("wait");
    expect(result.status).toBe("timed_out");
    expect(result.budget).toMatchObject({ dimension: "time", limit: 60, completedWrites: [], uncertainWrites: [] });
    expect(result.budget?.committed).toBeUndefined(); expect(result.budget!.used).toBeGreaterThanOrEqual(60);
    expect(result.budget?.continuation).toMatch(/independent.*maxDurationMs/);
    await handle.close();
  });
});
