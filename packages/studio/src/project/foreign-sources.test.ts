import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseStudioProjectManifest } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as foreignSources from "./foreign-sources.js";

type Descriptor = { id: string; language: "node" | "python"; module: string; export: string; description?: string };
type ReadForeignSources = (location: string) => {
  root: string;
  graphs: readonly Descriptor[];
  manifest: { entries: readonly unknown[]; foreignSources?: readonly { format: "langgraph"; path: string }[] };
};
const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function project() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-foreign-source-"));
  directories.push(root);
  return root;
}
function config(root: string, value: unknown) {
  const file = path.join(root, "langgraph.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
}
function reader(): ReadForeignSources {
  // This assertion is inside each test: the tests-only base has an existing, empty seam.
  const read = (foreignSources as unknown as { readForeignSources?: ReadForeignSources }).readForeignSources;
  expect(read, "the public foreign-source reader describes metadata").toBeTypeOf("function");
  return read!;
}
const simple = { graphs: { agent: "./agent.ts:graph" } };

const semanticIndex = { embed: "./fixture_embed.py:embed", dims: 2, fields: ["text"] };
const semanticSources = [{ format: "langgraph" as const, path: "./langgraph.json" }];
function semanticProject(store: unknown = { index: semanticIndex }, language = "py") {
  const artifacts = fileURLToPath(new URL("../../../../.omega/store-index-tests/", import.meta.url));
  mkdirSync(artifacts, { recursive: true });
  const root = mkdtempSync(path.join(artifacts, "studio-semantic-"));
  directories.push(root);
  const marker = path.join(root, "imported");
  const trap = `open(${JSON.stringify(marker)}, 'w').write('bad')\nraise RuntimeError('metadata must not import')\n`;
  writeFileSync(path.join(root, `agent.${language}`), trap);
  writeFileSync(path.join(root, "fixture_embed.py"), trap);
  const file = config(root, { graphs: { agent: `./agent.${language}:graph` }, store });
  return { root, file, marker };
}
function expectExecutionRefused(root: string, error?: RegExp): void {
  // Without `error`, an ineligible Python form must stay inspection-only (undefined); with it,
  // only that named validation error counts. Any other exception is rethrown and fails the test.
  let routed: unknown;
  try { routed = foreignSources.importedLangGraphBridge(root, semanticSources); }
  catch (thrown) {
    if (error !== undefined && thrown instanceof Error && error.test(thrown.message)) return;
    throw thrown;
  }
  expect(error, "the named validation error was expected").toBeUndefined();
  expect(routed, "an ineligible Python form stays inspection-only").toBeUndefined();
}
// Raw langgraph.json text shared with sdks/python/omega_bridge/test_langgraph_store_index.py.
const corpusFile = fileURLToPath(new URL("../../../../sdks/python/omega_bridge/test_langgraph_store_index_corpus.json", import.meta.url));
const corpusAdmits = ["dims-2.0", "dims-2e0"];
const corpusRefusals = ["dims-1.5", "dims-true", "extra-store-key", "extra-index-key",
  "keyword-module", "keyword-package", "keyword-export", "keyword-constant-export"];
function corpusConfig(id: string): string {
  const cases = (JSON.parse(readFileSync(corpusFile, "utf8")) as { cases: { id: string; config: string }[] }).cases;
  const matches = cases.filter((item) => item.id === id);
  expect(matches, `one shared corpus case ${id}`).toHaveLength(1);
  return matches[0]!.config;
}
function corpusProject(id: string) {
  const text = corpusConfig(id);
  const f = semanticProject();
  const trap = readFileSync(path.join(f.root, "fixture_embed.py"), "utf8");
  const embed = (JSON.parse(text) as { store: { index: { embed: string } } }).store.index.embed;
  // Every file the config names exists, so only validation can keep a refused case from routing.
  for (const module of ["selected.py", embed.slice(2, embed.lastIndexOf(":"))]) {
    mkdirSync(path.dirname(path.join(f.root, module)), { recursive: true });
    writeFileSync(path.join(f.root, module), trap);
  }
  writeFileSync(f.file, text);
  return f;
}

describe("LangGraph semantic Store index foreign source", () => {
  it("admits indexed Python metadata and routes the same selector without importing graph or embed", () => {
    const f = semanticProject();
    const before = readFileSync(f.file, "utf8");
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
    const metadata = reader()(f.file);
    expect(metadata.graphs).toEqual([{ id: "agent", language: "python", module: "./agent.py", export: "graph" }]);
    expect(metadata.manifest).toEqual({ entries: [], foreignSources: semanticSources });
    const routed = foreignSources.importedLangGraphBridge(f.root, semanticSources);
    expect(routed?.selection).toEqual({ config: "./langgraph.json", module: "./agent.py", export: "graph", id: "agent" });
    expect(routed?.bridge).toMatchObject({ id: "agent", module: "omega:python-discovery", cwd: f.root, env: [] });
    expect(existsSync(f.marker)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(readFileSync(f.file, "utf8")).toBe(before);
  });

  it("routes a Python project that sets both store.ttl and store.index without importing", () => {
    const f = semanticProject({ index: semanticIndex, ttl: { default_ttl: 5, refresh_on_read: true } });
    expect(reader()(f.file).graphs).toEqual([{ id: "agent", language: "python", module: "./agent.py", export: "graph" }]);
    expect(foreignSources.importedLangGraphBridge(f.root, semanticSources)?.selection)
      .toEqual({ config: "./langgraph.json", module: "./agent.py", export: "graph", id: "agent" });
    expect(existsSync(f.marker)).toBe(false);
  });

  it("keeps an otherwise inspection-only indexed project inspection-only when its embed file is missing", () => {
    // A configuration key the Python bridge does not apply keeps the project inspection-only; the missing embed file must not turn that into an error.
    // (A dotenv env string no longer qualifies: it now activates, so its missing files are refused. The selector-order case below covers the dotenv guard.)
    const f = semanticProject();
    rmSync(path.join(f.root, "fixture_embed.py"));
    config(f.root, { graphs: { agent: "./agent.py:graph" }, dependencies: ["./other"], store: { index: semanticIndex } });
    expectExecutionRefused(f.root);
    expect(existsSync(f.marker)).toBe(false);
  });

  it("keeps a project whose selector cannot run inspection-only even when its env names a missing dotenv file", () => {
    // The dotenv file is read only after every selector check passes, so an unsupported selector never reads it.
    const f = semanticProject();
    config(f.root, { graphs: { agent: { path: "./agent.py:graph", unsupported: true } }, env: ".env" });
    expect(foreignSources.importedLangGraphBridge(f.root, semanticSources)).toBeUndefined();
    config(f.root, { graphs: { agent: "./__init__.py:graph" }, env: ".env" });
    expect(foreignSources.importedLangGraphBridge(f.root, semanticSources)).toBeUndefined();
    expect(existsSync(f.marker)).toBe(false);
  });

  it("refuses malformed index shapes in metadata and never routes them for execution", () => {
    for (const store of [null, { index: null }, { index: { ...semanticIndex, dims: 0 } },
      { index: { ...semanticIndex, fields: "text" } }, { index: { ...semanticIndex, embed: 7 } }]) {
      const f = semanticProject(store);
      expect(() => reader()(f.file)).toThrow();
      expectExecutionRefused(f.root);
      expect(existsSync(f.marker)).toBe(false);
    }
  });

  it("refuses lexical outside embed paths in metadata and execution routing", () => {
    for (const embed of ["../fixture_embed.py:embed", "/outside/fixture_embed.py:embed", "./dir/../../fixture_embed.py:embed"]) {
      const f = semanticProject({ index: { ...semanticIndex, embed } });
      expect(() => reader()(f.file)).toThrow();
      expectExecutionRefused(f.root);
      expect(existsSync(f.marker)).toBe(false);
    }
  });

  it("refuses a symlinked outside embed file during execution eligibility", () => {
    const outside = semanticProject();
    const f = semanticProject();
    rmSync(path.join(f.root, "fixture_embed.py"));
    symlinkSync(path.join(outside.root, "fixture_embed.py"), path.join(f.root, "fixture_embed.py"));
    expectExecutionRefused(f.root, /^\.\/fixture_embed\.py must be a regular file inside the project without symbolic links\.$/);
    expect(existsSync(f.marker)).toBe(false);
    expect(existsSync(outside.marker)).toBe(false);
  });

  it("STUDIO-EMBED-PROVIDER-RUNNABLE: a provider-string embed routes for execution without any file lookup", () => {
    const f = semanticProject({ index: { ...semanticIndex, embed: "openai:text-embedding-3-small" } });
    // No embed file exists: a provider string names none, so nothing is looked up for it.
    rmSync(path.join(f.root, "fixture_embed.py"));
    const routed = foreignSources.importedLangGraphBridge(f.root, semanticSources);
    expect(routed?.selection).toEqual({ config: "./langgraph.json", module: "./agent.py", export: "graph", id: "agent" });
    expect(reader()(f.file).graphs).toEqual([{ id: "agent", language: "python", module: "./agent.py", export: "graph" }]);
    expect(existsSync(f.marker)).toBe(false);
  });

  it("keeps a path embed without ./ looked up as the ./ path, and a missing file refused", () => {
    const f = semanticProject({ index: { ...semanticIndex, embed: "fixture_embed.py:embed" } });
    expect(foreignSources.importedLangGraphBridge(f.root, semanticSources)?.selection)
      .toEqual({ config: "./langgraph.json", module: "./agent.py", export: "graph", id: "agent" });
    rmSync(path.join(f.root, "fixture_embed.py"));
    expect(() => foreignSources.importedLangGraphBridge(f.root, semanticSources)).toThrow();
    expect(existsSync(f.marker)).toBe(false);
  });

  it("keeps JavaScript Store configurations unsupported for metadata and execution", () => {
    const f = semanticProject({ index: semanticIndex }, "js");
    expect(() => reader()(f.file)).toThrow(/store/i);
    expectExecutionRefused(f.root, /^Unsupported LangGraph execution setting: store\.$/);
    expect(existsSync(f.marker)).toBe(false);
  });

  it("pins the shared raw corpus: integral 2.0/2e0 dims and Python-keyword selectors", () => {
    const corpus = JSON.parse(readFileSync(corpusFile, "utf8")) as { schema: string; cases: { id: string; expect: string }[] };
    expect(corpus.schema).toBe("langgraph-store-index-corpus/1");
    expect(corpus.cases.map((item) => `${item.expect}:${item.id}`)).toEqual([
      ...corpusAdmits.map((id) => `admit:${id}`), ...corpusRefusals.map((id) => `refuse:${id}`)
    ]);
    expect(corpusConfig("dims-2.0")).toContain('"dims":2.0,');
    expect(corpusConfig("dims-2e0")).toContain('"dims":2e0,');
    expect(corpusConfig("keyword-module")).toContain('"embed":"./async.py:embed"');
  });

  it.each(corpusAdmits)("admits shared raw corpus case %s in metadata and execution without importing", (id) => {
    const f = corpusProject(id);
    expect(reader()(f.file).graphs).toEqual([{ id: "chosen", language: "python", module: "./selected.py", export: "agent" }]);
    expect(foreignSources.importedLangGraphBridge(f.root, semanticSources)?.selection)
      .toEqual({ config: "./langgraph.json", module: "./selected.py", export: "agent", id: "chosen" });
    expect(existsSync(f.marker)).toBe(false);
  });

  it.each(corpusRefusals)("refuses shared raw corpus case %s in metadata and keeps it inspection-only", (id) => {
    const f = corpusProject(id);
    expect(() => reader()(f.file)).toThrow(/store\.index/);
    expectExecutionRefused(f.root);
    expect(existsSync(f.marker)).toBe(false);
  });
});

describe("LangGraph foreign-source metadata", () => {
  it("describes TS JS and Python graphs with named and default exports", () => {
    const read = reader();
    const root = project();
    const graphs = read(config(root, { graphs: {
      typescript: "./src/agent.ts:graph", javascript: { path: "./agent.js", description: "A description" },
      python: "./agent.py:graph", pythonDefault: { path: "./default.py" },
      esm: "./agent.mjs:graph", cjs: "./agent.cjs:graph", mts: "./agent.mts:graph", cts: "./agent.cts:graph"
    } })).graphs;
    expect(graphs).toEqual([
      { id: "typescript", language: "node", module: "./src/agent.ts", export: "graph" },
      { id: "javascript", language: "node", module: "./agent.js", export: "default", description: "A description" },
      { id: "python", language: "python", module: "./agent.py", export: "graph" },
      { id: "pythonDefault", language: "python", module: "./default.py", export: "default" },
      ...["esm", "cjs", "mts", "cts"].map((id, index) => ({
        id, language: "node", module: `./agent.${["mjs", "cjs", "mts", "cts"][index]}`, export: "graph"
      }))
    ]);
  });

  it("reads the template as metadata and round-trips its foreign pointer", () => {
    const read = reader();
    const root = project();
    // A directory cannot be read as dotenv content; import must not even try.
    mkdirSync(path.join(root, ".env"));
    const input = config(root, { ...simple, node_version: "20", env: ".env", dependencies: ["."], image_distro: "wolfi" });
    const before = readFileSync(input, "utf8");
    const first = read(input);
    expect(first.manifest).toEqual({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
    expect(parseStudioProjectManifest(first.manifest)).toEqual(first.manifest);
    const output = path.join(root, "omega.studio.json");
    writeFileSync(output, JSON.stringify(first.manifest));
    expect(read(output)).toEqual(first);
    expect(readFileSync(input, "utf8")).toBe(before);
  });

  it("describes throwing graph files without importing them or checking SDK installs", () => {
    const read = reader();
    const root = project();
    const marker = path.join(root, "executed");
    const nodeTrap = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'bad'); throw new Error('must not execute');`;
    writeFileSync(path.join(root, "agent.ts"), nodeTrap);
    writeFileSync(path.join(root, "agent.js"), nodeTrap);
    writeFileSync(path.join(root, "agent.py"), `open(${JSON.stringify(marker)}, 'w').write('bad')\nraise RuntimeError('must not execute')\n`);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("unexpected network"); });
    expect(read(config(root, { graphs: { ts: "./agent.ts", js: "./agent.js", py: "./agent.py" } })).graphs).toHaveLength(3);
    expect(existsSync(marker)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("omits synthetic env-map values from descriptors and round-trip metadata", () => {
    const read = reader();
    const root = project();
    const input = config(root, { ...simple, env: { SYNTHETIC_IMPORT_VALUE: "synthetic-map-value-never-copy" } });
    const before = readFileSync(input, "utf8");
    const result = read(input);
    expect(JSON.stringify(result)).not.toContain("synthetic-map-value-never-copy");
    expect(result.manifest).not.toHaveProperty("env");
    expect(readFileSync(input, "utf8")).toBe(before);
  });

  it("refuses malformed JSON without quoting source data and rejects non-object or empty graphs", () => {
    const read = reader();
    const root = project();
    const file = path.join(root, "langgraph.json");
    writeFileSync(file, '{"env":{"TOKEN":"synthetic-malformed-value"},"graphs": !}');
    expect(() => read(file)).toThrow("langgraph.json is not valid JSON");
    try { read(file); } catch (error) { expect(String(error)).not.toContain("synthetic-malformed-value"); }
    for (const value of [null, [], 1, "text"]) {
      expect(() => read(config(root, value))).toThrow('must be a JSON object with a "graphs" map.');
    }
    for (const value of [{}, { graphs: {} }, { graphs: [] }, { graphs: null }, { graphs: 1 }]) {
      expect(() => read(config(root, value))).toThrow('names no graphs. List them as "graphs": { "agent": "./src/agent.ts:graph" }.');
    }
  });

  it("refuses unsafe graph locations and invalid graph declarations", () => {
    const read = reader();
    const root = project();
    const unsafe = ["/agent.ts", "../agent.ts", "./src/../agent.ts", "C:/agent.ts", "C:\\agent.ts", "src\\agent.ts",
      "https://example.invalid/agent.ts", "file:agent.ts", "./agent\u0000.ts", "//host/agent.ts", ".", "./agent.rb"];
    for (const location of unsafe) {
      expect(() => read(config(root, { graphs: { agent: location } })), location).toThrow();
    }
    for (const spec of ["", "   ", "./agent.ts:", 5, null, [], { path: 1 }, { path: "./agent.ts", unknownOption: true }, { path: "./agent.ts", description: 1 }]) {
      expect(() => read(config(root, { graphs: { agent: spec } })), JSON.stringify(spec)).toThrow();
    }
    for (const id of ["", "has space", "-agent", "a".repeat(65)]) {
      expect(() => read(config(root, { graphs: { [id]: "./agent.ts" } }))).toThrow("a graph id is 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit.");
    }
    expect(() => read(config(root, { graphs: { agent: 7 } }))).toThrow('name the graph as "./path/to/module.ts:export" (or { "path": ... }).');
  });

  it("preserves every unsupported-setting reason and rejects unsupported values", () => {
    const read = reader();
    const root = project();
    const reasons: Record<string, string> = {
      auth: "custom authentication (a deployment checks its own bearer token)",
      store: "the LangGraph long-term store",
      checkpointer: "a LangGraph checkpointer (each run starts from its input)",
      ui: "generative UI components (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project)",
      ui_config: "generative UI settings (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project)",
      webhooks: "webhook settings",
      encryption: "custom encryption",
      dockerfile_lines: "extra Dockerfile lines (omega.studio.json's build.systemPackages installs system packages)",
      base_image: "a different base image",
      python_version: "Python graphs",
      pip_config_file: "Python graphs",
      pip_installer: "Python graphs",
      keep_pkg_tools: "Python graphs",
      unknown: "a key this omega does not know",
      toString: "a key this omega does not know",
      ["__proto__"]: "a key this omega does not know"
    };
    for (const [key, reason] of Object.entries(reasons)) {
      expect(() => read(config(root, { ...simple, [key]: {} }))).toThrow(`langgraph.json sets "${key}": ${reason}, which Omega does not apply.`);
    }
    // A Node graph still refuses http.app by name (only a Python project's app is served); other http settings are accepted.
    expect(() => read(config(root, { ...simple, http: { app: "./app.ts:app" } }))).toThrow('langgraph.json sets "http": a custom HTTP app or route settings, which Omega does not apply.');
    expect(() => read(config(root, { ...simple, dependencies: "oops" }))).toThrow('langgraph.json dependencies must be a list; for a LangGraph.js project it is ["."].');
    expect(() => read(config(root, { ...simple, dependencies: ["elsewhere"] }))).toThrow('langgraph.json dependencies lists "elsewhere": Omega installs only the project itself ("."), from its package.json and lockfile; add it to package.json instead.');
    expect(() => read(config(root, { ...simple, node_version: 18 }))).toThrow("langgraph.json node_version 18: the Omega runtime runs Node 22 (langgraph.json may ask for 20 or 22).");
    expect(() => read(config(root, { ...simple, env: { VALUE: 7 } }))).toThrow("langgraph.json env must be a dotenv file name or a map of names to strings.");
    const both = config(root, { ...simple, auth: {}, store: {} });
    expect(() => read(both)).toThrow('sets "auth"');
    expect(() => read(both)).toThrow('sets "store"');
    expect(read(config(root, { ...simple, node_version: 22, $schema: "metadata-only", api_version: "metadata-only" })).graphs).toHaveLength(1);
  });

  it("refuses foreign pointers that resolve outside the project", () => {
    const read = reader();
    const outside = project();
    const root = path.join(outside, "project");
    mkdirSync(root);
    const external = config(outside, simple);
    symlinkSync(external, path.join(root, "linked.json"));
    const manifest = path.join(root, "omega.studio.json");
    writeFileSync(manifest, JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./linked.json" }] }));
    expect(() => read(manifest)).toThrow("inside the project");
    symlinkSync(outside, path.join(root, "linked-directory"), "dir");
    writeFileSync(manifest, JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./linked-directory/langgraph.json" }] }));
    expect(() => read(manifest)).toThrow("inside the project");
  });

  it("resolves nested foreign sources relative to the project", () => {
    const read = reader();
    const root = project();
    const nested = path.join(root, "configs");
    mkdirSync(nested);
    config(nested, { graphs: { nested: "./worker.py:graph" } });
    const manifest = path.join(root, "omega.studio.json");
    writeFileSync(manifest, JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./configs/langgraph.json" }] }));
    expect(read(manifest).graphs).toEqual([{ id: "nested", language: "python", module: "./configs/worker.py", export: "graph" }]);
  });
});
