// A folder holding only langgraph.json (no omega.studio.json) opens the same way an imported config does.
// Metadata-only: nothing here imports or runs project code.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { isNodeDiscoveryBridge, isPythonDiscoveryBridge } from "./foreign-sources.js";
import * as installedRuntime from "../worker/installed-runtime.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MARKER = "executed";
function langGraphProject(config: Record<string, unknown>, modules: readonly string[] = ["graph.py"]) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-langgraph-json-open-")));
  roots.push(root);
  const files = new Map<string, string>([[path.join(root, "langgraph.json"), JSON.stringify(config)]]);
  for (const module of modules) {
    files.set(path.join(root, module), `open(${JSON.stringify(path.join(root, MARKER))}, 'w').write('unexpected')\nraise RuntimeError('discovery must not import')\n`);
  }
  for (const [file, text] of files) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("discovery must not use the network"));
  const untouched = (): void => {
    expect(existsSync(path.join(root, MARKER))).toBe(false);
    expect(existsSync(path.join(root, "omega.studio.json")), "discovery never writes a manifest").toBe(false);
    expect(network).not.toHaveBeenCalled();
    for (const [file, text] of files) expect(readFileSync(file, "utf8")).toBe(text);
  };
  return { root, untouched };
}

/** The same project with an omega.studio.json naming its langgraph.json, as `omega deploy import` would leave it. */
function viaManifest(root: string): ReturnType<typeof discoverStudioProject> {
  const copy = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-langgraph-json-manifest-")));
  roots.push(copy);
  for (const name of ["langgraph.json", "graph.py", "graph.ts", ".env"]) {
    if (existsSync(path.join(root, name))) writeFileSync(path.join(copy, name), readFileSync(path.join(root, name)));
  }
  writeFileSync(path.join(copy, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
  return discoverStudioProject(copy);
}

function expectPythonBridge(source: ReturnType<typeof discoverStudioProject>, root: string, id: string): void {
  expect(source).toMatchObject({ root, declarations: [] });
  expect(source.bridges, "one Python discovery process lists the graphs").toHaveLength(1);
  const bridge = source.bridges![0]!;
  expect(isPythonDiscoveryBridge(bridge)).toBe(true);
  expect(bridge).toMatchObject({ id, cwd: root });
  expect(bridge.argv).toHaveLength(2);
  expect(bridge.argv[0]).toBe("node");
  expect(bridge.argv[1]).toMatch(/[/\\]studio-adapter-bridge[/\\]dist[/\\]runtimes\.js$/);
  expect(installedRuntime.withinRoot(root, bridge.argv[1]!), "the launcher is Omega's, never the project's").toBe(false);
}

describe("omega dev in a folder with only langgraph.json", () => {
  it("lists the one Python graph through the discovery process", () => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" } });
    const source = discoverStudioProject(f.root);
    expectPythonBridge(source, f.root, "agent");
    expect(source.bridges![0]!.env).toEqual([]);
    expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module: "./graph.py", export: "graph", id: "agent" });
    expect(source.name).toBe(path.basename(f.root));
    f.untouched();
  });

  it("lists every graph of a multi-graph config under one discovery process", () => {
    const f = langGraphProject({ graphs: { chat: "./graph.py:chat", research: "./agents/research.py:graph" } }, ["graph.py", "agents/research.py"]);
    const source = discoverStudioProject(f.root);
    expectPythonBridge(source, f.root, "python-discovery");
    expect(source.langgraphSelection, "a collection has no single selected graph").toBeUndefined();
    f.untouched();
  });

  it("forwards inline env names, never values, to the discovery process", () => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" }, env: { GRAPH_TEST_SETTING: "inline-value" } });
    const source = discoverStudioProject(f.root);
    expectPythonBridge(source, f.root, "agent");
    expect(source.bridges![0]!.env).toEqual(["GRAPH_TEST_SETTING"]);
    expect(source.langgraphEnv).toEqual({ GRAPH_TEST_SETTING: "inline-value" });
    expect(JSON.stringify(source.bridges)).not.toContain("inline-value");
    f.untouched();
  });

  it("opens a folder given as its langgraph.json's directory, matching what an imported manifest selects", () => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" } });
    const direct = discoverStudioProject(f.root);
    const imported = viaManifest(f.root);
    expect(direct.langgraphSelection).toEqual(imported.langgraphSelection);
    expect(direct.bridges!.map((bridge) => ({ ...bridge, cwd: "" }))).toEqual(imported.bridges!.map((bridge) => ({ ...bridge, cwd: "" })));
    f.untouched();
  });

  it.each(["NODE_OPTIONS", "LD_PRELOAD", "PATH"])("refuses the loader variable %s in inline env exactly as an imported config does", (name) => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" }, env: { [name]: "--require ./preload.cjs" } });
    expect(() => discoverStudioProject(f.root)).toThrow(`LangGraph inline env refuses ${name}; code-loading runtime variables are not supported by the automatic Python bridge.`);
    expect(() => viaManifest(f.root)).toThrow(`LangGraph inline env refuses ${name}; code-loading runtime variables are not supported by the automatic Python bridge.`);
    f.untouched();
  });

  it.each([["PYTHONPATH", "loader"], ["OMEGA_SETTING", "omega"]])("refuses the host-owned inline env name %s, naming the key and its class", (name, cls) => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" }, env: { [name]: "x" } });
    expect(() => discoverStudioProject(f.root)).toThrow(`LangGraph inline env refuses env "${name}" is reserved for the host (${cls}) and cannot be set by a project.`);
    f.untouched();
  });

  it.each([{ "BAD-NAME": "x" }])("keeps an inline env with a refused name %j from starting a process", (env) => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" }, env });
    const source = discoverStudioProject(f.root);
    expect(source.bridges ?? []).toEqual([]);
    expect(source.langgraphSelection).toBeUndefined();
    f.untouched();
  });

  it("starts the Python bridge for a dotenv env file, forwarding its variable names and no values", () => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" }, env: ".env" });
    writeFileSync(path.join(f.root, ".env"), "SECRET_VALUE=dotenv-secret\n");
    for (const source of [discoverStudioProject(f.root), viaManifest(f.root)]) {
      expect(source.bridges).toHaveLength(1);
      expect(source.bridges![0]!.env).toEqual(["SECRET_VALUE"]);
      expect(source.langgraphEnv).toEqual({ SECRET_VALUE: "dotenv-secret" });
      expect(JSON.stringify(source.bridges)).not.toContain("dotenv-secret");
    }
  });

  it("refuses a dotenv env file that is missing, naming the path", () => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" }, env: ".env" });
    expect(() => discoverStudioProject(f.root)).toThrow("langgraph.json env file .env does not exist.");
    expect(() => viaManifest(f.root)).toThrow("langgraph.json env file .env does not exist.");
    f.untouched();
  });

  it.each([
    { graphs: { agent: "./src/agent.ts:graph" }, base_image: "langchain/langgraphjs-api:22", dependencies: ["."] },
    { graphs: { agent: "./src/agent.mjs:graph" }, dockerfile_lines: ["RUN echo sample"] },
    { graphs: { agent: "./graph.py:graph", other: "./src/agent.ts:graph" } }
  ])("opens a LangGraph.js folder it cannot run (%j) as an empty project", (config) => {
    const f = langGraphProject(config, ["graph.py", "src/agent.ts", "src/agent.mjs"]);
    const source = discoverStudioProject(f.root);
    expect(source).toMatchObject({ source: "fallback", declarations: [] });
    expect(source.bridges ?? []).toEqual([]);
    expect(source.langgraphSelection).toBeUndefined();
    f.untouched();
  });

  it("lists a built JavaScript graph with root env and node_version through the Node bridge", () => {
    const env = { GRAPH_TEST_SETTING: "inline-value" };
    const f = langGraphProject({ graphs: { agent: "./src/agent.mjs:graph" }, node_version: "22", env }, ["src/agent.mjs"]);
    const source = discoverStudioProject(f.root);
    expect(source.bridges).toMatchObject([{ id: "agent", module: "./langgraph.json", cwd: f.root, env: Object.keys(env) }]);
    expect(source.langgraphEnv).toEqual(env);
    expect(source.bridges![0]!.argv.slice(2)).toEqual(["--langgraph", "agent", "./src/agent.mjs", "graph"]);
    expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module: "./src/agent.mjs", export: "graph", id: "agent" });
    f.untouched();
  });

  it("keeps omega.studio.json in charge when the folder has one", () => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" } });
    writeFileSync(path.join(f.root, "omega.studio.json"), JSON.stringify({ entries: [] }));
    const source = discoverStudioProject(f.root);
    expect(source).toMatchObject({ source: "manifest", declarations: [] });
    expect(source.bridges ?? []).toEqual([]);
    expect(source.langgraphSelection).toBeUndefined();
    rmSync(path.join(f.root, "omega.studio.json"));
    f.untouched();
  });

  it("keeps omega.workflow.json and omega.agent.json entries ahead of langgraph.json", () => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" } });
    writeFileSync(path.join(f.root, "omega.agent.json"), "{}");
    const source = discoverStudioProject(f.root);
    expect(source.declarations).toMatchObject([{ type: "json", id: "agent" }]);
    expect(source.bridges ?? []).toEqual([]);
    expect(source.langgraphSelection).toBeUndefined();
    rmSync(path.join(f.root, "omega.agent.json"));
    f.untouched();
  });

  it.each([{ python_version: "3.10" }, { dependencies: [".", "../outside"] }])("keeps a config the Python discovery process refuses (%j) from starting it", (setting) => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" }, ...setting });
    const source = discoverStudioProject(f.root);
    expect(source.bridges ?? []).toEqual([]);
    expect(source.langgraphSelection).toBeUndefined();
    f.untouched();
  });

  // The old refusal of a dotted module path is replaced: `pkg.graph:graph` is a module spec (langgraph-cli), and a
  // module absent from the project is refused at load naming the graph.
  it("refuses a module spec whose module is absent from an imported config, naming the graph; the same module in a plain folder is a Python bridge", () => {
    const f = langGraphProject({ graphs: { agent: "pkg.graph:graph" } }, ["pkg/graph.py"]);
    expect(() => viaManifest(f.root)).toThrow("langgraph.json graphs.agent: module pkg.graph was not found inside the project.");
    expect((discoverStudioProject(f.root).bridges ?? []).map((bridge) => bridge.id)).toEqual(["agent"]);
    f.untouched();
  });

  it.each(["./my-agents/tutor.py", "./my agents/tutor.py", "./my-tutor.py", "./v1.2/tutor.py", "./class/tutor.py", "my-agents/tutor.py", "agents/tutor.py"])("opens a graph at %s: a folder or a file may have any plain name", (module) => {
    const f = langGraphProject({ graphs: { agent: `${module}:graph` } }, [module]);
    const source = discoverStudioProject(f.root);
    expectPythonBridge(source, f.root, "agent");
    expect(source.langgraphSelection).toMatchObject({ module: module.startsWith("./") ? module : `./${module}`, export: "graph", id: "agent" });
    expect(source.skippedConfigs).toBeUndefined();
    f.untouched();
  });

  it("refuses a missing graph module before any process starts", () => {
    const f = langGraphProject({ graphs: { agent: "./missing.py:graph" } });
    expect(() => discoverStudioProject(f.root)).toThrow(/missing\.py/);
    f.untouched();
  });

  it("does not treat a nested langgraph.json as the project's config", () => {
    const f = langGraphProject({ graphs: { agent: "./graph.py:graph" } });
    const nested = path.join(f.root, "service");
    mkdirSync(nested);
    rmSync(path.join(f.root, "graph.py"));
    writeFileSync(path.join(nested, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:graph" } }));
    rmSync(path.join(f.root, "langgraph.json"));
    const source = discoverStudioProject(f.root);
    expect(source.langgraphSelection).toBeUndefined();
    expect((source.bridges ?? []).some((bridge) => bridge.id === "agent")).toBe(false);
    expect((source.bridges ?? []).every((bridge) => isPythonDiscoveryBridge(bridge) || isNodeDiscoveryBridge(bridge))).toBe(true);
  });
});

describe("omega dev in a folder whose langgraph.json Studio cannot read", () => {
  for (const [name, write] of [
    ["is not valid JSON", (file: string) => writeFileSync(file, "{ not json")],
    ["is not a JSON object", (file: string) => writeFileSync(file, "[]")],
    ["is a symbolic link", (file: string) => {
      const target = path.join(path.dirname(file), "elsewhere.json");
      writeFileSync(target, JSON.stringify({ graphs: { agent: "./graph.py:graph" } }));
      symlinkSync(target, file);
    }]
  ] as const) {
    it(`opens the folder empty, as before, when langgraph.json ${name}`, () => {
      const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-langgraph-json-unreadable-")));
      roots.push(root);
      write(path.join(root, "langgraph.json"));
      const source = discoverStudioProject(root);
      expect(source).toMatchObject({ root, declarations: [] });
      expect(source.bridges ?? []).toEqual([]);
    });
  }
});
