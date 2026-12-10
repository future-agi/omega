import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// Real separate processes against the BUILT packages, deterministic function models only. Each host process
// builds its own handle from the same configuration; nothing is shared but the workspace on disk.
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(repo, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(repo, "packages/core/dist/testing.js")).href;
const LEDGER = fileURLToPath(new URL("./fixtures/mcp-ledger-server.mjs", import.meta.url));
const HOST = `
import { existsSync } from "node:fs";
import { createOmegaAgent, readOmegaAgentSession } from ${JSON.stringify(agents)};
import { functionModel } from ${JSON.stringify(testing)};
const c = JSON.parse(process.env.CHILD_CONFIG);
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const provider = functionModel({ id: "scripted", respond: (request, { call }) => {
  out({ kind: "model", call });
  if (c.mode !== "suspend") return "continued after the decision";
  return { toolCalls: [{ id: "w", name: "file_write", arguments: { path: "report.md", content: "total 255" } }, { id: "p", name: c.tool, arguments: { entry: "invoice-7" } }] };
} });
const handle = await createOmegaAgent({ provider, workspaceRoot: c.root, durableApprovals: true, maxModelCalls: 4, toolTimeoutMs: 60000,
  mcp: { servers: [{ name: "ledger", command: process.execPath, args: c.serverArgs, env: { LEDGER_SLOW_MS: "4000" } }] } });
try {
  // A barrier: both racing hosts are loaded and ready before either resumes.
  if (c.barrier) { out({ kind: "ready" }); while (!existsSync(c.barrier)) await new Promise((r) => setTimeout(r, 2)); }
  if (c.mode === "suspend") {
    const result = await handle.run({ task: "Write the report and record invoice 7.", sessionId: "acct" });
    out({ kind: "result", status: result.status, pendingApproval: result.pendingApproval, session: result.session });
    // Keep running, as a host waiting for a human would: the interval holds the event loop open until the kill.
    if (c.wait) { setInterval(() => {}, 60000); out({ kind: "waiting" }); await new Promise(() => {}); }
  } else if (c.mode === "resume") {
    for await (const event of handle.stream({ sessionId: "acct", resume: { approvalId: c.approvalId, decisions: c.decisions } })) {
      if (event.type === "resumed") out({ kind: "resumed" });
      if (event.type === "tool-start") out({ kind: "tool-start", tool: event.tool });
      if (event.type === "finish") out({ kind: "result", status: event.result.status, output: event.result.output, session: event.result.session });
    }
  } else if (c.mode === "inspect") {
    out({ kind: "snapshot", snapshot: await readOmegaAgentSession(c.root, "acct") });
  } else if (c.mode === "reconcile") {
    out({ kind: "reconciled", result: await handle.reconcile({ sessionId: "acct", outcomes: c.outcomes }) });
    const next = await handle.run({ task: "Continue.", sessionId: "acct" });
    out({ kind: "result", status: next.status, session: next.session });
  }
} catch (error) {
  out({ kind: "error", code: error.code, message: error.message }); process.exitCode = 3;
} finally { await handle.close(); }
`;
type Line = { kind: string; [key: string]: unknown };
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-p4-proc-"))); dirs.push(root);
  const home = path.join(root, ".host-home"); await mkdir(path.join(home, "tmp"), { recursive: true });
  await writeFile(path.join(root, "notes.txt"), "east 255");
  const ledger = path.join(root, "ledger.txt"), log = path.join(root, "ledger-log.jsonl");
  // Isolated environment: no inherited HOME, XDG, git config or credentials.
  const env = { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), TMPDIR: path.join(home, "tmp") };
  return { root, ledger, log, env, entries: async () => (await readFile(ledger, "utf8").catch(() => "")).split("\n").filter(Boolean) };
}
function host(env: NodeJS.ProcessEnv, config: Record<string, unknown>) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", HOST], { env: { ...env, CHILD_CONFIG: JSON.stringify(config) }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const lines: Line[] = []; let stderr = "";
  child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
  createInterface({ input: child.stdout! }).on("line", (line) => { try { lines.push(JSON.parse(line) as Line); } catch { /* not ours */ } });
  const exited = new Promise<number | string | null>((resolve) => child.on("close", (code, signal) => resolve(code ?? signal)));
  const until = async (check: () => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end && child.exitCode === null && child.signalCode === null) await new Promise((r) => setTimeout(r, 25));
    return check();
  };
  return { child, lines, exited, until, stderr: () => stderr, find: (kind: string) => lines.find((l) => l.kind === kind) };
}

