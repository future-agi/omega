// langgraph.json `http.app` for Python LangGraph projects: metadata and execution eligibility only, no imports.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { readForeignSources } from "./foreign-sources.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
let UNEXPECTED = "";
function project(config: Record<string, unknown>, files?: Record<string, string>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-http-app-")));
  roots.push(root);
  // Importing any project module would leave the marker before raising.
  UNEXPECTED = `open(${JSON.stringify(path.join(root, "executed"))}, 'w').write('x')\nraise RuntimeError('metadata must not import')\n`;
  files ??= { "src/webapp.py": UNEXPECTED };
  writeFileSync(path.join(root, "graph.py"), UNEXPECTED);
  for (const [relative, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    writeFileSync(path.join(root, relative), text);
  }
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:graph" }, ...config }));
  return root;
}
const app = (http: unknown) => ({ http });

describe("langgraph.json http.app for Python LangGraph projects", () => {
  it("keeps the Python graphs runnable and selects the ASGI app it names", () => {
    const root = project(app({ app: "./src/webapp.py:app" }));
    const source = discoverStudioProject(root);
    expect(source.bridges, "an http.app no longer makes the Python config inspection-only").toHaveLength(1);
    expect(source.bridges![0]).toMatchObject({ module: "omega:python-discovery", cwd: root });
    expect(source.langgraphHttpApp).toEqual({ config: "./langgraph.json", module: "./src/webapp.py", export: "app", app: "src.webapp:app" });
    expect(existsSync(path.join(root, "executed"))).toBe(false);
  });

  it("selects the app through an imported omega.studio.json too, and a package initializer as its package", () => {
    const root = project(app({ app: "./web/__init__.py:api" }), { "web/__init__.py": "app = None\n" });
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
    const source = discoverStudioProject(root);
    expect(source.bridges).toHaveLength(1);
    expect(source.langgraphHttpApp).toEqual({ config: "./langgraph.json", module: "./web/__init__.py", export: "api", app: "web:api" });
  });

  it("has no http app when langgraph.json names none", () => {
    const source = discoverStudioProject(project({}));
    expect(source.bridges).toHaveLength(1);
    expect(source.langgraphHttpApp).toBeUndefined();
  });

  it("keeps the unsupported http settings refused: the Python config stays inspection-only", () => {
    for (const http of [
      { app: "./src/webapp.py:app", enable_custom_route_auth: true },
      null, "./src/webapp.py:app", ["./src/webapp.py:app"]
    ]) {
      const source = discoverStudioProject(project(app(http)));
      expect(source.bridges, JSON.stringify(http)).toBeUndefined();
      expect(source.langgraphHttpApp).toBeUndefined();
    }
  });

  it("applies graph selector safety to the app selector", () => {
    for (const selector of ["./src/webapp.py", "./src/webapp.py:_app", "./src/webapp.py:class", "src/webapp.py:app",
      "./../webapp.py:app", "./src/../webapp.py:app", "/tmp/webapp.py:app", "./src/web-app.py:app", "./src/webapp.ts:app",
      "./__init__.py:app", "./src/webapp.py:app:extra", "./src/webapp.py:appé", "./données/webapp.py:app", 7]) {
      const source = discoverStudioProject(project(app({ app: selector })));
      expect(source.bridges, String(selector)).toBeUndefined();
    }
  });

  it("refuses a missing or symlinked app module, or one under a symlinked directory", () => {
    expect(() => discoverStudioProject(project(app({ app: "./src/missing.py:app" })))).toThrow(/\.\/src\/missing\.py must be a regular file/);
    const linked = project(app({ app: "./src/linked.py:app" }));
    symlinkSync(path.join(linked, "src/webapp.py"), path.join(linked, "src/linked.py"));
    expect(() => discoverStudioProject(linked)).toThrow(/\.\/src\/linked\.py must be a regular file/);
    const directory = project(app({ app: "./alias/webapp.py:app" }));
    symlinkSync(path.join(directory, "src"), path.join(directory, "alias"), "dir");
    expect(() => discoverStudioProject(directory)).toThrow(/\.\/alias\/webapp\.py must be a regular file/);
    const initializer = project(app({ app: "./src/webapp.py:app" }), { "src/webapp.py": "app = None\n", "real_init.py": "" });
    symlinkSync(path.join(initializer, "real_init.py"), path.join(initializer, "src/__init__.py"));
    expect(() => discoverStudioProject(initializer)).toThrow(/\.\/src\/webapp\.py must be a regular file/);
  });

  it("describes http.app for Python graphs and refuses the unsupported http settings by name", () => {
    const root = project(app({ app: "./src/webapp.py:app" }));
    expect(readForeignSources(path.join(root, "langgraph.json")).graphs).toEqual([
      { id: "agent", language: "python", module: "./graph.py", export: "graph" }
    ]);
    // The settings omega serve applies (cors, disable_*, configurable_headers) are accepted beside http.app.
    for (const [key, value] of [["cors", {}], ["disable_assistants", true], ["disable_threads", true], ["disable_runs", true],
      ["disable_store", true], ["disable_meta", true], ["configurable_headers", {}]] as const) {
      const accepted = project(app({ app: "./src/webapp.py:app", [key]: value }));
      expect(readForeignSources(path.join(accepted, "langgraph.json")).graphs, key).toHaveLength(1);
    }
    expect(() => readForeignSources(path.join(project(app({ app: "./src/webapp.py:app", enable_custom_route_auth: true })), "langgraph.json"))).toThrow("http.enable_custom_route_auth");
    expect(() => readForeignSources(path.join(project(app({ app: "../webapp.py:app" })), "langgraph.json"))).toThrow(/http\.app/);
    const node = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-http-app-node-")));
    roots.push(node);
    writeFileSync(path.join(node, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.js:graph" }, http: { app: "./src/webapp.py:app" } }));
    expect(() => readForeignSources(path.join(node, "langgraph.json"))).toThrow('sets "http": a custom HTTP app or route settings');
  });

  it("never reads or imports the app module", () => {
    const root = project(app({ app: "./src/webapp.py:app" }));
    const text = UNEXPECTED;
    discoverStudioProject(root);
    readForeignSources(path.join(root, "langgraph.json"));
    expect(readFileSync(path.join(root, "src/webapp.py"), "utf8")).toBe(text);
    expect(existsSync(path.join(root, "executed"))).toBe(false);
  });
});
