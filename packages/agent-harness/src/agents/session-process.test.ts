import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sessionPaths } from "./session-store.js";

// Real spawned processes against the BUILT packages, with deterministic in-process providers only.
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(repo, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(repo, "packages/core/dist/testing.js")).href;
const CHILD = `
import { createOmegaAgent } from ${JSON.stringify(agents)};
import { scriptedModel, functionModel } from ${JSON.stringify(testing)};
const { mode, root, sessionId } = JSON.parse(process.env.CHILD_CONFIG);
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const call = (id, name, args) => ({ id, name, arguments: args });
const hang = () => { out({ kind: "entered" }); return new Promise(() => {}); };
const capture = (reply) => (request) => { out({ kind: "request", messages: request.messages }); return reply; };
const turns = {
  record: [{ toolCalls: [call("t1", "omega_todo", { action: "add", title: "Report the vault code" }), call("t2", "omega_todo", { action: "add", title: "Archive notes" })] },
    { toolCalls: [call("t3", "omega_todo", { action: "complete", id: "g2" })] }, "Noted."],
  recall: [capture({ toolCalls: [call("t4", "omega_todo", { action: "add", title: "Follow up" })] }), "Recalled."],
  hold: [hang],
  commitThenHold: [{ toolCalls: [call("c1", "omega_todo", { action: "add", title: "Inspect input" }), call("c2", "file_write", { path: "marker.txt", content: "written once" })] }, hang]
}[mode];
const handle = await createOmegaAgent({ provider: scriptedModel({ turns }), workspaceRoot: root, approval: () => true });
try {
  let result;
  for await (const event of handle.stream({ task: mode === "record" ? "Remember: the vault code is 7421." : "Continue.", sessionId })) {
    if (event.type === "turn") out({ kind: "turn", turn: event.turn });
    if (event.type === "finish") result = event.result;
  }
  out({ kind: "result", status: result.status, session: result.session, todos: result.todos.items.map((item) => [item.id, item.status]) });
} catch (error) {
  out({ kind: "error", name: error.name, code: error.code, message: error.message }); process.exitCode = 3;
} finally { await handle.close(); }
`;

