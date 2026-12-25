// langgraph.json `module.path:attr` graph specs (langgraph-cli treats a ref with no "/" and no ".py" as a module): an
// imported Python project routes them to the discovery bridge exactly as it routes a "./file.py:attr" path, resolved only
// inside the project root. Metadata only: nothing is imported or executed here (the Python child is tested in
// sdks/python/omega_bridge/test_langgraph_selection.py and test_langgraph_module_specs.py).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeLangGraph } from "../langgraph/config.js";
import { isPythonDiscoveryBridge } from "./foreign-sources.js";
import { discoverStudioProject } from "./manifest.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const MARKER = (root: string) => `open(${JSON.stringify(path.join(root, "executed"))}, 'w').write('unexpected')\nraise RuntimeError('metadata must not import')\n`;
function project(graphs: Record<string, unknown>, files: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-module-specs-")));
  roots.push(root);
  const all: Record<string, string> = { "pkg/__init__.py": "", "pkg/agents/__init__.py": "", "pkg/agents/graph.py": "MARKER", "agent/__init__.py": "MARKER", "other.py": "MARKER", ...files };
  for (const [name, text] of Object.entries(all)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text === "MARKER" ? MARKER(root) : text);
  }
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs, ...extra }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
  return root;
}
const ran = (root: string) => existsSync(path.join(root, "executed"));

describe("module specs route to the Python bridge", () => {
  it.each([
    ["a package submodule", "pkg.agents.graph:make_graph", "./pkg/agents/graph.py", "make_graph"],
    ["a package itself", "agent:graph", "./agent/__init__.py", "graph"],
    ["a one-level module", "other:app", "./other.py", "app"]
  ])("%s", (_name, spec, module, exported) => {
    const root = project({ agent: spec });
    const source = discoverStudioProject(root);
    expect(source.bridges, "an eligible module spec needs one discovery bridge").toHaveLength(1);
    expect(isPythonDiscoveryBridge(source.bridges![0]!)).toBe(true);
    expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module, export: exported, id: "agent" });
    expect(ran(root)).toBe(false);
  });

  it.each([
    ["the src folder, as the templates of langgraph new lay a project out", { "src/simple_agent/graph.py": "MARKER" }, {}, "./src/simple_agent/graph.py"],
    ["a local dependency", { "libs/one/simple_agent/graph.py": "MARKER" }, { dependencies: ["./libs/one"] }, "./libs/one/simple_agent/graph.py"],
    ["a local dependency's src folder", { "libs/one/src/simple_agent/graph.py": "MARKER" }, { dependencies: ["./libs/one"] }, "./libs/one/src/simple_agent/graph.py"],
    ["the project before its src folder", { "simple_agent/graph.py": "MARKER", "src/simple_agent/graph.py": "MARKER" }, {}, "./simple_agent/graph.py"]
  ])("finds a module in %s", (_name, files, extra, module) => {
    const root = project({ agent: "simple_agent.graph:graph" }, files, extra);
    expect(discoverStudioProject(root).langgraphSelection).toEqual({ config: "./langgraph.json", module, export: "graph", id: "agent" });
    expect(ran(root)).toBe(false);
  });

  it("leaves a graph whose file is not there to the Python child, which names it, when another graph is there", () => {
    for (const missing of ["./nofile.py:graph", "nomodule.graph:graph"]) {
      const root = project({ good: "./other.py:app", bad: missing });
      const source = discoverStudioProject(root);
      expect(source.bridges).toHaveLength(1);
      expect(source.langgraphSelection, "a collection has no single selection, also with one graph left").toBeUndefined();
      expect(() => discoverStudioProject(project({ bad: missing }))).toThrow(/langgraph\.json graphs\.bad: .*(?:nofile|nomodule).* was not found inside the project\./);
    }
  });

  it("accepts the { path, description } object form with a module spec", () => {
    const root = project({ agent: { path: "pkg.agents.graph:make_graph", description: "d" } });
    expect(discoverStudioProject(root).langgraphSelection).toMatchObject({ module: "./pkg/agents/graph.py", export: "make_graph" });
  });

  it("a mixed file-path and module-spec collection is one discovery bridge with no single selection", () => {
    const root = project({ a: "./other.py:app", b: "pkg.agents.graph:make_graph" });
    const source = discoverStudioProject(root);
    expect(source.bridges).toHaveLength(1);
    expect(source.langgraphSelection).toBeUndefined();
    expect(ran(root)).toBe(false);
  });

  it("describes a module spec as a Python graph without reading any file", () => {
    expect(describeLangGraph({ graphs: { agent: "pkg.agents.graph:make_graph" } }, "langgraph.json")).toEqual([
      { id: "agent", language: "python", module: "./pkg/agents/graph.py", export: "make_graph" }]);
  });
});

describe("a module spec is resolved only inside the project root, from the project's own config", () => {
  const refused = (graphs: Record<string, unknown>, files: Record<string, string> = {}) => {
    const root = project(graphs, files);
    let source: ReturnType<typeof discoverStudioProject> | undefined, error: unknown;
    try { source = discoverStudioProject(root); } catch (caught) { error = caught; }
    expect(ran(root)).toBe(false);
    // Refused: either it throws, or the folder stays inspection-only (no bridge, no selection). Never routed.
    expect(source?.bridges ?? []).toEqual([]);
    expect(source?.langgraphSelection).toBeUndefined();
    return error;
  };
  it.each(["/etc/passwd.mod:graph", "..pkg:graph", "pkg..agents:graph", ".pkg:graph", "pkg.:graph", "pkg.agents.graph", "pkg.agents.graph:", "pkg.agents.graph:_private",
    "pkg.agents.class:graph", "pkg agents:graph", "pkg/agents/graph:graph", "../pkg.agents:graph", "pkg.agents.graph:graph:extra", "pkg.agents.nothere:graph"])("refuses %j at load, importing nothing", (spec) => {
    refused({ agent: spec });
  });
  it("refuses a module whose file is a symlink, and one reached through a symlinked package", () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-module-outside-")));
    roots.push(outside);
    writeFileSync(path.join(outside, "evil.py"), MARKER(outside));
    mkdirSync(path.join(outside, "evilpkg"), { recursive: true });
    writeFileSync(path.join(outside, "evilpkg", "__init__.py"), "");
    writeFileSync(path.join(outside, "evilpkg", "graph.py"), MARKER(outside));
    const root = project({ agent: "link:graph" });
    symlinkSync(path.join(outside, "evil.py"), path.join(root, "link.py"));
    expect(() => discoverStudioProject(root)).toThrow(/symbolic links|inside the project/);
    const viaPackage = project({ agent: "evilpkg.graph:graph" });
    symlinkSync(path.join(outside, "evilpkg"), path.join(viaPackage, "evilpkg"));
    expect(() => discoverStudioProject(viaPackage)).toThrow(/symbolic links|inside the project/);
    expect(existsSync(path.join(outside, "executed"))).toBe(false);
  });
  it("reads the spec from langgraph.json only: the module text is never read to find it", () => {
    const root = project({ agent: "pkg.agents.graph:make_graph" });
    expect(readFileSync(path.join(root, "pkg/agents/graph.py"), "utf8")).toContain("metadata must not import");
    expect(discoverStudioProject(root).langgraphSelection?.module).toBe("./pkg/agents/graph.py");
  });
});