describe("Omega Agents Phase 4 durable approvals across real processes", () => {
  it("kill -9 at a pending approval; a fresh process approves once and continues; a second resume is refused; no effect twice", async () => {
    const fx = await fixture();
    const serverArgs = [LEDGER, fx.ledger, fx.log];
    const a = host(fx.env, { mode: "suspend", root: fx.root, serverArgs, tool: "mcp_ledger_append_entry", wait: true });
    expect(await a.until(() => a.find("waiting") !== undefined, 60_000)).toBe(true);
    const suspended = a.find("result")!;
    expect(suspended.status).toBe("suspended");
    expect(a.child.exitCode).toBeNull();
    a.child.kill("SIGKILL");
    expect(await a.exited).toBe("SIGKILL");
    const pending = suspended.pendingApproval as { approvalId: string; requests: { callId: string }[] };
    expect(pending.requests.map((r) => r.callId)).toEqual(["w", "p"]);
    expect(await fx.entries()).toEqual([]);
    const b = host(fx.env, { mode: "resume", root: fx.root, serverArgs, approvalId: pending.approvalId, decisions: { w: true, p: true } });
    expect(await b.exited).toBe(0);
    expect(b.find("result")).toMatchObject({ status: "completed", output: "continued after the decision", session: { execution: "idle" } });
    // The resumed turn sent no model call before its tools: one call, for the answer after them.
    expect(b.lines.filter((l) => l.kind === "model")).toHaveLength(1);
    expect(await readFile(path.join(fx.root, "report.md"), "utf8")).toBe("total 255");
    expect(await fx.entries()).toEqual(["invoice-7"]);
    const again = host(fx.env, { mode: "resume", root: fx.root, serverArgs, approvalId: pending.approvalId, decisions: { w: true, p: true } });
    expect(await again.exited).toBe(3);
    expect(again.find("error")).toMatchObject({ code: "not_suspended" });
    expect(again.lines.some((l) => l.kind === "model")).toBe(false);
    expect(await fx.entries()).toEqual(["invoice-7"]);
  }, 180_000);

  it("two processes resume the same suspension at once: exactly one runs it, the other is refused, the effect happens once", async () => {
    const fx = await fixture();
    const serverArgs = [LEDGER, fx.ledger, fx.log];
    const a = host(fx.env, { mode: "suspend", root: fx.root, serverArgs, tool: "mcp_ledger_append_slow" });
    expect(await a.exited).toBe(0);
    const pending = a.find("result")!.pendingApproval as { approvalId: string };
    const barrier = path.join(fx.root, ".host-home", "go");
    const resume = { mode: "resume", root: fx.root, serverArgs, approvalId: pending.approvalId, decisions: { w: true, p: true }, barrier };
    const [b1, b2] = [host(fx.env, resume), host(fx.env, resume)];
    expect(await b1.until(() => b1.find("ready") !== undefined, 60_000) && await b2.until(() => b2.find("ready") !== undefined, 60_000)).toBe(true);
    await writeFile(barrier, "go");
    const codes = await Promise.all([b1.exited, b2.exited]);
    const outcomes = [b1, b2].map((h) => h.find("result")?.status ?? h.find("error")?.code);
    expect(codes.sort()).toEqual([0, 3]);
    expect(outcomes.filter((o) => o === "completed")).toHaveLength(1);
    // Both start from the barrier while the winner holds the session (its slow effect takes 4 s), so the loser is
    // normally refused as busy; on a very loaded host it may only arrive after the winner finished and is then
    // refused as not_suspended. Either way it is refused before it reads anything or sends a model call.
    expect(outcomes.filter((o) => o === "busy" || o === "not_suspended")).toHaveLength(1);
    process.stdout.write(`concurrent resume refusal: ${outcomes.find((o) => o !== "completed")}\n`);
    const loser = [b1, b2].find((h) => h.find("error") !== undefined)!;
    expect(loser.lines.some((l) => l.kind === "model" || l.kind === "tool-start")).toBe(false);
    expect(await fx.entries()).toEqual(["invoice-7"]);
  }, 180_000);

  it("kill -9 during the approved effect: never replayed; an explicit reconciliation state, cleared only by declaring it", async () => {
    const fx = await fixture();
    const serverArgs = [LEDGER, fx.ledger, fx.log];
    const a = host(fx.env, { mode: "suspend", root: fx.root, serverArgs, tool: "mcp_ledger_append_hang" });
    expect(await a.exited).toBe(0);
    const pending = a.find("result")!.pendingApproval as { approvalId: string };
    const b = host(fx.env, { mode: "resume", root: fx.root, serverArgs, approvalId: pending.approvalId, decisions: { w: true, p: true } });
    const end = Date.now() + 60_000;
    while ((await fx.entries()).length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(await fx.entries()).toEqual(["invoice-7"]);
    b.child.kill("SIGKILL");
    expect(await b.exited).toBe("SIGKILL");
    const inspect = host(fx.env, { mode: "inspect", root: fx.root, serverArgs });
    await inspect.exited;
    const snapshot = inspect.find("snapshot")!.snapshot as { execution: string; uncertainEffects: string[]; claim?: { alive: unknown } };
    expect(snapshot.execution).toBe("running");
    expect(snapshot.claim).toMatchObject({ alive: false });
    expect(snapshot.uncertainEffects).toEqual(expect.arrayContaining([expect.stringMatching(/^mcp_ledger_append_hang \{"entry":"invoice-7"\} \[started, outcome unknown\] step [0-9a-f]{12}#1$/)]));
    // The approved file write finished before the kill: named too (it happened but is not in the conversation).
    expect(snapshot.uncertainEffects).toEqual(expect.arrayContaining([expect.stringMatching(/^file_write \{"path":"report.md","content":"total 255"\} \[succeeded, not in the conversation\] step /)]));
    expect(snapshot.uncertainEffects).toHaveLength(2);
    const retry = host(fx.env, { mode: "resume", root: fx.root, serverArgs, approvalId: pending.approvalId, decisions: { w: true, p: true } });
    expect(await retry.exited).toBe(3);
    expect(retry.find("error")).toMatchObject({ code: "interrupted" });
    expect(String(retry.find("error")!.message)).toContain("mcp_ledger_append_hang");
    expect(String(retry.find("error")!.message)).toContain("reconcile({ sessionId, outcomes })");
    expect(await fx.entries()).toEqual(["invoice-7"]);
    const outcomes = Object.fromEntries(snapshot.uncertainEffects.map((label) => [label, "applied"]));
    const c = host(fx.env, { mode: "reconcile", root: fx.root, serverArgs, outcomes });
    expect(await c.exited).toBe(0);
    expect(c.find("reconciled")).toMatchObject({ result: { execution: "idle" } });
    expect(c.find("result")).toMatchObject({ status: "completed", session: { execution: "idle" } });
    expect(await fx.entries()).toEqual(["invoice-7"]);
  }, 180_000);
});
