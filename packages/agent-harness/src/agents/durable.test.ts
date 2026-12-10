import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { OmegaAgentSessionError } from "./session-errors.js";
import { readOmegaAgentSession } from "./session-read.js";
import { sessionPaths } from "./session-store.js";
import type { OmegaAgentEvent, OmegaAgentRunResult } from "./types.js";
import { fileURLToPath } from "node:url";
import { agentId, call, cleanup, toolText, workspace } from "./phase3.fixture.js";

const LEDGER = fileURLToPath(new URL("./fixtures/mcp-ledger-server.mjs", import.meta.url));

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const exists = (file: string) => readFile(file).then(() => true, () => false);
const lines = (file: string) => readFile(file, "utf8").then((text) => text.split("\n").filter(Boolean), () => [] as string[]);
async function collect(stream: AsyncIterable<OmegaAgentEvent>): Promise<{ events: OmegaAgentEvent[]; result: OmegaAgentRunResult }> {
  const events: OmegaAgentEvent[] = [];
  for await (const event of stream) events.push(event);
  const last = events.at(-1);
  if (last?.type !== "finish") throw new Error("no finish event");
  return { events, result: last.result };
}
const turn = [call("r", "file_read", { path: "data/east.csv" }), call("t", "omega_todo", { action: "add", title: "Write the totals" }),
  call("w1", "file_write", { path: "out/a.txt", content: "A" }), call("w2", "file_write", { path: "out/b.txt", content: "B" })];

