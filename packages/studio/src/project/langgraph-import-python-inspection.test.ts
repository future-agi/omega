// Metadata/eligibility only. No SDK or bridge process is an execution claim.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { isPythonDiscoveryBridge, readForeignSources } from "./foreign-sources.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(config: Record<string, unknown> = {}, configPath = "langgraph.json", modulePath = "graph.py") {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-python-inspection-")));
  roots.push(root);
  const configFile = path.join(root, configPath);
  const moduleFile = path.join(root, modulePath);
  mkdirSync(path.dirname(configFile), { recursive: true });
  mkdirSync(path.dirname(moduleFile), { recursive: true });
  writeFileSync(moduleFile, modulePath.endsWith(".py")
    ? `open(${JSON.stringify(path.join(root, "executed"))}, 'w').write('unexpected')\nraise RuntimeError('metadata must not import')\n`
    : `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./executed', import.meta.url), 'unexpected');
throw new Error('metadata must not import');\n`);
  writeFileSync(configFile, JSON.stringify({ graphs: { agent: "./graph.py:graph" }, ...config }));
  const manifest = { entries: [], foreignSources: [{ format: "langgraph", path: `./${configPath}` }] };
  const manifestFile = path.join(root, "omega.studio.json");
  writeFileSync(manifestFile, JSON.stringify(manifest));
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("metadata network forbidden"));
  return { root, configFile, moduleFile, manifestFile, manifest, network };
}
function untouched(fixture: ReturnType<typeof project>) {
  expect(existsSync(path.join(fixture.root, "executed"))).toBe(false);
  expect(JSON.parse(readFileSync(fixture.manifestFile, "utf8"))).toEqual(fixture.manifest);
  expect(fixture.network).not.toHaveBeenCalled();
}
function inspectionOnly(fixture: ReturnType<typeof project>) {
  const source = discoverStudioProject(fixture.root);
  expect(source).toMatchObject({ root: fixture.root, source: "manifest", declarations: [] });
  expect(source.declarations).toHaveLength(0);
  expect(source.bridges ?? []).toEqual([]);
  expect(source.langgraphSelection).toBeUndefined();
  untouched(fixture);
}

describe("imported Python LangGraph inspection", () => {
  it("P2-PY P2 loads Python settings for inspection without JS-only validation", () => {
    const f = project({ python_version: "3.10", env: ".env", dependencies: ["."] });
    // An env pointer is metadata, not a file to read while opening the project.
    mkdirSync(path.join(f.root, ".env"));
    inspectionOnly(f);
  });

  it("P2-PY P3 loads a string and an object Python graph into one discovery bridge without selecting one", () => {
    // A { path, description } graph object routes exactly as its path string does (rsi graph-object-and-factory):
    // two Python graphs share one no-target discovery bridge, the same as two string-form graphs (R29-M01).
    const discovered = (fixture: ReturnType<typeof project>) => {
      const source = discoverStudioProject(fixture.root);
      expect(source).toMatchObject({ root: fixture.root, source: "manifest", declarations: [] });
      expect(source.langgraphSelection).toBeUndefined();
      expect(source.bridges).toHaveLength(1);
      const bridge = source.bridges![0]!;
      expect(isPythonDiscoveryBridge(bridge)).toBe(true);
      expect(bridge).toMatchObject({ id: "python-discovery", module: "omega:python-discovery", cwd: fixture.root, env: [] });
      expect(bridge.argv).toHaveLength(2);
      expect(bridge.argv[0]).toBe("node");
      expect(bridge.argv[1]).toMatch(/[/\\]studio-adapter-bridge[/\\]dist[/\\]runtimes\.js$/);
      expect(path.isAbsolute(bridge.argv[1]!)).toBe(true);
      expect(realpathSync(bridge.argv[1]!)).toBe(bridge.argv[1]);
      return { ...bridge, cwd: "<root>" };
    };
    const strings = project({ graphs: { agent: "./graph.py:graph", other: "./graph.py:other" } });
    const f = project({ graphs: {
      agent: "./graph.py:graph",
      other: { path: "./graph.py:other", description: "Second Python graph" }
    } });
    expect(discovered(f)).toEqual(discovered(strings));
    untouched(strings);
    expect(readForeignSources(f.manifestFile).graphs).toEqual([
      { id: "agent", language: "python", module: "./graph.py", export: "graph" },
      { id: "other", language: "python", module: "./graph.py", export: "other", description: "Second Python graph" }
    ]);
    untouched(f);
  });

  it("P2-PY P4 loads mixed-case Python module suffixes for inspection", () => {
    const f = project({ graphs: {
      agent: "./graph.PY:graph",
      other: { path: "./graph.Py:other" }
    } }, "langgraph.json", "graph.PY");
    inspectionOnly(f);
  });

  it("P2-PY C1 keeps one Node bridge and agent selection for an eligible mjs graph", () => {
    const f = project({ graphs: { agent: "./agent.mjs:graph" } }, "langgraph.json", "agent.mjs");
    const source = discoverStudioProject(f.root);
    expect(source).toMatchObject({ root: f.root, source: "manifest", declarations: [] });
    expect(source.bridges).toHaveLength(1);
    const bridge = source.bridges![0]!;
    expect(bridge.argv).toHaveLength(6);
    expect(bridge.argv[0]).toBe("node");
    expect(bridge.argv[1]).toMatch(/[/\\]studio-adapter-bridge[/\\]dist[/\\]node_runtime[/\\]runtime\.mjs$/);
    expect(bridge.argv.slice(2)).toEqual(["--langgraph", "agent", "./agent.mjs", "graph"]);
    expect(bridge).toMatchObject({ id: "agent", cwd: f.root, env: [] });
    expect(source.langgraphSelection).toEqual({
      config: "./langgraph.json", module: "./agent.mjs", export: "graph", id: "agent"
    });
    untouched(f);
  });

  it("P2-PY C2 still rejects a module that is neither JavaScript nor TypeScript", () => {
    const f = project({ graphs: { agent: "./agent.cjs:graph" } }, "langgraph.json", "agent.cjs");
    expect(() => discoverStudioProject(f.root)).toThrow(/not a file type Omega can run/);
    untouched(f);
  });

  it("rejects an unsupported JS execution setting", () => {
    const f = project({ graphs: { agent: "./agent.mjs:graph" }, dockerfile_lines: ["RUN true"] }, "langgraph.json", "agent.mjs");
    expect(() => discoverStudioProject(f.root)).toThrow("Unsupported LangGraph execution setting: dockerfile_lines.");
    untouched(f);
  });
});
