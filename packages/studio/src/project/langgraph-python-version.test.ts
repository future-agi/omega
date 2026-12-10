// Studio routes a Python langgraph.json that sets python_version, as the Python child accepts it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { readForeignSources } from "./foreign-sources.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(config: Record<string, unknown>, modulePath = "graph.py", extra: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-pyver-")));
  roots.push(root);
  const moduleFile = path.join(root, modulePath);
  mkdirSync(path.dirname(moduleFile), { recursive: true });
  writeFileSync(moduleFile, `open(${JSON.stringify(path.join(root, "executed"))}, 'w').write('unexpected')\nraise RuntimeError('metadata must not import')\n`);
  for (const [name, text] of Object.entries(extra)) writeFileSync(path.join(root, name), text);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: `./${modulePath}:graph` }, ...config }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
  return root;
}
function runnable(root: string, module = "./graph.py") {
  const source = discoverStudioProject(root);
  expect(source.bridges ?? [], "a Python project with this langgraph.json is runnable, not inspection-only").toHaveLength(1);
  expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module, export: "graph", id: "agent" });
  expect(existsSync(path.join(root, "executed"))).toBe(false);
}
function inspectionOnly(root: string) {
  const source = discoverStudioProject(root);
  expect(source.bridges ?? []).toEqual([]);
  expect(source.langgraphSelection).toBeUndefined();
  expect(existsSync(path.join(root, "executed"))).toBe(false);
}

const STOCK = { $schema: "https://langgra.ph/schema.json", dependencies: ["."], env: ".env", image_distro: "wolfi" };
const stock = (extra: Record<string, unknown>) => project({ ...STOCK, graphs: { agent: "./src/agent/graph.py:graph" }, ...extra }, "src/agent/graph.py", { ".env": "SYNTHETIC=1\n" });

describe("Studio python_version routing", () => {
  it("STUDIO-PYVER-ROUTED a python_version of 3.12 is runnable", () => {
    runnable(project({ python_version: "3.12" }));
  });
  it("STUDIO-PYVER-SUFFIX-ROUTED a python_version with a suffix is runnable", () => {
    runnable(project({ python_version: "3.11-slim" }));
  });
  it("STUDIO-PYVER-STOCK-TEMPLATE the stock template with python_version is runnable", () => {
    runnable(stock({ python_version: "3.11" }), "./src/agent/graph.py");
  });
  it("STUDIO-PYVER-STOCK-NO-VERSION the stock template without python_version is runnable", () => {
    runnable(stock({}), "./src/agent/graph.py");
  });
  it.each([["3.10"], [3.12], ["3.12-bullseye"], ["3"], ["3.12.1"], [""]])("STUDIO-PYVER-BAD-STAYS-INSPECTION %j stays inspection-only", (value) => {
    inspectionOnly(project({ python_version: value }));
  });
  it("STUDIO-PYVER-JS-REFUSED a JavaScript project with python_version keeps the refusal", () => {
    const root = project({ python_version: "3.12", graphs: { agent: "./agent.ts:graph" } }, "agent.ts");
    expect(() => readForeignSources(path.join(root, "langgraph.json"))).toThrow('langgraph.json sets "python_version": Python graphs, which Omega does not apply.');
  });
});

// Live child: needs PYTHON, a provisioned Python 3.12.3 venv's bin/python (the requirements-postgres lock). The real
// Python bridge child runs the existing metadata-acceptance case on its own project, so Studio and the child agree.
const python = process.env["PYTHON"];
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const bridgeRoot = path.join(repo, "packages/studio-adapter-bridge/dist");
const bridgeSources = path.join(repo, "sdks/python/omega_bridge");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const script = `import contextlib, importlib.util, os, sys, json, unittest
from types import SimpleNamespace
sys.path.insert(0, os.path.dirname(sys.argv[1]))
spec = importlib.util.spec_from_file_location("_pyver_selection_helpers", sys.argv[1])
selection = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = selection
spec.loader.exec_module(selection)
args = SimpleNamespace(**json.loads(sys.argv[2]))
result = unittest.TestResult()
with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
    selection.preflight(args)
    selection.P.bind(selection)
    selection.MinimalTemplateConfig("test_python_version_is_accepted_as_metadata").run(result)
print("listed" if result.testsRun == 1 and result.wasSuccessful() else "failed")
`;
describe("Studio and the Python child agree on python_version", () => {
  it.skipIf(python === undefined || !existsSync(python))("STUDIO-PYVER-LIVE-CHILD the real Python bridge lists the entry", () => {
    const args = {
      bridge_root: bridgeRoot, bootstrap: path.join(bridgeRoot, "omega_bridge/bootstrap.py"),
      fixture: path.join(bridgeSources, "fixtures/langgraph-python"),
      registry_sha256: digest(path.join(bridgeSources, "registry.py")),
      bootstrap_sha256: digest(path.join(bridgeSources, "bootstrap.py")),
      adapter_sha256: digest(path.join(bridgeSources, "adapters/langgraph.py"))
    };
    const out = execFileSync(python!, ["-I", "-B", "-c", script, path.join(bridgeSources, "test_langgraph_selection.py"), JSON.stringify(args)], {
      encoding: "utf8", cwd: tmpdir(), timeout: 120_000, env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: "C.UTF-8" }
    });
    expect(out.trim()).toBe("listed");
  });
});
