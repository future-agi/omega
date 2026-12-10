// Installed native Python child through the Studio bridge entry, no model/network service. Cloud-only integration:
// LANGGRAPH_STATELESS_VENV names the prepared LangGraph venv; absence is NOT_RUN, never a skipped pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";
import type { BridgeFrame } from "./protocol.js";
import { threadFileOf } from "./thread-state.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "packages/studio-adapter-bridge/dist/runtimes.js");
let python = "";
const roots: string[] = [];
const children: Extract<BridgeStart, { ok: true }>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) { child.process.stop(); await child.process.exited; }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function venv(): string {
  const raw = process.env.LANGGRAPH_STATELESS_VENV;
  expect(Boolean(raw), "cloud prerequisite LANGGRAPH_STATELESS_VENV must name the prepared LangGraph venv; absence is NOT_RUN, never a skipped pass").toBe(true);
  if (!raw) throw new Error("NOT_RUN: missing LANGGRAPH_STATELESS_VENV");
  // Absolute before probing or linking: a relative target would make root/.venv a self-link.
  const value = path.resolve(raw);
  expect(existsSync(path.join(value, "bin/python")), "LANGGRAPH_STATELESS_VENV contains its Python interpreter").toBe(true);
  return value;
}
async function start() {
  expect(existsSync(LAUNCHER), "installed bridge launcher exists").toBe(true);
  const prepared = venv();
  python = path.join(prepared, "bin/python");
  const scratch = path.join(ROOT, ".omega/row37/studio");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "native-")); roots.push(root);
  symlinkSync(prepared, path.join(root, ".venv"), "dir");
  const source = readFileSync(path.join(ROOT, "sdks/python/omega_bridge/test_langgraph_stateless.py"), "utf8").split("SOURCE = '''")[1]!.split("'''")[0]!;
  writeFileSync(path.join(root, "selected.py"), source);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));
  const dataRoot = path.join(root, ".omega/bridge");
  const started = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, LAUNCHER], cwd: root, env: [] },
    root, dataRoot, timeoutMs: 15_000, environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error("native child did not start");
  children.push(started);
  const body = bridgeEntryKind.load(started.values[0]!);
  return { root, dataRoot, body, app: body.fixture.app, started };
}
function count(root: string, thread: string) {
  const result = spawnSync(python, ["-I", "-c", "import pathlib,sqlite3,sys; print(sum(sqlite3.connect(p).execute('SELECT count(*) FROM checkpoints WHERE thread_id=?',(sys.argv[2],)).fetchone()[0] for p in pathlib.Path(sys.argv[1]).rglob('checkpoints.sqlite3')))", root, thread], { encoding: "utf8" });
  expect(result.status).toBe(0);
  return Number(result.stdout.trim());
}
it("native Studio stateless outputs stay isolated and leave no thread or checkpoint rows", async () => {
  const { root, dataRoot, body, app } = await start();
  const durable = await app.runWorkflow(body.workflow, { value: "seed", mode: "ok" }, { sessionId: "durable" });
  expect(durable.status).toBe("succeeded");
  const before = count(root, "durable"); expect(before).toBeGreaterThan(0);
  const runs = await Promise.all(["one", "two"].map(value => app.runWorkflow(body.workflow, { value, mode: "ok" })));
  for (const [index, run] of runs.entries()) {
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ value: ["one-native", "two-native"][index], mode: "ok" });
    expect(existsSync(threadFileOf(dataRoot, "chosen", run.id))).toBe(false);
    expect(count(root, run.id)).toBe(0);
  }
  expect(count(root, "durable")).toBe(before);
}, 30_000);
it("native Studio stateless interrupts keep their pause (kept: paused) instead of being refused", async () => {
  const { root, body, app, started } = await start();
  // The bridge frame is the first layer that carries the committed error code.
  const frames: BridgeFrame[] = [];
  for await (const frame of new BridgeClient(started.process.connection).run({
    runId: "stateless-bridge", entryId: "chosen", threadId: null, input: { value: "pause", mode: "interrupt" },
    previous: null, history: [], resume: null, traceparent: "00-00000000000000000000000000000001-0000000000000001-01", contentLane: true
  }, undefined)) frames.push(frame);
  // K3: the pause is kept (cap 100, TTL 7 days, erase-covered), so its checkpoints stay until it is answered or cancelled.
  expect(frames.at(-1)).toMatchObject({ kind: "interrupt", value: "approval" });
  expect(count(root, "stateless-bridge")).toBeGreaterThan(0);
  // Studio shows the run as waiting and the child keeps its checkpoints. A run-id-addressed resume route is K3b (open):
  // until then the kept rows are freed by the 7-day TTL, erase, or the child-side answer/cancel.
  const run = await app.runWorkflow(body.workflow, { value: "pause", mode: "interrupt" });
  expect(run.status).toBe("waiting");
  expect(count(root, run.id)).toBeGreaterThan(0);
  // K3b: the run's saved bridge state names the kept thread (the run id), which Studio links the run to.
  expect((run.checkpoints.at(-1)!.state.bridge as { keptThreadId?: string }).keptThreadId).toBe(run.id);
}, 30_000);
