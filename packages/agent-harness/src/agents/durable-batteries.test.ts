import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { createOmegaAgentMemoryGate } from "./memory.js";
import { readOmegaAgentSession } from "./session-read.js";
import type { OmegaAgentRunResult } from "./types.js";
import { call, cleanup, within, workspace } from "./phase3.fixture.js";

// Durable approvals together with Phase 2b/3 batteries; deterministic function models only.
const LEDGER = fileURLToPath(new URL("./fixtures/mcp-ledger-server.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const isSummary = (request: ModelRequest) => request.metadata?.purpose === "omega-agents-compaction";
const lines = async (file: string) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);

describe("Omega Agents Phase 4 durable approvals with other batteries", () => {
  it("suspends after a compaction and resumes to completion; skills are part of the regenerated prompt", async () => {
    const root = await workspace(dirs);
    for (let i = 0; i < 6; i++) await writeFile(path.join(root, `f${i}.txt`), `fact-${i}`);
    const skills = path.join(root, "skills-src"); await mkdir(path.join(skills, "csv"), { recursive: true });
    await writeFile(path.join(skills, "csv", "SKILL.md"), "---\nname: csv-totals\ndescription: Sum CSV columns\n---\nAlways state the column you summed.\n");
    const model = () => { let turn = 0; return functionModel({ id: "m", respond: (request) => {
      if (isSummary(request)) return "SUMMARY: facts 0..5 were read";
      const i = turn++;
      return i < 6 ? { toolCalls: [call(`r${i}`, "file_read", { path: `f${i}.txt` })] } : i === 6 ? { toolCalls: [call("w", "file_write", { path: "facts.md", content: "six facts" })] } : "written";
    } }); };
    const config = { workspaceRoot: root, durableApprovals: true, maxModelCalls: 14, skills: { directories: [skills] }, context: { compaction: { atMessages: 10, keepRecentMessages: 4 } } } as const;
    const a = await createOmegaAgent({ provider: model(), ...config });
    const s = await a.run({ task: "Read every fact, then write facts.md.", sessionId: "cmp" }); await a.close();
    expect(s.status).toBe("suspended");
    expect(s.context?.compactions).toBeGreaterThan(0);
    const b = await createOmegaAgent({ provider: functionModel({ id: "m", respond: () => "written" }), ...config });
    const r = await b.run({ sessionId: "cmp", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } }); await b.close();
    expect(r.status).toBe("completed");
    expect(await readFile(path.join(root, "facts.md"), "utf8")).toBe("six facts");
    expect(r.modelCalls).toBe(s.modelCalls + 1);
  });

  it("a memory write suspends like any write and is stored once after approval", async () => {
    const root = await workspace(dirs);
    const gate = createOmegaAgentMemoryGate([{ sessionId: "mem", scope: "project", rights: ["read", "write"] }]);
    const config = { workspaceRoot: root, durableApprovals: true, memory: { scope: "project", gate } } as const;
    const a = await createOmegaAgent({ provider: functionModel({ id: "m", respond: () => ({ toolCalls: [call("m1", "memory_remember", { content: "The vault code is 7421." })] }) }), ...config });
    const s = await a.run({ task: "Remember the code.", sessionId: "mem" }); await a.close();
    expect(s.pendingApproval?.requests.map((q) => q.toolName)).toEqual(["memory_remember"]);
    const b = await createOmegaAgent({ provider: functionModel({ id: "m", respond: () => "stored" }), ...config });
    const events: string[] = [];
    for await (const e of b.stream({ sessionId: "mem", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { m1: true } } })) {
      if (e.type === "memory") events.push(`${e.action}:${e.allowed}:${e.ids.length}`);
    }
    await b.close();
    expect(events).toEqual(["write:true:1"]);
    const scope = createHash("sha256").update("project").digest("hex");
    const store = await readFile(path.join(root, ".omega", "agents", "memory", scope, "memory.json"), "utf8");
    expect((JSON.parse(store) as { records: { content: string }[] }).records.filter((record) => record.content.includes("7421"))).toHaveLength(1);
  });

  it("a resumed effect canceled mid-call leaves an explicit reconciliation state that reconcile() clears without re-running it", async () => {
    const root = await workspace(dirs);
    const ledger = path.join(root, "ledger.txt");
    const mcp = { servers: [{ name: "ledger", command: process.execPath, args: [LEDGER, ledger, path.join(root, "ledger-log.jsonl")] }] };
    const config = { workspaceRoot: root, durableApprovals: true, mcp, toolTimeoutMs: 60_000 } as const;
    const a = await createOmegaAgent({ provider: functionModel({ id: "m", respond: () => ({ toolCalls: [call("h", "mcp_ledger_append_hang", { entry: "pay-1" })] }) }), ...config });
    const s = await a.run({ task: "Pay invoice 1.", sessionId: "pay" }); await a.close();
    expect(s.status).toBe("suspended");
    const stop = new AbortController();
    const b = await createOmegaAgent({ provider: functionModel({ id: "m", respond: () => "paid" }), ...config });
    const running = b.run({ sessionId: "pay", signal: stop.signal, resume: { approvalId: s.pendingApproval!.approvalId, decisions: { h: true } } });
    const deadline = Date.now() + 20_000;
    while ((await lines(ledger)).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    stop.abort(new Error("operator stopped"));
    const r: OmegaAgentRunResult = await within(running, 10_000, "canceled resume"); await b.close();
    expect(r.status).toBe("canceled");
    expect(r.session?.execution).toBe("interrupted");
    const label = r.session!.uncommittedTools[0]!;
    expect(r.session!.uncommittedTools).toEqual([label]);
    expect(label).toMatch(/^mcp_ledger_append_hang \{"entry":"pay-1"\} \[started, outcome unknown\] step [0-9a-f]{12}#1$/);
    const snapshot = await readOmegaAgentSession(root, "pay");
    expect(snapshot).toMatchObject({ execution: "interrupted", uncertainEffects: [label] });
    const c = await createOmegaAgent({ provider: functionModel({ id: "m", respond: () => "next" }), ...config });
    await expect(c.run({ sessionId: "pay", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { h: true } } })).rejects.toMatchObject({ code: "interrupted" });
    await expect(c.reconcile({ sessionId: "pay", outcomes: {} })).rejects.toMatchObject({ code: "not_suspended" });
    const reconciled = await c.reconcile({ sessionId: "pay", outcomes: { [label]: "applied" } });
    expect(reconciled).toMatchObject({ execution: "idle", outcomes: { [label]: "applied" } });
    await expect(c.reconcile({ sessionId: "pay", outcomes: { [label]: "applied" } })).rejects.toMatchObject({ code: "not_suspended" });
    const next = await c.run({ task: "Anything else?", sessionId: "pay" }); await c.close();
    expect(next.status).toBe("completed");
    expect(await lines(ledger)).toEqual(["pay-1"]);
    expect((await readOmegaAgentSession(root, "pay"))?.lastRun?.status).toBe("completed");
  }, 60_000);
});
