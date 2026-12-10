// Installed native Python child through the Studio bridge entry, no model/network service. Cloud-only integration:
// LANGGRAPH_STATELESS_VENV names the prepared LangGraph venv; absence is NOT_RUN, never a skipped pass.
// A Studio-shaped run (`metadata.recursionLimit`) must end as native `graph.invoke(..., {"recursion_limit": N})` does.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "packages/studio-adapter-bridge/dist/runtimes.js");
const LOOPS = 10;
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
const loopSource = () => readFileSync(path.join(ROOT, "sdks/python/omega_bridge/test_langgraph_recursion_limit.py"), "utf8")
  .split("LOOP_SOURCE = '''")[1]!.split("'''")[0]!.replaceAll("{{", "{").replaceAll("}}", "}").replace("{loops}", String(LOOPS));
/** The native oracle: does the graph finish in-process under `limit`, and which exception ends it. */
function native(python: string, source: string, limit: number): { outcome: string; n?: number } {
  const program = "import sys,json\nns={}\nexec(sys.argv[1],ns)\nfrom langgraph.errors import GraphRecursionError\n"
    + "try:\n  print(json.dumps({'outcome':'final','n':ns['agent'].invoke({'n':0},{'recursion_limit':int(sys.argv[2])})['n']}))\n"
    + "except GraphRecursionError:\n  print(json.dumps({'outcome':'recursion_limit'}))\n";
  const result = spawnSync(python, ["-I", "-c", program, source, String(limit)], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()) as { outcome: string; n?: number };
}
async function start() {
  expect(existsSync(LAUNCHER), "installed bridge launcher exists").toBe(true);
  const prepared = venv();
  const scratch = path.join(ROOT, ".omega/recursion-forward/studio");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "native-")); roots.push(root);
  symlinkSync(prepared, path.join(root, ".venv"), "dir");
  const source = loopSource();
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
  return { python: path.join(prepared, "bin/python"), source, body, app: body.fixture.app };
}
it("a Studio run's metadata.recursionLimit ends like native recursion_limit, below and above the loop count", async () => {
  const { python, source, body, app } = await start();
  let ran = 0;
  for (const limit of [1, 3, LOOPS, LOOPS + 1, LOOPS + 5, 50]) {
    const expected = native(python, source, limit);
    const run = await app.runWorkflow(body.workflow, { n: 0 }, { metadata: { recursionLimit: limit } });
    ran++;
    if (expected.outcome === "final") {
      expect([limit, run.status, run.output]).toEqual([limit, "succeeded", { n: expected.n }]);
    } else {
      expect([limit, run.status]).toEqual([limit, "failed"]);
      expect(JSON.stringify(run.output)).toContain("GraphRecursionError");
    }
  }
  expect(ran).toBe(6);
  const free = await app.runWorkflow(body.workflow, { n: 0 });
  expect(free.status).toBe("succeeded");
}, 120_000);