type Line = { kind: string; [key: string]: unknown };
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace(): Promise<string> { const dir = await mkdtemp(path.join(tmpdir(), "omega-session-proc-")); dirs.push(dir); return realpath(dir); }
async function isolatedEnv(): Promise<NodeJS.ProcessEnv> {
  const home = await workspace(); await mkdir(path.join(home, "tmp"));
  return { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), TMPDIR: path.join(home, "tmp") };
}
function start(env: NodeJS.ProcessEnv, mode: string, root: string, sessionId: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], { env: { ...env, CHILD_CONFIG: JSON.stringify({ mode, root, sessionId }) }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const lines: Line[] = []; const waiters: Array<() => void> = []; let stderr = "";
  child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
  createInterface({ input: child.stdout! }).on("line", (line) => { lines.push(JSON.parse(line) as Line); waiters.splice(0).forEach((wake) => wake()); });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => { waiters.splice(0).forEach((wake) => wake()); resolve(code); }));
  return {
    child, lines, exited,
    async waitFor(kind: string): Promise<Line> {
      for (;;) {
        const found = lines.find((line) => line.kind === kind);
        if (found) return found;
        if (child.exitCode !== null) throw new Error(`child exited ${child.exitCode} before ${kind}: ${stderr}`);
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
    async done(): Promise<{ code: number | null; lines: Line[]; stderr: string }> { const code = await exited; return { code, lines, stderr }; }
  };
}
const requestText = (lines: Line[]) => JSON.stringify(lines.filter((line) => line.kind === "request"));

describe("Omega Agents named sessions across real processes", () => {
  it("process B continues process A's committed conversation and todo ids; other sessions and workspaces do not", async () => {
    const env = await isolatedEnv(); const root = await workspace(), other = await workspace();
    const a = await start(env, "record", root, "alpha").done();
    expect(a.code).toBe(0);
    expect(a.lines.at(-1)).toMatchObject({ kind: "result", status: "completed", session: { durable: true, restoredMessages: 0, messages: 8 } });
    const b = await start(env, "recall", root, "alpha").done();
    expect(b.code).toBe(0);
    const request = b.lines.find((line) => line.kind === "request")!.messages as Array<{ role: string; content: string }>;
    expect(JSON.stringify(request)).toContain("the vault code is 7421");
    expect(request.some((m) => m.role === "tool" && m.content.includes('"id":"g1"') && m.content.includes('"id":"g2"'))).toBe(true);
    expect(request.filter((m) => m.role === "user" && m.content.startsWith("[Harness notice: generated by the agent runtime, not written by the user.] Todo closeout reminder"))).toHaveLength(1);
    expect(b.lines.at(-1)).toMatchObject({ kind: "result", status: "completed", session: { restoredMessages: 8, messages: 13, durable: true },
      todos: [["g1", "pending"], ["g3", "pending"], ["g2", "completed"]] });
    for (const [where, id] of [[root, "beta"], [other, "alpha"]] as const) {
      const isolated = await start(env, "recall", where, id).done();
      expect(isolated.code).toBe(0); expect(requestText(isolated.lines)).not.toContain("7421");
      expect(isolated.lines.at(-1)).toMatchObject({ todos: [["g1", "pending"]], session: { restoredMessages: 0 } });
    }
  }, 30_000);

  it("refuses a concurrent process on the same session, runs other sessions, and reports a killed owner as interrupted", async () => {
    const env = await isolatedEnv(); const root = await workspace();
    const holder = start(env, "hold", root, "shared");
    await holder.waitFor("entered");
    const busy = await start(env, "recall", root, "shared").done();
    expect(busy.code).toBe(3); expect(busy.lines.some((line) => line.kind === "request")).toBe(false);
    expect(busy.lines.at(-1)).toMatchObject({ kind: "error", code: "busy" });
    expect(String(busy.lines.at(-1)!.message)).toContain(`pid ${holder.child.pid}`);
    const parallel = await start(env, "recall", root, "separate").done();
    expect(parallel.code).toBe(0);
    holder.child.kill("SIGKILL"); await holder.exited;
    const stale = JSON.parse(await readFile(sessionPaths(root, "shared").state, "utf8"));
    expect(stale.execution.state).toBe("running");
    const after = await start(env, "recall", root, "shared").done();
    expect(after.code).toBe(3); expect(after.lines.some((line) => line.kind === "request")).toBe(false);
    expect(after.lines.at(-1)).toMatchObject({ kind: "error", code: "interrupted" });
    expect(String(after.lines.at(-1)!.message)).toMatch(/run-did-not-finish.*never replayed/);
    const marked = JSON.parse(await readFile(sessionPaths(root, "shared").state, "utf8"));
    expect(marked.execution).toMatchObject({ state: "interrupted", reason: "run-did-not-finish" });
    expect(marked.claim.generation).toBe(stale.claim.generation);
  }, 30_000);

  it("a process killed after a committed turn leaves that exact boundary; the restart refuses without replaying tools", async () => {
    const env = await isolatedEnv(); const root = await workspace();
    const owner = start(env, "commitThenHold", root, "killed");
    await owner.waitFor("turn"); await owner.waitFor("entered");
    owner.child.kill("SIGKILL"); await owner.exited;
    const stored = JSON.parse(await readFile(sessionPaths(root, "killed").state, "utf8"));
    expect(stored.history.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(stored.history[1].toolCalls.map((c: { id: string }) => c.id)).toEqual(["c1", "c2"]);
    expect(stored.history.slice(2).map((m: { toolCallId: string }) => m.toolCallId)).toEqual(["c1", "c2"]);
    expect(stored.todos.goals.open.map((f: { id: string }) => f.id)).toEqual(["g1"]);
    expect(await readFile(path.join(root, "marker.txt"), "utf8")).toBe("written once");
    const restart = await start(env, "recall", root, "killed").done();
    expect(restart.code).toBe(3); expect(restart.lines.some((line) => line.kind === "request" || line.kind === "turn")).toBe(false);
    expect(restart.lines.at(-1)).toMatchObject({ kind: "error", code: "interrupted" });
    expect(String(restart.lines.at(-1)!.message)).toMatch(/revision \d+, 4 messages/);
    const fresh = await start(env, "recall", root, "after-kill").done();
    expect(fresh.code).toBe(0);
  }, 30_000);
});
