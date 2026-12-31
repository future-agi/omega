// Slice PY-ROUTE-1. Metadata-only; execution acceptance lives in the integration test.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { isPythonDiscoveryBridge, readForeignSources } from "./foreign-sources.js";
import * as installedRuntime from "../worker/installed-runtime.js";

const reads = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
    reads.push(String(args[0]));
    return actual.readFileSync(...args);
  } };
});
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks(); reads.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-python-routing-")));
  roots.push(root);
  return root;
}
// Same synthetic marker/raise fixture pattern as langgraph-import-python-inspection.test.ts.
function project(config: Record<string, unknown> = {}, configPath = "langgraph.json", modulePath = "graph.py") {
  const root = directory();
  const configFile = path.join(root, configPath);
  const moduleFile = path.join(root, modulePath);
  const manifestFile = path.join(root, "omega.studio.json");
  mkdirSync(path.dirname(configFile), { recursive: true });
  mkdirSync(path.dirname(moduleFile), { recursive: true });
  const manifest = { entries: [], foreignSources: [{ format: "langgraph", path: `./${configPath}` }] };
  const files = new Map([
    [moduleFile, `open(${JSON.stringify(path.join(root, "executed"))}, 'w').write('unexpected')\nraise RuntimeError('metadata must not import')\n`],
    [configFile, JSON.stringify({ graphs: { agent: "./graph.py:graph" }, ...config })],
    [manifestFile, JSON.stringify(manifest)]
  ]);
  for (const [file, text] of files) writeFileSync(file, text);
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("metadata network forbidden"));
  return { root, configFile, moduleFile, manifestFile, manifest, files, network };
}
function untouched(f: ReturnType<typeof project>, includeModule = true) {
  expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  expect(f.network).not.toHaveBeenCalled();
  for (const [file, text] of f.files) if (includeModule || file !== f.moduleFile) expect(readFileSync(file, "utf8")).toBe(text);
}
function selected(f: ReturnType<typeof project>, id = "agent", module = "./graph.py", exported = "graph", location = f.root) {
  const source = discoverStudioProject(location);
  expect(source).toMatchObject({ root: f.root, source: "manifest", declarations: [] });
  expect(source.bridges, "eligible imported Python graph needs one discovery bridge").toHaveLength(1);
  const bridge = source.bridges![0]!;
  expect(bridge).toMatchObject({ id, module: "omega:python-discovery", cwd: f.root, env: [] });
  expect(isPythonDiscoveryBridge(bridge)).toBe(true);
  expect(bridge.argv).toHaveLength(2);
  expect(bridge.argv[0]).toBe("node");
  expect(bridge.argv[1]).toMatch(/[/\\]studio-adapter-bridge[/\\]dist[/\\]runtimes\.js$/);
  expect(path.isAbsolute(bridge.argv[1]!)).toBe(true);
  expect(realpathSync(bridge.argv[1]!)).toBe(bridge.argv[1]);
  expect(installedRuntime.withinRoot(f.root, bridge.argv[1]!)).toBe(false);
  expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module, export: exported, id });
  untouched(f);
  return source;
}
function inspectionOnly(f: ReturnType<typeof project>) {
  const source = discoverStudioProject(f.root);
  expect(source.declarations).toEqual([]);
  expect(source.bridges ?? []).toEqual([]);
  expect(source.langgraphSelection).toBeUndefined();
  untouched(f);
}

