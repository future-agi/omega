// CLOUD ONLY: real pinned SDK -> Python describe -> protected worker -> authenticated graph endpoint.
// Uses the same provisioned-venv opt-in as project/langgraph-import-python-routing.integration.test.ts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import type { BridgeTopology } from "@omega/studio-adapter-bridge";
import { assertStudioGraphWords, withStudioToken, type StudioGraphDocument } from "@omega/studio-protocol";
import { runStudioAttempt } from "../runs/executor.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioWorkerHost } from "../worker/host.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const bridgeRoot = path.join(repo, "packages/studio-adapter-bridge/dist");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const preflight = `import contextlib, hashlib, importlib.util, json, os, sys
from pathlib import Path
from types import SimpleNamespace
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module
sys.path.insert(0, os.path.dirname(sys.argv[1]))  # The helper imports a file beside it.
selection = load("_topology_selection", sys.argv[1])
topology = load("_topology_oracle", sys.argv[2])
if selection.digest(sys.argv[1]) != topology.SELECTION_SHA256:
    raise RuntimeError("selection_helper_binding_failed")
with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
    bindings, versions = selection.preflight(SimpleNamespace(**json.loads(sys.argv[3])))
    native = topology.native_oracle()
    with selection.project(topology.SOURCE, {"chosen": "./selected.py:agent"}) as root, selection.child(root) as runtime:
        wire = selection.Assertions().ready(runtime, ["chosen"])[0]
        untouched = not (root / "node-called").exists() and not (root / "route-called").exists()
print(json.dumps({"source": topology.SOURCE, "native": native, "wire": wire,
                  "untouched": untouched, "versions": versions, "bindings": bindings}))
`;
const ready = process.env["OMEGA_CLOUD_PROCESS_TESTS"] !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: R25-SDK-ENDPOINT requires Linux, OMEGA_CLOUD_PROCESS_TESTS and PYTHON naming a pinned Python 3.12.3 venv bin/python");

it.skipIf(!ready)("R25-SDK-ENDPOINT projects the actual compiled Python root graph while executing only its bridge envelope", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-topology-")));
  let host: StudioWorkerHost | undefined, server: StudioServerHandle | undefined;
  try {
    const python = process.env["PYTHON"];
    if (python === undefined || !path.isAbsolute(python) || path.basename(python) !== "python"
      || path.basename(path.dirname(python)) !== "bin" || !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) {
      throw new Error("SETUP_ERROR: PYTHON must name an absolute pinned venv bin/python");
    }
    const environment = {
      PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8", LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false",
      LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    const args = {
      bridge_root: bridgeRoot, bootstrap: path.join(bridgeRoot, "omega_bridge/bootstrap.py"),
      fixture: path.join(repo, "sdks/python/omega_bridge/fixtures/langgraph-python"),
      registry_sha256: digest(path.join(repo, "sdks/python/omega_bridge/registry.py")),
      bootstrap_sha256: digest(path.join(repo, "sdks/python/omega_bridge/bootstrap.py")),
      adapter_sha256: digest(path.join(repo, "sdks/python/omega_bridge/adapters/langgraph.py"))
    };
    const fixture = JSON.parse(execFileSync(python, ["-I", "-B", "-c", preflight,
      path.join(repo, "sdks/python/omega_bridge/test_langgraph_selection.py"),
      path.join(repo, "sdks/python/omega_bridge/test_langgraph_topology.py"), JSON.stringify(args)], {
      cwd: root, env: environment, encoding: "utf8", timeout: 90_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"]
    })) as { source: string; native: BridgeTopology; wire: { graph?: BridgeTopology }; untouched: boolean; versions: object; bindings: object };
    console.info("R25-SDK-BINDINGS " + JSON.stringify({ versions: fixture.versions, installed: fixture.bindings,
      launcher: digest(path.join(bridgeRoot, "runtimes.js")), worker: digest(path.join(repo, "packages/studio/dist/worker/worker-main.js")),
      topologyHarness: digest(path.join(repo, "sdks/python/omega_bridge/test_langgraph_topology.py")) }));
    expect(fixture.untouched).toBe(true);
    symlinkSync(path.dirname(path.dirname(python)), path.join(root, ".venv"), "dir");
    writeFileSync(path.join(root, "selected.py"), fixture.source);
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
    host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root,
      workerEntry: path.join(repo, "packages/studio/dist/worker/worker-main.js"), env: environment,
      execArgv: [], typescript: { loader: "none", execArgv: [] } });
    expect(host.info().state).toBe("ready");
    const entry = host.project.entries.find(entry => entry.id === "chosen");
    expect(entry?.loadError).toBeUndefined();
    expect(entry?.body?.fixture).toBeDefined();
    expect(entry?.body?.workflow?.nodes.map(node => node.id)).toEqual(["agent"]);
    expect(entry?.body?.workflow?.edges).toEqual([]);
    expect(existsSync(path.join(root, "node-called"))).toBe(false);
    expect(existsSync(path.join(root, "route-called"))).toBe(false);
    const token = "studio_topology_test_token_0000000000000000";
    server = await startStudioServer({ token, project: host.project, store: new InMemoryWorkflowRunStore() });
    const response = await fetch(`${server.url}/studio/v1/entries/chosen/graph?xray=true`, withStudioToken(token));
    expect(response.status).toBe(200);
    const graph = await response.json() as StudioGraphDocument;
    // BASE fails on missing real root nodes, after independently successful SDK/child/worker setup.
    expect(graph.nodes.map(node => node.id)).toEqual(fixture.native.nodes.map(node => node.id));
    expect(fixture.wire.graph).toEqual(fixture.native);
    expect(entry?.body?.workflow?.metadata?.bridgeGraph).toEqual(fixture.native);
    expect(graph.edges.map(edge => [edge.source, edge.target, edge.kind, edge.label, edge.condition]))
      .toEqual(fixture.native.edges.map(edge => [edge.source, edge.target, edge.conditional ? "conditional" : "next", edge.label, null]));
    expect(graph.xray).toEqual({ requested: 16, available: 0 });
    expect(() => assertStudioGraphWords(graph)).not.toThrow();
    const result = await runStudioAttempt(entry!.body!.fixture!, { input: { input: { total: 2 }, sessionId: "topology-native" }, onEvent: () => undefined });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ total: 13 });
    expect(existsSync(path.join(root, "node-called"))).toBe(true);
    expect(existsSync(path.join(root, "route-called"))).toBe(true);
  } finally {
    try { await server?.close(); }
    finally { try { await host?.close(); } finally { rmSync(root, { recursive: true, force: true }); } }
  }
}, 180_000);
