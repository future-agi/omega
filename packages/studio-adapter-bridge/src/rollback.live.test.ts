// LangGraph rollback through the Studio bridge entry against a REAL Python LangGraph child (rsi bridge-rollback), no
// model or network service. A run aborted with Studio's rollback reason (name "StudioRunRollback") while its node runs
// leaves the thread's SQLite checkpoints exactly as they were before the run; an ordinary abort keeps them (interrupt).
// Cloud-only integration, like stateless.live.test.ts: LANGGRAPH_STATELESS_VENV names the prepared LangGraph venv;
// absence is NOT_RUN, never a skipped pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";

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
  const value = path.resolve(raw);
  expect(existsSync(path.join(value, "bin/python")), "LANGGRAPH_STATELESS_VENV contains its Python interpreter").toBe(true);
  return value;
}
async function start() {
  expect(existsSync(LAUNCHER), "installed bridge launcher exists").toBe(true);
  const prepared = venv();
  python = path.join(prepared, "bin/python");
  const scratch = path.join(ROOT, ".omega/bridge-rollback/studio");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "native-")); roots.push(root);
  symlinkSync(prepared, path.join(root, ".venv"), "dir");
  // The same graph the stateless suite uses: mode "hold" touches ./started, then waits forever inside its node.
  const source = readFileSync(path.join(ROOT, "sdks/python/omega_bridge/test_langgraph_stateless.py"), "utf8").split("SOURCE = '''")[1]!.split("'''")[0]!;
  writeFileSync(path.join(root, "selected.py"), source);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));
  const started = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, LAUNCHER], cwd: root, env: [] },
    root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 15_000, environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error("native child did not start");
  children.push(started);
  const body = bridgeEntryKind.load(started.values[0]!);
  return { root, body, app: body.fixture.app };
}
/** Every checkpoint row of the thread, with its values, in the order SQLite keeps them. */
function rows(root: string, thread: string): string[] {
  const script = [
    "import pathlib,sqlite3,sys",
    "from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer",
    "serde = JsonPlusSerializer()",
    "out = []",
    "for p in sorted(pathlib.Path(sys.argv[1]).rglob('checkpoints.sqlite3')):",
    "    for cid, kind, blob in sqlite3.connect(p).execute('SELECT checkpoint_id, type, checkpoint FROM checkpoints WHERE thread_id=? ORDER BY checkpoint_id', (sys.argv[2],)):",
    "        out.append(cid + ' ' + repr(serde.loads_typed((kind, blob)).get('channel_values', {}).get('value')))",
    "print('\\n'.join(out))"
  ].join("\n");
  const result = spawnSync(python, ["-I", "-c", script, root, thread], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim().split("\n").filter(Boolean);
}
async function untilStarted(root: string): Promise<void> {
  const marker = path.join(root, "started");
  for (let tries = 0; tries < 300 && !existsSync(marker); tries += 1) await new Promise(resolve => setTimeout(resolve, 50));
  expect(existsSync(marker), "the held node started").toBe(true);
  rmSync(marker);
}
function rollbackReason(): Error {
  const reason = new Error("cancelled");
  reason.name = "StudioRunRollback";
  return reason;
}

it("BR-LIVE-ROLLBACK a rolled-back run leaves the thread's native checkpoints as they were before it", async () => {
  const { root, body, app } = await start();
  const seed = await app.runWorkflow(body.workflow, { value: "seed", mode: "ok" }, { sessionId: "durable" });
  expect(seed.status).toBe("succeeded");
  const before = rows(root, "durable");
  expect(before.length).toBeGreaterThan(0);
  const controller = new AbortController();
  const running = app.runWorkflow(body.workflow, { value: "rolled", mode: "hold" }, { sessionId: "durable", signal: controller.signal });
  await untilStarted(root);
  // The run wrote its input checkpoint before its node started.
  expect(rows(root, "durable").length).toBeGreaterThan(before.length);
  controller.abort(rollbackReason());
  const run = await running;
  expect(run.status).toBe("failed");
  expect(run.output).toMatchObject({ error: "The run was cancelled.", rolledBack: true });
  expect(rows(root, "durable")).toEqual(before);
  // The thread continues from the state before the rolled-back run.
  const next = await app.runWorkflow(body.workflow, { value: "next", mode: "ok" }, { sessionId: "durable" });
  expect(next.status).toBe("succeeded");
  expect(next.output).toEqual({ value: "next-native", mode: "ok" });
  expect(rows(root, "durable").some(row => row.includes("'rolled'"))).toBe(false);
}, 60_000);

it("BR-LIVE-INTERRUPT an ordinary abort keeps the cancelled run's checkpoints (interrupt)", async () => {
  const { root, body, app } = await start();
  expect((await app.runWorkflow(body.workflow, { value: "seed", mode: "ok" }, { sessionId: "durable" })).status).toBe("succeeded");
  const before = rows(root, "durable");
  const controller = new AbortController();
  const running = app.runWorkflow(body.workflow, { value: "kept", mode: "hold" }, { sessionId: "durable", signal: controller.signal });
  await untilStarted(root);
  controller.abort(new Error("stop"));
  const run = await running;
  expect(run.output).not.toHaveProperty("rolledBack");
  // The bridge settles its cancel after the stream closes; wait for its rows to stop changing.
  let after = rows(root, "durable");
  for (let tries = 0; tries < 40 && after.length <= before.length; tries += 1) {
    await new Promise(resolve => setTimeout(resolve, 50));
    after = rows(root, "durable");
  }
  expect(after.length).toBeGreaterThan(before.length);
  expect(after.some(row => row.includes("'kept'"))).toBe(true);
}, 60_000);
