// langgraph.json `auth.path` for Python LangGraph projects: metadata import accepts it, execution keeps the bridge,
// and omega serve gets a checked selection. Other auth settings stay refused by name; no module is imported here.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as foreignSources from "./foreign-sources.js";

interface Selection { readonly config: string; readonly module: string; readonly export: string; readonly worker: string; readonly inlineEnv?: Readonly<Record<string, string>> }
// Looked up per row, so each row fails on its own before the seam exists.
const imported = (root: string): Selection | undefined => {
  const read = (foreignSources as unknown as { importedLangGraphAuth?: (location: string) => Selection | undefined }).importedLangGraphAuth;
  expect(read, "importedLangGraphAuth").toBeTypeOf("function");
  return read!(root);
};
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function project(value: unknown, files: Record<string, string> = { "graph.py": "graph = None\n", "auth.py": "auth = None\n" }): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-lgjson-auth-"));
  directories.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify(value));
  return root;
}
const python = { graphs: { agent: "./graph.py:graph" } };

describe("lgjson-auth: langgraph.json auth.path", () => {
  it("LGAUTH-C01 metadata import accepts auth.path for Python graphs", () => {
    const root = project({ ...python, auth: { path: "./auth.py:auth" } });
    expect(foreignSources.readForeignSources(path.join(root, "langgraph.json")).graphs).toEqual([
      { id: "agent", language: "python", module: "./graph.py", export: "graph" }]);
  });
  it("LGAUTH-C02 auth.openapi, auth.disable_studio_auth and unknown auth keys stay refused by name", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ openapi: {} }, 'langgraph.json sets "auth.openapi": an OpenAPI security description for custom authentication, which Omega does not apply.'],
      [{ disable_studio_auth: true }, 'langgraph.json sets "auth.disable_studio_auth": turning off LangGraph Studio\'s own authentication, which Omega does not apply.'],
      [{ cache: {} }, 'langgraph.json sets "auth.cache": custom authentication caching, which Omega does not apply.'],
      [{ surprise: 1 }, 'langgraph.json sets "auth.surprise": a key this omega does not know, which Omega does not apply.']
    ];
    for (const [extra, message] of cases) {
      const root = project({ ...python, auth: { path: "./auth.py:auth", ...extra } });
      expect(() => foreignSources.readForeignSources(path.join(root, "langgraph.json"))).toThrow(message);
      expect(() => imported(root)).toThrow(message);
    }
  });
  it("LGAUTH-C03 auth for JavaScript graphs, without a path or with a malformed path is refused", () => {
    const js = project({ graphs: { agent: "./agent.ts:graph" }, auth: { path: "./auth.py:auth" } }, { "agent.ts": "", "auth.py": "" });
    expect(() => foreignSources.readForeignSources(path.join(js, "langgraph.json"))).toThrow('sets "auth": custom authentication');
    const none = project({ ...python, auth: {} });
    expect(() => foreignSources.readForeignSources(path.join(none, "langgraph.json"))).toThrow('sets "auth": custom authentication');
    const malformed = project({ ...python, auth: { path: "./auth.ts:auth" } });
    expect(() => foreignSources.readForeignSources(path.join(malformed, "langgraph.json"))).toThrow('auth.path "./auth.ts:auth": name the Auth as "./path/to/auth.py:auth".');
  });
  it("LGAUTH-C04 a Python config with auth.path still executes through the Python bridge", () => {
    const root = project({ ...python, auth: { path: "./auth.py:auth" } });
    const executed = foreignSources.importedLangGraphBridge(root, [{ format: "langgraph", path: "./langgraph.json" }]);
    expect(executed?.bridge && foreignSources.isPythonDiscoveryBridge(executed.bridge)).toBe(true);
    expect(executed?.selection).toMatchObject({ id: "agent", module: "./graph.py", export: "graph" });
  });
  it("LGAUTH-C05 serve gets the checked selection, the installed worker and the inline env", () => {
    const root = project({ ...python, env: { AUTH_SECRET: "inline" }, auth: { path: "./pkg/auth.py:auth" } },
      { "graph.py": "", "pkg/__init__.py": "", "pkg/auth.py": "" });
    const selection = imported(root);
    expect(selection).toMatchObject({ config: "./langgraph.json", module: "./pkg/auth.py", export: "auth", inlineEnv: { AUTH_SECRET: "inline" } });
    expect(path.basename(selection!.worker)).toBe("langgraph_auth.py");
    expect(path.basename(path.dirname(selection!.worker))).toBe("omega_bridge");
    expect(existsSync(selection!.worker)).toBe(true);
    expect(selection!.worker.startsWith(root)).toBe(false);
    expect(imported(project(python))).toBeUndefined();
  });
  it("a missing langgraph.json means no auth declared", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-lgjson-auth-"));
    directories.push(root);
    expect(imported(root)).toBeUndefined();
  });
  it("an unreadable langgraph.json (EACCES or EISDIR) is an error, not no auth", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "omega-lgjson-auth-"));
    directories.push(directory);
    mkdirSync(path.join(directory, "langgraph.json"));
    expect(() => imported(directory)).toThrow(/EISDIR/);
    const malformed = mkdtempSync(path.join(tmpdir(), "omega-lgjson-auth-"));
    directories.push(malformed);
    writeFileSync(path.join(malformed, "langgraph.json"), "{ not json");
    expect(() => imported(malformed)).toThrow(SyntaxError);
  });
});