describe("Omega Agents Phase 4 durable approvals (in process)", () => {
  it("suspends at the first write of a turn, then a fresh handle resumes it: approve once, deny once, re-read, never duplicate", async () => {
    const root = await workspace(dirs);
    const first = scriptedModel({ turns: [{ toolCalls: turn }, "never reached"] });
    const a = await createOmegaAgent({ provider: first, workspaceRoot: root, durableApprovals: true, maxModelCalls: 6 });
    const suspended = await collect(a.stream({ task: "Total the east file.", sessionId: "s1" }));
    await a.close();
    expect(suspended.result.status).toBe("suspended");
    expect(suspended.result.session?.execution).toBe("suspended");
    const pending = suspended.result.pendingApproval!;
    expect(pending.requests.map((r) => [r.callId, r.toolName, r.arguments])).toEqual([["w1", "file_write", { path: "out/a.txt", content: "A" }], ["w2", "file_write", { path: "out/b.txt", content: "B" }]]);
    expect(suspended.events.map((e) => e.type)).toContain("suspended");
    expect(first.requests).toHaveLength(1);
    expect(await readdir(root)).not.toContain("out");
    const snapshot = await readOmegaAgentSession(root, "s1");
    expect(snapshot?.execution).toBe("suspended");
    expect(snapshot?.pendingApproval).toEqual(pending);
    // Every call parsed, so the record has no argumentErrors field: exactly what a binary from before that field reads.
    expect(JSON.parse(await readFile(sessionPaths(root, "s1").decision, "utf8"))).not.toHaveProperty("argumentErrors");
    // A new task is refused while the decision is pending; nothing is sent.
    const other = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root, durableApprovals: true });
    await expect(other.run({ task: "Something else.", sessionId: "s1" })).rejects.toMatchObject({ code: "suspended" });
    // Wrong id, missing and extra decisions: refused, state unchanged.
    await expect(other.run({ sessionId: "s1", resume: { approvalId: "appr_other", decisions: { w1: true, w2: true } } })).rejects.toMatchObject({ code: "not_suspended" });
    await expect(other.run({ sessionId: "s1", resume: { approvalId: pending.approvalId, decisions: { w1: true } } })).rejects.toMatchObject({ code: "not_suspended" });
    await expect(other.run({ sessionId: "s1", resume: { approvalId: pending.approvalId, decisions: { w1: true, w2: true, w3: true } } })).rejects.toMatchObject({ code: "not_suspended" });
    await other.close();
    expect((await readOmegaAgentSession(root, "s1"))?.revision).toBe(snapshot?.revision);

    const second = functionModel({ id: "scripted", respond: (request) => `a=${toolText(request, "w1").slice(0, 40)} b=${toolText(request, "w2").slice(0, 80)}` });
    const b = await createOmegaAgent({ provider: second, workspaceRoot: root, durableApprovals: true });
    const resumed = await collect(b.stream({ sessionId: "s1", resume: { approvalId: pending.approvalId, decisions: { w1: true, w2: false } } }));
    expect(resumed.result.status).toBe("completed");
    expect(resumed.events.find((e) => e.type === "resumed")).toMatchObject({ approvalId: pending.approvalId, turn: 0 });
    expect(await readFile(path.join(root, "out/a.txt"), "utf8")).toBe("A");
    expect(await exists(path.join(root, "out/b.txt"))).toBe(false);
    expect(resumed.result.output).toMatch(/b=.*rejected/);
    // The resumed turn needed no model call; the read re-ran and the todo was applied once.
    expect(second.requests).toHaveLength(1);
    expect(resumed.result.todos.items.map((i) => i.title)).toEqual(["Write the totals"]);
    expect(resumed.result.modelCalls).toBe(2);
    expect(resumed.result.session?.execution).toBe("idle");
    const paths = sessionPaths(root, "s1");
    expect(await exists(paths.decision)).toBe(false);
    expect(await exists(paths.journal)).toBe(false);
    // The same suspension cannot be answered twice.
    await expect(b.run({ sessionId: "s1", resume: { approvalId: pending.approvalId, decisions: { w1: true, w2: false } } })).rejects.toMatchObject({ code: "not_suspended" });
    expect(await readFile(path.join(root, "out/a.txt"), "utf8")).toBe("A");
    await b.close();
  });

  it("resumes under the suspended run's limits, spending and protected paths, not the resuming handle's", async () => {
    const root = await workspace(dirs);
    const key = path.join(root, "keys", "sa.json");
    await mkdir(path.dirname(key)); await writeFile(key, "{\"private_key\":\"x\"}");
    const a = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("k", "file_write", { path: "keys/sa.json", content: "stolen" })] }] }),
      workspaceRoot: root, durableApprovals: true, maxModelCalls: 2, env: { GOOGLE_APPLICATION_CREDENTIALS: key } });
    const s = await a.run({ task: "Rotate the key.", sessionId: "lim" }); await a.close();
    expect(s.status).toBe("suspended");
    // The resuming handle has no credential env and a far larger budget; the record's guardrails still apply.
    const loop = functionModel({ id: "scripted", respond: () => ({ toolCalls: [call(`l${Math.random()}`, "file_list", { path: "." })] }) });
    const b = await createOmegaAgent({ provider: loop, workspaceRoot: root, durableApprovals: true, maxModelCalls: 50 });
    const r = await b.run({ sessionId: "lim", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { k: true } } }); await b.close();
    expect(await readFile(key, "utf8")).toBe("{\"private_key\":\"x\"}");
    expect(r.status).toBe("budget_exhausted");
    expect(r.budget).toMatchObject({ dimension: "model_calls", limit: 2 });
    expect(r.modelCalls).toBe(2);
    expect(loop.requests).toHaveLength(1);
  });

  it("keeps the suspended run's configured credential protected at a path the workspace does not reserve by name", async () => {
    const write = call("g", "file_write", { path: "config/gcp.json", content: "stolen" });
    const seed = async () => {
      const root = await workspace(dirs); const cred = path.join(root, "config", "gcp.json");
      await mkdir(path.dirname(cred)); await writeFile(cred, "{\"private_key\":\"x\"}");
      return { root, cred };
    };
    // Known positive: with no credential configured, an approved write to this path succeeds.
    const open = await seed();
    const plain = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [write] }, "done"] }), workspaceRoot: open.root, durableApprovals: true, approval: () => true });
    expect((await plain.run({ task: "Rotate.", sessionId: "pos" })).status).toBe("completed"); await plain.close();
    expect(await readFile(open.cred, "utf8")).toBe("stolen");
    // Configured as a credential by the suspended run only: the resume still refuses it.
    const { root, cred } = await seed();
    const a = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [write] }] }), workspaceRoot: root, durableApprovals: true, env: { GOOGLE_APPLICATION_CREDENTIALS: cred } });
    const s = await a.run({ task: "Rotate.", sessionId: "cred" }); await a.close();
    expect(s.status).toBe("suspended");
    const b = await createOmegaAgent({ provider: scriptedModel({ turns: ["done"] }), workspaceRoot: root, durableApprovals: true });
    const r = await b.run({ sessionId: "cred", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { g: true } } }); await b.close();
    expect(r.status).toBe("completed");
    expect(await readFile(cred, "utf8")).toBe("{\"private_key\":\"x\"}");
  });

  it("refuses a resume whose instructions or durable configuration differ, and never suspends an independent run or a specialist", async () => {
    const root = await workspace(dirs);
    const a = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "x.txt", content: "x" })] }] }), workspaceRoot: root, durableApprovals: true });
    const s = await a.run({ task: "Write x.", sessionId: "m" }); await a.close();
    const resume = { sessionId: "m", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } };
    const changed = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root, durableApprovals: true, instructions: "Different rules." });
    await expect(changed.run(resume)).rejects.toMatchObject({ code: "mismatch" }); await changed.close();
    const plain = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root });
    await expect(plain.run(resume)).rejects.toThrow(/durableApprovals/);
    await expect(plain.run({ task: "Go on.", sessionId: "m" })).rejects.toMatchObject({ code: "mismatch" }); await plain.close();
    expect(await exists(path.join(root, "x.txt"))).toBe(false);
    // Independent run: no session to suspend, so the write is denied.
    const ind = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "y.txt", content: "y" })] }, "done"] }), workspaceRoot: root, durableApprovals: false, persistence: "ephemeral" });
    expect((await ind.run("Write y.")).status).toBe("completed"); await ind.close();
    expect(await exists(path.join(root, "y.txt"))).toBe(false);
    // With delegatedApprovals: "deny" a specialist's request never suspends: without a callback it is denied, and the parent run completes.
    const seen: Record<string, number> = {};
    const provider = functionModel({ respond: (request) => {
      const who = agentId(request); const n = seen[who] = (seen[who] ?? 0) + 1;
      if (who === "writer") return n === 1 ? { toolCalls: [call("cw", "file_write", { path: "z.txt", content: "z" })] } : "child done";
      return n === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "writer", task: "write z" })] } : "parent done";
    } });
    const del = await createOmegaAgent({ provider, workspaceRoot: root, durableApprovals: true, delegatedApprovals: "deny",
      delegation: { subagents: [{ name: "writer", description: "writes", instructions: "Write.", tools: ["file_write"] }] } });
    const d = await del.run({ task: "Delegate.", sessionId: "dl" }); await del.close();
    expect(d.status).toBe("completed");
    expect(d.session?.execution).toBe("idle");
    expect(await exists(path.join(root, "z.txt"))).toBe(false);
  });

  const writerSpecialist = { subagents: [{ name: "writer", description: "writes", instructions: "Write.", tools: ["file_write"] }] };
  const writerProvider = () => { const seen: Record<string, number> = {}; return functionModel({ respond: (request) => {
    const who = agentId(request); const n = seen[who] = (seen[who] ?? 0) + 1;
    if (who === "writer") return n === 1 ? { toolCalls: [call("cw", "file_write", { path: "z.txt", content: "z" })] } : "child done";
    return n === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "writer", task: "write z" })] } : "parent done";
  } }); };

  it("suspends a delegated specialist's write by default when durableApprovals and delegation are set", async () => {
    const root = await workspace(dirs);
    const shared = writerProvider();
    const a = await createOmegaAgent({ provider: shared, workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist });
    const d = await a.run({ task: "Delegate.", sessionId: "sp" }); await a.close();
    expect(d.status).toBe("suspended");
    expect(d.pendingApproval!.agent).toBe("writer");
    expect(d.pendingApproval!.requests.map((r) => ({ callId: r.callId, toolName: r.toolName }))).toEqual([{ callId: "cw", toolName: "file_write" }]);
    expect(await exists(path.join(root, "z.txt"))).toBe(false);
    const b = await createOmegaAgent({ provider: shared, workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist });
    const r = await b.run({ sessionId: "sp", resume: { approvalId: d.pendingApproval!.approvalId, decisions: { cw: true } } }); await b.close();
    expect(r.status).toBe("completed");
    expect(await readFile(path.join(root, "z.txt"), "utf8")).toBe("z");
  });

  it("an idle session created before the default upgrades in place; a legacy suspended one is refused naming the opt-out", async () => {
    const root = await workspace(dirs);
    const legacy = await createOmegaAgent({ provider: scriptedModel({ turns: ["hello"] }), workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist, delegatedApprovals: "deny" });
    expect((await legacy.run({ task: "Hi.", sessionId: "up" })).status).toBe("completed"); await legacy.close();
    const fresh = await createOmegaAgent({ provider: writerProvider(), workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist });
    const up = await fresh.run({ task: "Delegate.", sessionId: "up" }); await fresh.close();
    expect(up.status).toBe("suspended");
    expect(up.pendingApproval!.agent).toBe("writer");
    const old = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "m.txt", content: "m" })] }] }), workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist, delegatedApprovals: "deny" });
    const s = await old.run({ task: "Write m.", sessionId: "old" }); await old.close();
    expect(s.status).toBe("suspended");
    const def = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist });
    await expect(def.run({ sessionId: "old", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } }))
      .rejects.toMatchObject({ code: "mismatch", message: expect.stringMatching(/delegatedApprovals: 'deny'/) });
    await def.close();
  });

  it("a session created before both defaults keeps its browser-less tools and gets delegated suspend; a suspended one resumes with deny", async () => {
    const root = await workspace(dirs);
    const stored = async (id: string) => JSON.parse(await readFile(sessionPaths(root, id).state, "utf8")) as { fingerprint: string; config: { tools: string[]; features?: { decisions?: Record<string, unknown> } } };
    const legacy = await createOmegaAgent({ provider: scriptedModel({ turns: ["hello"] }), workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist, delegatedApprovals: "deny", browser: false });
    expect((await legacy.run({ task: "Hi.", sessionId: "both" })).status).toBe("completed"); await legacy.close();
    const before = await stored("both");
    expect(before.config.tools.some((name) => name.startsWith("browser_"))).toBe(false);
    expect(before.config.features?.decisions).not.toHaveProperty("delegatedApprovals");

    const provider = writerProvider();
    const fresh = await createOmegaAgent({ provider, workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist });
    expect(fresh.capabilities.find((c) => c.name === "browser")?.status).toBe("configured");
    const up = await fresh.run({ task: "Delegate.", sessionId: "both" });
    expect(up.status).toBe("suspended");
    expect(up.pendingApproval!.agent).toBe("writer");
    expect(provider.requests.some((request) => (request.tools ?? []).some((tool) => tool.name.startsWith("browser_")))).toBe(false);
    const after = await stored("both");
    expect(after.config.features?.decisions?.delegatedApprovals).toBe("suspend");
    expect(after.config.tools).toEqual(before.config.tools);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    const done = await fresh.run({ sessionId: "both", resume: { approvalId: up.pendingApproval!.approvalId, decisions: { cw: true } } }); await fresh.close();
    expect(done.status).toBe("completed");
    expect(await readFile(path.join(root, "z.txt"), "utf8")).toBe("z");

    const old = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "m.txt", content: "m" })] }] }), workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist, delegatedApprovals: "deny", browser: false });
    const s = await old.run({ task: "Write m.", sessionId: "both-old" }); await old.close();
    expect(s.status).toBe("suspended");
    const def = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist });
    await expect(def.run({ sessionId: "both-old", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } }))
      .rejects.toMatchObject({ code: "mismatch", message: expect.stringMatching(/delegatedApprovals: 'deny'/) });
    await def.close();
    const deny = await createOmegaAgent({ provider: scriptedModel({ turns: ["done"] }), workspaceRoot: root, durableApprovals: true, delegation: writerSpecialist, delegatedApprovals: "deny" });
    expect((await deny.run({ sessionId: "both-old", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } })).status).toBe("completed");
    await deny.close();
    expect(await readFile(path.join(root, "m.txt"), "utf8")).toBe("m");
  });

  it("replays a delegation that finished before the suspended write instead of running the specialist again", async () => {
    const root = await workspace(dirs);
    const counts: Record<string, number> = {};
    const provider = () => functionModel({ respond: (request) => {
      const who = agentId(request); counts[who] = (counts[who] ?? 0) + 1;
      if (who === "reader") return counts[who] === 1 ? { toolCalls: [call("cr", "file_read", { path: "data/west.csv" })] } : "west total 115";
      return counts[who] === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "reader", task: "Total west." }), call("w", "file_write", { path: "report.md", content: "west 115" })] } : "reported";
    } });
    const config = { workspaceRoot: root, durableApprovals: true, delegation: { subagents: [{ name: "reader", description: "reads", instructions: "Read." }] } };
    const a = await createOmegaAgent({ provider: provider(), ...config });
    const s = await a.run({ task: "Report west.", sessionId: "rep" }); await a.close();
    expect(s.status).toBe("suspended");
    expect(counts.reader).toBe(2);
    expect(s.pendingApproval!.requests.map((r) => r.callId)).toEqual(["w"]);
    const b = await createOmegaAgent({ provider: provider(), ...config });
    const { events, result } = await collect(b.stream({ sessionId: "rep", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } }));
    await b.close();
    expect(result.status).toBe("completed");
    expect(counts.reader).toBe(2);
    const replayed = events.find((e) => e.type === "tool-result" && e.tool === "omega_delegate");
    expect((replayed as { result: { metadata?: { replayed?: boolean } } }).result.metadata?.replayed).toBe(true);
    expect(await readFile(path.join(root, "report.md"), "utf8")).toBe("west 115");
  });

  it("a callback may suspend; MCP read declarations are pinned; a resume that fails before any effect goes back to the same suspension", async () => {
    const root = await workspace(dirs);
    const ledger = path.join(root, "ledger.txt"), log = path.join(root, "ledger-log.jsonl");
    const server = (command: string, readOnlyTools?: string[]) => ({ servers: [{ name: "ledger", command, args: [LEDGER, ledger, log], ...(readOnlyTools ? { readOnlyTools } : {}) }] });
    const a = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("w", "mcp_ledger_append_entry", { entry: "one" })] }] }),
      workspaceRoot: root, durableApprovals: true, mcp: server(process.execPath), approval: (request) => request.toolName === "mcp_ledger_append_entry" ? "suspend" : false });
    const s = await a.run({ task: "Record one.", sessionId: "cb" }); await a.close();
    expect(s.status).toBe("suspended");
    const decision = { sessionId: "cb", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } };
    // The same server with the pending write re-declared read-only: the session identity differs, so the resume is
    // refused before anything runs; a resume can never downgrade a pending write to a read.
    const downgraded = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root, durableApprovals: true, mcp: server(process.execPath, ["append_entry"]) });
    await expect(downgraded.run(decision)).rejects.toMatchObject({ code: "mismatch" }); await downgraded.close();
    expect((await readOmegaAgentSession(root, "cb"))?.execution).toBe("suspended");
    // Same identity, but the server cannot start: the resume fails before its turn runs and the suspension is put back.
    const broken = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root, durableApprovals: true, mcp: server(path.join(root, "missing-node")) });
    const failed = await broken.run(decision); await broken.close();
    expect(failed.status).toBe("failed");
    expect(failed.session?.execution).toBe("suspended");
    expect(failed.pendingApproval?.approvalId).toBe(s.pendingApproval!.approvalId);
    expect(await exists(ledger)).toBe(false);
    const b = await createOmegaAgent({ provider: scriptedModel({ turns: ["recorded"] }), workspaceRoot: root, durableApprovals: true, mcp: server(process.execPath) });
    const again = await b.run(decision);
    expect(again.status).toBe("completed");
    await expect(b.run(decision)).rejects.toMatchObject({ code: "not_suspended" }); await b.close();
    expect(await readFile(ledger, "utf8")).toBe("one\n");
  });

  it("keeps a recorded answer to the restored turn: a later call with the same id, tool and arguments is a new request", async () => {
    const root = await workspace(dirs);
    const charge = call("c1", "mcp_ledger_append_entry", { entry: "K" });
    // c1 is answered by the callback in process, c2 suspends; the resume approves c2 and the model then repeats c1
    // exactly (providers that number call ids by position repeat them). toolConcurrency 1: c1 settles before c2 is asked.
    const scenario = async (inProcess: boolean, later: boolean) => {
      const sessionId = `kept-${inProcess}`, ledger = path.join(root, `ledger-${inProcess}.txt`);
      const config = { workspaceRoot: root, durableApprovals: true, toolConcurrency: 1,
        mcp: { servers: [{ name: "ledger", command: process.execPath, args: [LEDGER, ledger, path.join(root, `log-${inProcess}.jsonl`)] }] } };
      const a = await createOmegaAgent({ ...config, provider: scriptedModel({ turns: [{ toolCalls: [charge, call("c2", "file_write", { path: `y-${inProcess}.txt`, content: "y" })] }] }),
        approval: (request) => request.callId === "c1" ? inProcess : "suspend" });
      const s = await a.run({ task: "Charge K, then write y.", sessionId }); await a.close();
      expect(s.status).toBe("suspended");
      expect(s.pendingApproval!.requests.map((r) => r.callId)).toEqual(["c2"]);
      expect(await lines(ledger)).toEqual(inProcess ? ["K"] : []);
      const asked: string[] = [];
      const b = await createOmegaAgent({ ...config, provider: scriptedModel({ turns: [{ toolCalls: [charge] }, "done"] }),
        approval: (request) => { asked.push(request.callId); return later; } });
      const { events, result } = await collect(b.stream({ sessionId, resume: { approvalId: s.pendingApproval!.approvalId, decisions: { c2: true } } }));
      await b.close();
      const approvals = events.filter((e): e is Extract<OmegaAgentEvent, { type: "approval" }> => e.type === "approval" && e.request.callId === "c1");
      return { result, asked, decided: approvals.map((e) => e.decided ?? "asked"), ledger: await lines(ledger), wrote: await exists(path.join(root, `y-${inProcess}.txt`)) };
    };
    // Approved in process, then a deny-all resume: the restored c1 is replayed, the repeat reaches the callback and is
    // denied, so one approval gives one charge.
    const approved = await scenario(true, false);
    expect(approved.result.status).toBe("completed");
    expect(approved.asked).toEqual(["c1"]);
    expect(approved.decided).toEqual(["asked"]);
    expect(approved.ledger).toEqual(["K"]);
    expect(approved.wrote).toBe(true);
    // Denied in process, then an approve-all resume: the restored turn keeps the denial without asking, and the repeat
    // is asked (not silently denied) and charges once.
    const denied = await scenario(false, true);
    expect(denied.result.status).toBe("completed");
    expect(denied.asked).toEqual(["c1"]);
    expect(denied.decided).toEqual([false, "asked"]);
    expect(denied.ledger).toEqual(["K"]);
    expect(denied.wrote).toBe(true);
  });

  it("refuses a decision record edited on disk", async () => {
    const root = await workspace(dirs);
    const a = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "e.txt", content: "safe" })] }] }), workspaceRoot: root, durableApprovals: true });
    const s = await a.run({ task: "Write e.", sessionId: "ed" }); await a.close();
    const file = sessionPaths(root, "ed").decision;
    await writeFile(file, (await readFile(file, "utf8")).replaceAll("\"safe\"", "\"evil\""));
    const b = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root, durableApprovals: true });
    const refused = await b.run({ sessionId: "ed", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } }).catch((e: unknown) => e);
    await b.close();
    expect(refused).toBeInstanceOf(OmegaAgentSessionError);
    expect((refused as OmegaAgentSessionError).code).toBe("corrupt");
    expect(await exists(path.join(root, "e.txt"))).toBe(false);
  });

  // The provider could not parse the call's argument text: core keeps `{}` plus the reason and refuses the call in process.
  const unparsed = (id: string, name: string, argumentsError = `arguments are not valid JSON (Unexpected end of JSON input; 23 characters, ${id})`) =>
    ({ ...call(id, name, {}), argumentsError });

  it("refuses a read whose arguments did not parse again when its suspended turn resumes, instead of running it with no arguments", async () => {
    const root = await workspace(dirs);
    const a = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "out.txt", content: "A" }), unparsed("l", "file_list")] }] }),
      workspaceRoot: root, durableApprovals: true });
    const s = await a.run({ task: "Write out.", sessionId: "unparsed-read" }); await a.close();
    expect(s.status).toBe("suspended");
    expect(s.pendingApproval!.requests.map((r) => r.callId)).toEqual(["w"]);
    const second = functionModel({ id: "scripted", respond: (request) => `l=${toolText(request, "l")}` });
    const b = await createOmegaAgent({ provider: second, workspaceRoot: root, durableApprovals: true });
    const r = await b.run({ sessionId: "unparsed-read", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } }); await b.close();
    expect(r.status).toBe("completed");
    expect(await readFile(path.join(root, "out.txt"), "utf8")).toBe("A");
    // Refused with the same reason as in process; the workspace root (file_list's default) was not listed.
    expect(r.output).toContain("Invalid input for file_list: arguments are not valid JSON (Unexpected end of JSON input; 23 characters, l). Re-send the call");
    expect(r.output).not.toContain("data");
  });

  it("never asks to approve a write whose arguments did not parse, and refuses it again on resume; its reason is part of the hashed record", async () => {
    const root = await workspace(dirs);
    // Longer than the 1000 characters a record holds (an odd provider's reason): it is cut, so the record still parses.
    const reason = `arguments are not valid JSON (${"x".repeat(1200)})`;
    const a = await createOmegaAgent({ provider: scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "out.txt", content: "A" }), unparsed("e", "workspace_edit", reason)] }] }),
      workspaceRoot: root, durableApprovals: true });
    const s = await a.run({ task: "Write out.", sessionId: "unparsed-write" }); await a.close();
    expect(s.status).toBe("suspended");
    // Core refused e before approval, so nobody is asked to approve an edit with no arguments.
    expect(s.pendingApproval!.requests.map((r) => r.callId)).toEqual(["w"]);
    const file = sessionPaths(root, "unparsed-write").decision;
    const record = await readFile(file, "utf8");
    expect(JSON.parse(record).argumentErrors).toEqual({ e: reason.slice(0, 1000) });
    const decision = { sessionId: "unparsed-write", resume: { approvalId: s.pendingApproval!.approvalId, decisions: { w: true } } };
    const attempt = async (edited: object) => {
      await writeFile(file, JSON.stringify(edited));
      const c = await createOmegaAgent({ provider: scriptedModel({ turns: ["x"] }), workspaceRoot: root, durableApprovals: true });
      try { return await c.run(decision).catch((error: unknown) => error); } finally { await c.close(); }
    };
    // Dropped (e would run with `{}`) or moved onto a pending request: refused as corrupt, nothing runs.
    const { argumentErrors: reasons, ...dropped } = JSON.parse(record) as { argumentErrors: Record<string, string> };
    expect(await attempt(dropped)).toMatchObject({ code: "corrupt", message: expect.stringMatching(/does not match its approval id/) });
    expect(await attempt({ ...dropped, argumentErrors: { w: reasons.e } })).toMatchObject({ code: "corrupt", message: expect.stringMatching(/argumentErrors\.w /) });
    expect(await exists(path.join(root, "out.txt"))).toBe(false);
    await writeFile(file, record);
    const b = await createOmegaAgent({ provider: functionModel({ id: "scripted", respond: (request) => `e=${toolText(request, "e")}` }), workspaceRoot: root, durableApprovals: true });
    const r = await b.run(decision); await b.close();
    expect(r.status).toBe("completed");
    expect(await readFile(path.join(root, "out.txt"), "utf8")).toBe("A");
    expect(r.output).toContain(`Invalid input for workspace_edit: ${reason.slice(0, 1000)}. Re-send the call`);
  });
});
