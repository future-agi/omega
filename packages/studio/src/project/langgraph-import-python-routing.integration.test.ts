// CLOUD ONLY, slice PY-ROUTE-1. Real protected worker + installed launcher/bootstrap + real SDK.
// PYTHON must name a provisioned Python 3.12.3 venv's absolute bin/python; no installs or model calls here.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflowStreamEvent } from "@omega/core";
import { bridgeDataRoot, bridgeProcessDataDir } from "@omega/studio-adapter-bridge";
import { expect, it } from "vitest";
import { StudioWorkerHost } from "../worker/host.js";
import { runStudioAttempt } from "../runs/executor.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const bridgeRoot = path.join(repo, "packages/studio-adapter-bridge/dist");
const workerEntry = path.join(repo, "packages/studio/dist/worker/worker-main.js");
const selectionHelper = path.join(repo, "sdks/python/omega_bridge/test_langgraph_selection.py");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const preflight = `import contextlib, importlib.util, json, os, sys
from types import SimpleNamespace
sys.path.insert(0, os.path.dirname(sys.argv[1]))  # The helper imports a file beside it.
spec = importlib.util.spec_from_file_location("_routing_selection_helpers", sys.argv[1])
selection = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = selection
spec.loader.exec_module(selection)
args = SimpleNamespace(**json.loads(sys.argv[2]))
with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
    bindings, versions = selection.preflight(args)
    with selection.project(graphs={"chosen": "./selected.py:agent"}) as root:
        with selection.child(root) as runtime:
            check = selection.Assertions()
            check.ready(runtime, ["chosen"])
            check.turn(runtime, "chosen", {"total": 3, "steps": ["input", "selected"]})
print(json.dumps({"python": sys.version.split()[0], "versions": versions,
                  "installedSha256": bindings, "graphSource": selection.GRAPH_SOURCE,
                  "input": selection.INPUT}))
`;
interface Preflight {
  python: string;
  versions: Record<string, string>;
  installedSha256: Record<string, string>;
  graphSource: string;
  input: { total: number; steps: string[] };
}
interface ImportRecord { pid: number; launcherPid: number; optionalPresent: boolean; unlistedPresent: boolean; dotenvValue: string | null }
const DOTENV_VALUE = "synthetic-dotenv-value-never-echoed";
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

const ready = process.env["OMEGA_CLOUD_PROCESS_TESTS"] !== undefined && process.platform === "linux";
const NOT_RUN_REASON = "NOT_RUN: Python routing integration requires OMEGA_CLOUD_PROCESS_TESTS to be set and platform=linux; provision the cloud runtime and Python venv before opting in";
if (!ready) console.info(NOT_RUN_REASON);

