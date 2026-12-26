// CLOUD ONLY: real pinned SDK -> Python describe -> protected worker -> authenticated graph endpoint, with
// ?xray= checked against LangGraph's own get_graph(xray=N) on the same compiled graph.
// Uses the same provisioned-venv opt-in as projection-topology.integration.test.ts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { assertStudioGraphWords, withStudioToken, type StudioGraphDocument } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioWorkerHost } from "../worker/host.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const bridgeRoot = path.join(repo, "packages/studio-adapter-bridge/dist");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
// The native oracle: LangGraph's own xray drawing of NESTED_SOURCE (a subgraph inside a subgraph), per depth.
const preflight = `import contextlib, importlib, importlib.util, json, os, sys
from types import SimpleNamespace
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module
sys.path.insert(0, os.path.dirname(sys.argv[1]))  # The helper imports a file beside it.
selection = load("_xray_selection", sys.argv[1])
topology = load("_xray_topology", sys.argv[2])
if selection.digest(sys.argv[1]) != topology.SELECTION_SHA256:
    raise RuntimeError("selection_helper_binding_failed")
with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
    bindings, versions = selection.preflight(SimpleNamespace(**json.loads(sys.argv[3])))
    with selection.project(topology.NESTED_SOURCE, {"chosen": "./selected.py:agent"}) as root, selection.child(root) as runtime:
        wire = selection.Assertions().ready(runtime, ["chosen"])[0]
        module = importlib.import_module("selected")
        native = {str(depth): list(module.agent.get_graph(xray=depth).nodes) for depth in range(4)}
        deepest = next(depth for depth in range(4) if native[str(depth)] == native[str(depth + 1)])
        groups = topology.native_groups(module.agent)
        untouched = not (root / "node-called").exists() and not (root / "route-called").exists()
print(json.dumps({"source": topology.NESTED_SOURCE, "native": native, "deepest": deepest, "groups": groups, "wire": wire,
                  "untouched": untouched, "versions": versions, "bindings": bindings}))
`;
const ready = process.env["OMEGA_CLOUD_PROCESS_TESTS"] !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: BRIDGE-XRAY-SDK requires Linux, OMEGA_CLOUD_PROCESS_TESTS and PYTHON naming a pinned Python 3.12.3 venv bin/python");

it.skipIf(!ready)("BRIDGE-XRAY-SDK expands a real compiled Python subgraph-in-subgraph to each requested depth, as LangGraph's get_graph(xray) does", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-xray-")));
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
    })) as { source: string; native: Record<string, string[]>; deepest: number; groups: unknown;
      wire: { graph?: { groups?: unknown } }; untouched: boolean; versions: object; bindings: object };
    console.info("BRIDGE-XRAY-SDK-BINDINGS " + JSON.stringify({ versions: fixture.versions, installed: fixture.bindings }));
    expect(fixture.untouched).toBe(true);
    expect(fixture.deepest).toBe(2);
    expect(fixture.wire.graph?.groups).toEqual(fixture.groups);
    symlinkSync(path.dirname(path.dirname(python)), path.join(root, ".venv"), "dir");
    writeFileSync(path.join(root, "selected.py"), fixture.source);
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
    host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root,
      workerEntry: path.join(repo, "packages/studio/dist/worker/worker-main.js"), env: environment,
      execArgv: [], typescript: { loader: "none", execArgv: [] } });
    expect(host.info().state).toBe("ready");
    expect(host.project.entries.find(entry => entry.id === "chosen")?.loadError).toBeUndefined();
    const token = "studio_topology_test_token_0000000000000000";
    server = await startStudioServer({ token, project: host.project, store: new InMemoryWorkflowRunStore() });
    for (const [query, depth] of [["0", 0], ["1", 1], ["2", 2], ["true", 16]] as const) {
      const response = await fetch(`${server.url}/studio/v1/entries/chosen/graph?xray=${query}`, withStudioToken(token));
      expect(response.status).toBe(200);
      const graph = await response.json() as StudioGraphDocument;
      expect(graph.xray).toEqual({ requested: depth, available: fixture.deepest });
      expect(() => assertStudioGraphWords(graph)).not.toThrow();
      const native = fixture.native[String(Math.min(depth, 3))]!;
      const ids = graph.nodes.map(node => node.id);
      if (depth === 0) { expect(ids).toEqual(native); continue; }
      // Every node LangGraph draws at this depth is drawn, at its nesting depth, under its parent.
      for (const id of native) {
        const node = graph.nodes.find(item => item.id === id);
        expect(node, id).toBeDefined();
        expect(node!.depth).toBe(id.split(":").length - 1);
        expect(node!.parentId).toBe(id.includes(":") ? id.slice(0, id.lastIndexOf(":")) : null);
      }
      // Studio adds only what LangGraph's drawing replaces or trims: the expanded subgraph node, and its start and end.
      for (const node of graph.nodes.filter(item => !native.includes(item.id))) {
        expect(node.subgraph?.expanded === true || /:__(start|end)__$/.test(node.id), node.id).toBe(true);
      }
      expect(graph.nodes.filter(node => node.subgraph !== null && !node.subgraph.expanded).map(node => node.depth))
        .toEqual(depth >= fixture.deepest ? [] : [depth]);
    }
    expect(existsSync(path.join(root, "node-called"))).toBe(false);
    expect(existsSync(path.join(root, "route-called"))).toBe(false);
  } finally {
    try { await server?.close(); }
    finally { try { await host?.close(); } finally { rmSync(root, { recursive: true, force: true }); } }
  }
}, 180_000);