describe("imported Python LangGraph routing [PY-ROUTE-1]", () => {
  it("R13-P3-M01 imported root Python graph selects trusted no-target discovery bridge without importing", () => {
    const f = project();
    writeFileSync(path.join(f.root, "omega.agent.json"), "{}");
    const shadow = path.join(f.root, "node_modules/@omega/studio-adapter-bridge/dist");
    mkdirSync(shadow, { recursive: true });
    writeFileSync(path.join(shadow, "runtimes.js"), "throw Error('project runtime must not load');");
    selected(f);
  });

  it("R13-P3-M02 imported Python selection preserves public alias and nested module path", () => {
    const f = project({ graphs: { publicAlias: "./application/graph.py:compiled" } }, "langgraph.json", "application/graph.py");
    selected(f, "publicAlias", "./application/graph.py", "compiled", f.manifestFile);
  });

  it("R13-P3-M03 optional string schema keeps imported Python activation metadata-only", () => {
    const f = project({ $schema: "https://example.invalid/langgraph.schema.json" });
    selected(f);
  });

  it("R13-P3-M04 eligible Python imports refuse nonregular missing or symlinked selected modules", () => {
    // Soft assertions exercise every independent subcase on BASE, not just the first missing file.
    for (const kind of ["missing", "directory", "file-link", "directory-link"] as const) {
      const nested = kind === "directory-link";
      const f = project({ graphs: { agent: nested ? "./application/graph.py:graph" : "./graph.py:graph" } }, "langgraph.json", nested ? "application/graph.py" : "graph.py");
      const outside = directory();
      writeFileSync(path.join(outside, "graph.py"), "raise RuntimeError('outside must not be read')\n");
      rmSync(nested ? path.dirname(f.moduleFile) : f.moduleFile, { recursive: true });
      if (kind === "directory") mkdirSync(f.moduleFile);
      if (kind === "file-link") symlinkSync(path.join(outside, "graph.py"), f.moduleFile);
      if (kind === "directory-link") symlinkSync(outside, path.dirname(f.moduleFile), "dir");
      reads.length = 0;
      expect.soft(() => discoverStudioProject(f.root), kind).toThrow();
      expect(reads.some((file) => installedRuntime.withinRoot(outside, file) || file === f.moduleFile), kind).toBe(false);
      untouched(f, false);
    }
    // The same eligible path must not silently succeed when the trusted launcher is absent.
    const f = project();
    vi.spyOn(installedRuntime, "resolveInstalledRuntime").mockReturnValue({
      installedRuntimeRoot: directory(), cliRealpath: f.manifestFile,
      bootstrapRealpath: f.manifestFile, runtimeProfileId: "package-file"
    });
    expect.soft(() => discoverStudioProject(f.root), "missing installed launcher").toThrow(/installed Python bridge runtime is missing/i);
    untouched(f);
  });

  // Kept additive because the packet forbids changing the existing P1-P4 behaviors.
  // Existing P2-PY P1's opposite eligible-case expectation needs integrator reconciliation before GREEN.
  it("P3-PY P1 activates an eligible imported Python graph without importing", () => {
    const f = project();
    selected(f);
    expect(readForeignSources(f.manifestFile).graphs).toEqual([
      { id: "agent", language: "python", module: "./graph.py", export: "graph" }
    ]);
    untouched(f);
  });

  it("R13-P3-C01 Python dependencies (dot, empty, a PyPI name) select the discovery bridge; escapes and URLs stay inspection-only", () => {
    for (const dependencies of [["."], [], [".", "httpx>=0.20"]]) selected(project({ dependencies }));
    for (const dependencies of [[".", "../outside"], [".", "./missing-dir"], ["git+https://example.invalid/x.git"], "."]) inspectionOnly(project({ dependencies }));
  });
  it("EXT-C01 Python build-only keys select the discovery bridge and are never read", () => {
    const f = project({ pip_installer: "uv", keep_pkg_tools: true, api_version: "0.4", image_distro: "wolfi", dockerfile_lines: ["RUN x"],
      base_image: "python:3.12", ui: { agent: "./ui.tsx" }, ui_config: { shared: ["react"] } });
    selected(f);
    untouched(f);
  });
  it("EXT-C02 Python build keys with a refused value stay inspection-only", () => {
    for (const setting of [{ pip_installer: "conda" }, { keep_pkg_tools: ["npm"] }, { api_version: "1.2.3.4" }, { dockerfile_lines: "RUN x" }, { pip_config_file: "../pip.conf" }, { pip_config_file: "./missing.conf" }]) {
      inspectionOnly(project(setting));
    }
  });
  it("R13-P3-C02 a valid Python version alone selects the discovery bridge; a refused one stays inspection-only", () => {
    for (const python_version of ["3.11", "3.12", "3.11-slim"]) selected(project({ python_version }));
    for (const python_version of ["3.10", "3.12-bullseye"]) inspectionOnly(project({ python_version }));
  });
  it("ROW28-C01 a Python dotenv path that is a directory is refused, naming the path", () => {
    const f = project({ env: ".env" });
    mkdirSync(path.join(f.root, ".env"));
    expect(() => discoverStudioProject(f.root)).toThrow("langgraph.json env file .env must be a regular file inside the project without symbolic links.");
    untouched(f);
  });
  it("DOTENV-M01 a Python dotenv path activates and forwards only the names it declares, without importing project code", () => {
    const f = project({ env: ".env" });
    writeFileSync(path.join(f.root, ".env"), "# langgraph new\nexport STUDIO_TEST_DOTENV='dotenv-value'\nSTUDIO_TEST_OTHER=other-value # note\n");
    const source = discoverStudioProject(f.root);
    expect(source.bridges, "the dotenv file activates one bridge").toHaveLength(1);
    expect(source.bridges![0]!.env, "only declared names are forwarded").toEqual(["STUDIO_TEST_DOTENV", "STUDIO_TEST_OTHER"]);
    expect(source.langgraphEnv).toEqual({ STUDIO_TEST_DOTENV: "dotenv-value", STUDIO_TEST_OTHER: "other-value" });
    expect(JSON.stringify(source.bridges), "bridge command metadata contains no values").not.toContain("dotenv-value");
    untouched(f);
  });
  it("DOTENV-M02 an empty dotenv file activates", () => {
    const f = project({ env: "./.env" });
    writeFileSync(path.join(f.root, ".env"), "# nothing yet\n");
    selected(f);
  });
  it("DOTENV-S01 a missing dotenv file is refused by name before a supervisor is selected", () => {
    const f = project({ env: ".env" });
    expect(() => discoverStudioProject(f.root)).toThrow("langgraph.json env file .env does not exist.");
    untouched(f);
  });
  it.each(["NODE_OPTIONS", "LD_PRELOAD", "PATH", "DYLD_INSERT_LIBRARIES", "OPENSSL_CONF", "GCONV_PATH"])("DOTENV-S02 refuses loader variable %s in a dotenv file", (name) => {
    const f = project({ env: ".env" });
    writeFileSync(path.join(f.root, ".env"), `${name}=--require ./preload.cjs\n`);
    expect(() => discoverStudioProject(f.root)).toThrow(new RegExp(`LangGraph env file refuses ${name}`));
    untouched(f);
  });
  it("DOTENV-S03 names the key or line, never the value, when the file holds a refused variable", () => {
    for (const [text, line] of [["A=1\nPYTHONPATH=top-secret-value\n", "PYTHONPATH"], ["A=1\nBAD-NAME=top-secret-value\n", "line 2"]] as const) {
      const f = project({ env: ".env" });
      writeFileSync(path.join(f.root, ".env"), text);
      let message = "";
      try { discoverStudioProject(f.root); } catch (error) { message = (error as Error).message; }
      expect(message).toContain(line);
      expect(message).not.toContain("top-secret-value");
      untouched(f);
    }
  });
  it("DOTENV-S04 a dotenv symbolic link is refused", () => {
    const f = project({ env: ".env" });
    writeFileSync(path.join(f.root, "real.env"), "A=1\n");
    symlinkSync(path.join(f.root, "real.env"), path.join(f.root, ".env"));
    expect(() => discoverStudioProject(f.root)).toThrow("without symbolic links");
    untouched(f);
  });
  it("ROW28-M01 inline Python env activates without importing project code", () => {
    const f = project({ env: { STUDIO_TEST_INLINE: "inline-value" } });
    const source = discoverStudioProject(f.root);
    expect(source.bridges, "inline map activates one bridge").toHaveLength(1);
    expect(source.bridges![0]!.env, "only declared names are forwarded").toEqual(["STUDIO_TEST_INLINE"]);
    expect(JSON.stringify(source.bridges), "bridge command metadata contains no values").not.toContain("inline-value");
    untouched(f);
  });
  it("ROW28-M02 empty inline Python env activates", () => {
    selected(project({ env: {} }));
  });
  it.each(["NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "OPENSSL_CONF", "OPENSSL_MODULES", "PATH", "GCONV_PATH", "gconv_path"])(
    "ROW28-S01 refuses inline runtime loader variable %s before selecting a supervisor", (name) => {
      const f = project({ env: { [name]: "--require ./preload.cjs" } });
      writeFileSync(path.join(f.root, "preload.cjs"), 'require("node:fs").writeFileSync("preload-executed", "bad");');
      expect(() => discoverStudioProject(f.root)).toThrow(new RegExp(`LangGraph inline env refuses ${name}`));
      expect(existsSync(path.join(f.root, "preload-executed"))).toBe(false);
      untouched(f);
    }
  );
  it.each([null, [], { "BAD-NAME": "x" }, { NUMBER: 1 }, { NUL: "a\u0000b" },
    { FI_TEST: "x" },
    Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`NAME_${index}`, "x"]))
  ])("ROW28-C02 invalid inline env stays inspection-only: %j", (env) => {
    inspectionOnly(project({ env }));
  });
  it("accepts a Python project with an http section, and refuses an unsupported http key by name", () => {
    selected(project({ http: { app: "./graph.py:graph", disable_meta: true, cors: { allow_origins: ["https://app.example"] } } }));
    expect(() => discoverStudioProject(project({ http: { mount_prefix: "/x" } }).root)).toThrow(/http\.mount_prefix is not supported by omega serve yet/);
  });
  it.each([["OMEGA_TEST_INLINE", "omega"], ["PYTHONPATH", "loader"], ["GLIBC_TUNABLES", "loader"]])("ROW28-C03 refuses the host-owned inline env name %s, naming the key and its class", (name, cls) => {
    const f = project({ env: { [name]: "x" } });
    expect(() => discoverStudioProject(f.root)).toThrow(`LangGraph inline env refuses env "${name}" is reserved for the host (${cls}) and cannot be set by a project.`);
    untouched(f);
  });
  it("R13-P3-C03 unsupported Python settings and nonstring schema remain inspection-only", () => {
    // http stays in this loop with the train's rule: an http.app that is no Python selector keeps the config inspection-only.
    for (const [key, value] of [["node_version", { unsupported: true }], ["api_version", { unsupported: true }], ["image_distro", { unsupported: true }],
      ["http", { app: { unsupported: true } }], ["auth", { unsupported: true }], ["store", { unsupported: true }], ["checkpointer", { unsupported: true }],
      ["unknown_setting", { unsupported: true }], ["$schema", { unsupported: true }]] as const) {
      const f = project({ [key]: value });
      mkdirSync(path.join(f.root, ".env"));
      reads.length = 0;
      inspectionOnly(f);
      expect(reads).not.toContain(path.join(f.root, ".env"));
    }
  });
  it("R13-P3-C04 unsupported Python selector forms remain inspection-only", () => {
    // A { path } graph object is supported since rsi graph-object-and-factory (R29-C01).
    for (const selector of ["./graph.PY:graph", "./graph.py", "./graph.py:_private", "./graph.py:bad$name"]) {
      inspectionOnly(project({ graphs: { agent: selector } }));
    }
    inspectionOnly(project({ graphs: { "bad/id": "./graph.py:graph" } }));
  });
  it("R29-M01 multiple imported Python aliases activate one discovery bridge without a fabricated selection", () => {
    const f = project({ graphs: { publicLeft: "./graph.py:first", publicRight: "./graph.py:second" } });
    const source = discoverStudioProject(f.root);
    expect(source, "R29-M01 manifest remains metadata-only").toMatchObject({ root: f.root, source: "manifest", declarations: [] });
    expect(source.bridges, "R29-M01 all Python selectors use one bridge").toHaveLength(1);
    const bridge = source.bridges![0]!;
    expect(isPythonDiscoveryBridge(bridge), "R29-M01 trusted Python discovery marker").toBe(true);
    expect(bridge).toMatchObject({ id: "python-discovery", cwd: f.root, env: [] });
    expect(bridge.argv, "R29-M01 no single-target launcher arguments").toHaveLength(2);
    expect(bridge.argv[0]).toBe("node");
    expect(bridge.argv[1]).toMatch(/[/\\]studio-adapter-bridge[/\\]dist[/\\]runtimes\.js$/);
    expect(path.isAbsolute(bridge.argv[1]!)).toBe(true);
    expect(realpathSync(bridge.argv[1]!)).toBe(bridge.argv[1]);
    expect(installedRuntime.withinRoot(f.root, bridge.argv[1]!)).toBe(false);
    expect(source.langgraphSelection, "R29-M01 collection must not impersonate its first graph").toBeUndefined();
    expect(readForeignSources(f.manifestFile).graphs, "R29-M01 both aliases retain exact exports").toEqual([
      { id: "publicLeft", language: "python", module: "./graph.py", export: "first" },
      { id: "publicRight", language: "python", module: "./graph.py", export: "second" }
    ]);
    untouched(f);
  });
  // LangGraph's { path, description } graph objects (rsi graph-object-and-factory) route as their path does.
  it("R29-C01 object-form selectors activate the Python collection as string selectors do", () => {
    for (const graphs of [
      { first: "./graph.py:graph", second: { path: "./graph.py:other" } },
      { first: { path: "./graph.py:graph", description: "The first graph." }, second: "./graph.py:other" }
    ]) {
      const f = project({ graphs });
      const source = discoverStudioProject(f.root);
      expect(source.bridges, "one discovery bridge for the collection").toHaveLength(1);
      expect(isPythonDiscoveryBridge(source.bridges![0]!)).toBe(true);
      expect(source.langgraphSelection).toBeUndefined();
      untouched(f);
    }
    const single = project({ graphs: { agent: { path: "./graph.py:graph", description: "Answers questions." } } });
    selected(single);
    expect(readForeignSources(single.manifestFile).graphs).toEqual([
      { id: "agent", language: "python", module: "./graph.py", export: "graph", description: "Answers questions." }
    ]);
  });
  it("R29-C01B malformed graph objects keep the entire Python collection inspection-only or refused", () => {
    for (const second of [{ path: "./graph.py:other", config: {} }, { path: "./graph.py:other", description: 3 }]) {
      inspectionOnly(project({ graphs: { first: "./graph.py:graph", second } }));
    }
    for (const second of [{ description: "no path" }, { path: 7 }]) {
      const f = project({ graphs: { first: "./graph.py:graph", second } });
      expect(() => discoverStudioProject(f.root)).toThrow(/graphs\.second: name the graph/);
      untouched(f);
    }
  });
  it("R29-C02 invalid second selector reports its alias before any module is read or imported", () => {
    const f = project({ graphs: { first: "./graph.py:graph", second: "./second.unknown:graph" } });
    reads.length = 0;
    expect(() => discoverStudioProject(f.root), "R29-C02 malformed second selector refuses the entire collection")
      .toThrow(/graphs\.second:.*(?:module|selector)/i);
    expect(reads, "R29-C02 first module is not read on refusal").not.toContain(f.moduleFile);
    untouched(f);
  });
  it("R29-M02 every Python module is validated before multi-graph activation", () => {
    for (const kind of ["missing", "directory", "file-link", "directory-link"] as const) {
      const nested = kind === "directory-link";
      const f = project({ graphs: { first: "./graph.py:graph", second: nested ? "./application/other.py:graph" : "./other.py:graph" } });
      const secondModule = path.join(f.root, nested ? "application/other.py" : "other.py");
      const outside = directory();
      writeFileSync(path.join(outside, "other.py"), "raise RuntimeError('outside must not be read')\n");
      if (kind === "directory") mkdirSync(secondModule);
      if (kind === "file-link") symlinkSync(path.join(outside, "other.py"), secondModule);
      if (nested) symlinkSync(outside, path.dirname(secondModule), "dir");
      reads.length = 0;
      // A second file that is not there is left to the Python child, which names that graph and keeps the first one.
      if (kind === "missing") expect.soft(discoverStudioProject(f.root), "R29-M02 missing second module").toMatchObject({ bridges: [{ id: "python-discovery" }] });
      else expect.soft(() => discoverStudioProject(f.root), `R29-M02 invalid second module: ${kind}`)
        .toThrow(/other\.py|regular file|symbolic links/i);
      expect(reads.some((file) => installedRuntime.withinRoot(outside, file) || file === f.moduleFile || file === secondModule), kind).toBe(false);
      untouched(f);
    }
  });
  it("R13-P3-C05 nonroot Python config pointers never activate an unrelated root config", () => {
    for (const configPath of ["graphs/langgraph.json", "selection.json"]) {
      const f = project({}, configPath, configPath.includes("/") ? "graphs/graph.py" : "graph.py");
      const unrelated = path.join(f.root, "langgraph.json");
      const bytes = JSON.stringify({ graphs: { wrong: "./wrong.py:graph" } });
      writeFileSync(unrelated, bytes);
      writeFileSync(path.join(f.root, "wrong.py"), "raise RuntimeError('wrong config must not run')\n");
      inspectionOnly(f);
      expect(readFileSync(unrelated, "utf8")).toBe(bytes);
    }
  });
  it("R13-P3-C06 raw Python LangGraph config without an imported manifest selects the same discovery bridge", () => {
    const f = project();
    rmSync(f.manifestFile);
    const source = discoverStudioProject(f.root);
    expect(source).toMatchObject({ source: "fallback", declarations: [] });
    expect(source.bridges).toHaveLength(1);
    expect(isPythonDiscoveryBridge(source.bridges![0]!)).toBe(true);
    expect(source.bridges![0]).toMatchObject({ id: "agent", cwd: f.root, env: [] });
    expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module: "./graph.py", export: "graph", id: "agent" });
    expect(existsSync(f.manifestFile)).toBe(false);
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  });
  it("R13-P3-C07 native entries explicit bridge and unrelated empty manifest retain precedence", () => {
    const f = project();
    writeFileSync(f.manifestFile, JSON.stringify({ ...f.manifest, entries: [{ id: "native", kind: "workflow", module: "./native.mjs", export: "workflow" }] }));
    expect(discoverStudioProject(f.root)).toMatchObject({ declarations: [{ id: "native" }] });
    expect(discoverStudioProject(f.root).bridges ?? []).toEqual([]);
    writeFileSync(f.manifestFile, JSON.stringify({ ...f.manifest, bridge: { command: ["node", "explicit.mjs"] } }));
    expect(discoverStudioProject(f.root).bridges).toMatchObject([{ module: "./omega.studio.json#bridge", argv: ["node", "explicit.mjs"] }]);
    writeFileSync(f.manifestFile, JSON.stringify({ entries: [] }));
    expect(discoverStudioProject(f.root).bridges ?? []).toEqual([]);
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  });
  it("R13-P3-C08 ordinary Python discovery retains the same no-target launcher", () => {
    const f = project();
    rmSync(f.manifestFile); rmSync(f.configFile);
    const source = discoverStudioProject(f.root);
    expect(source.source).toBe("fallback");
    expect(source.bridges).toHaveLength(1);
    const bridge = source.bridges![0]!;
    expect(isPythonDiscoveryBridge(bridge)).toBe(true);
    expect(bridge).toMatchObject({ id: "python-discovery", cwd: f.root, env: [] });
    expect(bridge.argv).toHaveLength(2);
    expect(bridge.argv[0]).toBe("node");
    expect(bridge.argv[1]).toMatch(/[/\\]studio-adapter-bridge[/\\]dist[/\\]runtimes\.js$/);
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  });
  it("R13-P3-C09 mixed-language graphs never select an arbitrary graph", () => {
    const f = project({ graphs: { agent: "./graph.py:graph", other: "./other.mjs:graph" } });
    writeFileSync(path.join(f.root, "other.mjs"), "throw Error('must not import');");
    expect(() => discoverStudioProject(f.root), "R13-P3-C09 mixed-language activation remains refused").toThrow(/one graph|mixed.language/i);
    expect(readForeignSources(f.manifestFile).graphs, "R13-P3-C09 both graphs remain inspectable").toEqual([
      { id: "agent", language: "python", module: "./graph.py", export: "graph" },
      { id: "other", language: "node", module: "./other.mjs", export: "graph" }
    ]);
    untouched(f);
  });
});