it.skipIf(!ready).each([
  { mode: "singleton", name: "R13-P3-I01 protected Studio imported manifest describes and runs only the configured Python graph" },
  { mode: "multiple", name: "R29-I01 protected Studio exposes two Python aliases, runs exact exports, and isolates native checkpoint history on the same thread" },
  { mode: "dotenv", name: "DOTENV-I01 protected Studio stages the variables of a langgraph.json env dotenv file for the real Python graph without echoing them" },
  { mode: "invalid", name: "R29-C03 protected Studio refuses an invalid second selector clearly before importing or running either entry" }
] as const)("$name", async ({ mode }) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-python-protected-")));
  let host: StudioWorkerHost | undefined;
  let workerPid: number | null = null;
  const importLog = path.join(root, "imports.jsonl");
  const records = (): ImportRecord[] => existsSync(importLog)
    ? readFileSync(importLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as ImportRecord) : [];
  try {
    const python = process.env["PYTHON"];
    if (python === undefined || !path.isAbsolute(python) || path.basename(python) !== "python" ||
        path.basename(path.dirname(python)) !== "bin" || !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) {
      throw new Error("SETUP_ERROR: PYTHON must name an absolute pinned venv bin/python");
    }
    // Construct an environment; never inherit provider credentials, tracing keys, proxies or NODE_OPTIONS.
    const environment = {
      PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false",
      LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false",
      SYNTHETIC_ROUTING_UNLISTED: "synthetic-unlisted"
    };
    let fixture: Preflight;
    let launcherSha256: string;
    let workerSha256: string;
    try {
      launcherSha256 = digest(path.join(bridgeRoot, "runtimes.js"));
      workerSha256 = digest(workerEntry);
      const args = {
        bridge_root: bridgeRoot, bootstrap: path.join(bridgeRoot, "omega_bridge/bootstrap.py"),
        fixture: path.join(repo, "sdks/python/omega_bridge/fixtures/langgraph-python"),
        registry_sha256: digest(path.join(repo, "sdks/python/omega_bridge/registry.py")),
        bootstrap_sha256: digest(path.join(repo, "sdks/python/omega_bridge/bootstrap.py")),
        adapter_sha256: digest(path.join(repo, "sdks/python/omega_bridge/adapters/langgraph.py"))
      };
      fixture = JSON.parse(execFileSync(python, ["-I", "-B", "-c", preflight, selectionHelper, JSON.stringify(args)], {
        cwd: root, env: environment, encoding: "utf8", timeout: 90_000, maxBuffer: 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"]
      })) as Preflight;
    } catch (error) {
      const stderr = (error as { stderr?: unknown }).stderr;
      const detail = (typeof stderr === "string" && stderr.length > 0 ? stderr : String((error as Error).message)).slice(-2000);
      throw new Error("SETUP_ERROR: installed bytes, existing fixture integrity, pinned SDK, native oracle or real-child preflight failed: " + detail);
    }
    console.info("R13-P3-PREFLIGHT " + JSON.stringify({
      python: fixture.python, versions: fixture.versions, installedSha256: fixture.installedSha256,
      launcherSha256, workerSha256, selectionHelperSha256: digest(selectionHelper)
    }));
    // The real launcher still chooses .venv/bin/python; link the entire provisioned venv, not a replacement launcher.
    symlinkSync(path.dirname(path.dirname(python)), path.join(root, ".venv"), "dir");
    const graph = `import os, json
from pathlib import Path
with Path(__file__).with_name("imports.jsonl").open("a") as log:
    log.write(json.dumps({"pid": os.getpid(), "launcherPid": os.getppid(),
                          "optionalPresent": os.environ.get("LANGSMITH_TRACING") == "false",
                          "unlistedPresent": "SYNTHETIC_ROUTING_UNLISTED" in os.environ,
                          "dotenvValue": os.environ.get("SYNTHETIC_DOTENV")}) + "\\n")
` + fixture.graphSource + '\nsecond = build("second-selected").compile()\nother = build("unselected").compile()\n';
    writeFileSync(path.join(root, "selected.py"), graph);
    writeFileSync(path.join(root, "unselected.py"), 'from pathlib import Path\nfrom langgraph.graph import StateGraph\nPath(__file__).with_name("unselected-imported").write_text("bad")\nraise RuntimeError("unselected module imported")\n');
    const graphs = mode === "singleton" || mode === "dotenv" ? { chosen: "./selected.py:agent" }
      : mode === "multiple" ? { publicLeft: "./selected.py:agent", publicRight: "./selected.py:second" }
      : { publicLeft: "./selected.py:agent", invalidSecond: "./second.unknown:graph" };
    const config = JSON.stringify(mode === "dotenv" ? { graphs, env: ".env" } : { graphs });
    if (mode === "dotenv") writeFileSync(path.join(root, ".env"), `# stock langgraph new\nexport SYNTHETIC_DOTENV='${DOTENV_VALUE}'  # inline note\n`);
    const manifest = JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
    writeFileSync(path.join(root, "langgraph.json"), config);
    writeFileSync(path.join(root, "omega.studio.json"), manifest);
    const start = async () => {
      host = await StudioWorkerHost.start({
        target: { kind: "project", path: root }, root, workerEntry,
        env: environment, execArgv: [], typescript: { loader: "none", execArgv: [] }
      });
      workerPid = host.info().pid;
      return host;
    };
    if (mode === "invalid") {
      await expect(start(), "R29-C03 invalid second selector rejects the entire protected project")
        .rejects.toThrow(/graphs\.invalidSecond:.*(?:module|selector)/i);
      expect(records(), "R29-C03 even the first valid module must not be imported").toEqual([]);
      expect(existsSync(path.join(root, "unselected-imported"))).toBe(false);
      expect(existsSync(path.join(root, "unselected-ran"))).toBe(false);
      expect(readFileSync(path.join(root, "langgraph.json"), "utf8")).toBe(config);
      expect(readFileSync(path.join(root, "omega.studio.json"), "utf8")).toBe(manifest);
      return;
    }
    try { host = await start(); }
    catch (error) { throw new Error("SETUP_ERROR: protected worker did not reach project readiness: " + String((error as Error).message).slice(0, 600)); }
    expect(host.info().state).toBe("ready");
    // Multi-graph BASE must fail HERE, after independently successful installed-child and worker setup.
    const ids = mode === "multiple" ? ["publicLeft", "publicRight"] : ["chosen"];
    expect(host.project.entries.map((entry) => entry.id).sort(), "imported Python ready-entry routing").toEqual(ids);
    for (const entry of host.project.entries) {
      expect(entry).toMatchObject({ kind: "bridge", framework: "langgraph", state: "native" });
      expect(entry.loadError).toBeUndefined();
      expect(entry.body?.fixture, `${entry.id}: runnable=true must survive the worker description`).toBeDefined();
      expect(entry.requiredEnv).toEqual([]);
      expect(entry.optionalEnv).toContain("LANGSMITH_TRACING");
    }
    const entry = host.project.entries.find((candidate) => candidate.id === ids[0])!;
    // Real automatic discovery first imports without optional values, stops that child, then restarts after masking.
    const imports = records();
    expect(imports.map((record) => record.optionalPresent)).toEqual([false, true]);
    expect(imports.every((record) => !record.unlistedPresent)).toBe(true);
    // The dotenv file's variable reaches both real children (discovery, then the restart); no other mode sets it.
    expect(imports.map((record) => record.dotenvValue)).toEqual(mode === "dotenv" ? [DOTENV_VALUE, DOTENV_VALUE] : [null, null]);
    if (mode === "dotenv") {
      expect(host.project.secretValues.includes(DOTENV_VALUE), "the dotenv value is masked").toBe(true);
      expect(JSON.stringify(host.project.entries), "descriptions never carry the value").not.toContain(DOTENV_VALUE);
    }
    expect(imports[0]!.pid).not.toBe(imports[1]!.pid);
    expect(alive(imports[0]!.pid)).toBe(false);
    expect(host.project.secretValues, "an ordinary word is no secret").not.toContain("false");
    const events: AgentWorkflowStreamEvent[] = [];
    const result = await runStudioAttempt(entry.body!.fixture!, {
      input: { input: fixture.input, sessionId: "routing-native-state" },
      onEvent: (event) => { events.push(event); }
    });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ total: 3, steps: ["input", "selected"] });
    expect(events.some((event) => event.kind === "workflow.step.finished" && event.nodeId === "step")).toBe(true);
    expect(events.filter((event) => ["workflow.finished", "workflow.failed", "workflow.waiting"].includes(event.kind)).map((event) => event.kind)).toEqual(["workflow.finished"]);
    if (mode === "multiple") {
      // Read the protected child's real checkpoints with the native SDK, without importing project
      // code or extracting its transport credentials. No second runtime executes either graph.
      const threadId = "routing-native-state";
      const history = async (id: string) => {
        const oracle = `import asyncio, hashlib, json, sys
from pathlib import Path
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
base, entry, thread = sys.argv[1:]
hash_id = lambda value: hashlib.sha256(value.encode()).hexdigest()
database = Path(base) / "adapters" / hash_id(entry) / "threads" / hash_id(thread) / "checkpoints.sqlite3"
async def read_history():
    if not database.is_file():
        return []
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        config = {"configurable": {"thread_id": thread, "checkpoint_ns": ""}}
        return [{"checkpoint_id": row.config["configurable"]["checkpoint_id"],
                 "values": {key: value for key, value in row.checkpoint["channel_values"].items()
                            if key in ("total", "steps")}}
                async for row in saver.alist(config, limit=100)]
print(json.dumps(asyncio.run(read_history())))
`;
        return JSON.parse(execFileSync(python, ["-I", "-B", "-c", oracle,
          bridgeProcessDataDir(bridgeDataRoot(root, environment)), id, threadId], {
          cwd: root, env: environment, encoding: "utf8", timeout: 30_000,
          stdio: ["ignore", "pipe", "pipe"]
        })) as { checkpoint_id: string; values: { total?: number; steps?: string[] } }[];
      };
      const leftBefore = await history("publicLeft");
      expect(leftBefore.length, "R29-I01 left run persists native checkpoints").toBeGreaterThan(0);
      expect(leftBefore[0]!.values).toEqual({ total: 3, steps: ["input", "selected"] });
      expect(await history("publicRight"), "R29-I01 right cannot see left checkpoints before it runs").toEqual([]);
      const right = host.project.entries.find((candidate) => candidate.id === "publicRight")!;
      const rightResult = await runStudioAttempt(right.body!.fixture!, {
        input: { input: fixture.input, sessionId: threadId }, onEvent: () => {}
      });
      expect(rightResult.status).toBe("succeeded");
      expect(rightResult.output, "R29-I01 right alias executes its exact export with independent state")
        .toEqual({ total: 3, steps: ["input", "second-selected"] });
      const rightBefore = await history("publicRight");
      expect(rightBefore.length, "R29-I01 right run persists native checkpoints").toBeGreaterThan(0);
      expect(rightBefore[0]!.values).toEqual(rightResult.output);
      expect(await history("publicLeft"), "R29-I01 right run cannot alter left history").toEqual(leftBefore);
      const leftIds = new Set(leftBefore.map((checkpoint) => checkpoint.checkpoint_id));
      expect(rightBefore.some((checkpoint) => leftIds.has(checkpoint.checkpoint_id)), "R29-I01 checkpoint identities are entry-scoped").toBe(false);
      for (const checkpoint of rightBefore) {
        expect((checkpoint.values as { steps?: string[] }).steps ?? [], "R29-I01 no left values in right history").not.toContain("selected");
      }
      const nextLeft = await runStudioAttempt(entry.body!.fixture!, {
        input: { input: fixture.input, sessionId: threadId }, onEvent: () => {}
      });
      expect(nextLeft.status).toBe("succeeded");
      expect(nextLeft.output, "R29-I01 left resumes only its own native state")
        .toEqual({ total: 6, steps: ["input", "selected", "input", "selected"] });
      const leftAfter = await history("publicLeft");
      expect(leftAfter.length).toBeGreaterThan(leftBefore.length);
      expect(leftAfter[0]!.values).toEqual(nextLeft.output);
      for (const checkpoint of leftAfter) {
        expect((checkpoint.values as { steps?: string[] }).steps ?? [], "R29-I01 no right values in left history").not.toContain("second-selected");
      }
      expect(await history("publicRight"), "R29-I01 repeated left run cannot alter right history").toEqual(rightBefore);
      expect(records(), "R29-I01 running both entries does not launch another discovery child").toEqual(imports);
    }
    expect(existsSync(path.join(root, "unselected-imported"))).toBe(false);
    expect(existsSync(path.join(root, "unselected-ran"))).toBe(false);
    expect(readFileSync(path.join(root, "langgraph.json"), "utf8")).toBe(config);
    expect(readFileSync(path.join(root, "omega.studio.json"), "utf8")).toBe(manifest);
    expect(readFileSync(path.join(root, "selected.py"), "utf8")).toBe(graph);
  } finally {
    try {
      await host?.close();
      const pids = [...new Set([...records().flatMap((record) => [record.pid, record.launcherPid]), ...(workerPid === null ? [] : [workerPid])])];
      try {
        await expect.poll(() => pids.filter(alive), { timeout: 10_000, interval: 50 }).toEqual([]);
      } finally {
        // Only this test's recorded processes; a failed termination assertion must not leak them into other cases.
        for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 180_000);
