// Metadata-only activation tests; Python text is never an SDK/runtime proof.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeSource } from "@omega/studio-adapter-bridge";
import { discoverStudioProject } from "./manifest.js";
import * as foreignSources from "./foreign-sources.js";

const scans = vi.hoisted(() => ({ failures: new Map<string, Error>(), visited: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
    const directory = String(args[0]);
    scans.visited.push(directory);
    const failure = scans.failures.get(directory);
    if (failure !== undefined) throw failure;
    return actual.readdirSync(...args);
  } };
});
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks(); scans.failures.clear(); scans.visited.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-python-activation-")));
  roots.push(root);
  return root;
}
function python(root: string, name = "agent.py") {
  const text = `import synthetic_sdk\nopen(${JSON.stringify(path.join(root, "executed"))}, 'w').write('bad')\nraise RuntimeError('must not execute')\n`;
  writeFileSync(path.join(root, name), text);
  return text;
}

describe("ordinary Python activation metadata", () => {
  it("discovers a no-manifest Python candidate without executing or rewriting project files", () => {
    const root = project();
    const text = python(root);
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    const source = discoverStudioProject(root);
    expect(source.bridges).toHaveLength(1);
    expect(source).toMatchObject({ root, source: "fallback", declarations: [] });
    expect(readFileSync(path.join(root, "agent.py"), "utf8")).toBe(text);
    expect(readdirSync(root)).toEqual(["agent.py"]);
    expect(existsSync(path.join(root, "executed"))).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses a trusted no-target runtime descriptor and canonical project cwd", () => {
    const root = project();
    python(root);
    mkdirSync(path.join(root, "node_modules", "@omega", "studio-adapter-bridge"), { recursive: true });
    writeFileSync(path.join(root, "node_modules", "@omega", "studio-adapter-bridge", "runtimes.js"), "throw Error('project shadow');");
    const bridge = discoverStudioProject(root).bridges?.[0];
    expect(bridge).toBeDefined();
    expect(bridge!.argv).toHaveLength(2);
    expect(bridge!.argv[0]).toBe("node");
    expect(bridge!.argv[1]).toMatch(/[/\\]studio-adapter-bridge[/\\]dist[/\\]runtimes\.js$/);
    expect(path.isAbsolute(bridge!.argv[1]!)).toBe(true);
    expect(bridge!.argv[1]!.startsWith(root)).toBe(false);
    expect(bridge).toMatchObject({ cwd: root, env: [] });
  });

  it("discovers nested importable Python modules but leaves adapter selection to the child", () => {
    const root = project();
    mkdirSync(path.join(root, "application"));
    python(path.join(root, "application"));
    expect(discoverStudioProject(root).bridges).toHaveLength(1);
    expect(discoverStudioProject(root).declarations).toEqual([]);
  });

  it("preserves native and explicit-manifest precedence after Node eligibility", () => {
    const root = project();
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    writeFileSync(path.join(root, "agent.ts"), "throw Error('not imported');");
    expect(discoverStudioProject(root).bridges).toMatchObject([{ module: "omega:node-discovery" }]);
    python(root);
    writeFileSync(path.join(root, "omega.agent.json"), "{}");
    expect(discoverStudioProject(root)).toMatchObject({ source: "fallback", declarations: [{ type: "json", id: "agent" }] });
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: ["python3", "explicit.py"], env: ["SYNTHETIC_REQUIRED"] } }));
    expect(discoverStudioProject(root)).toMatchObject({ source: "manifest", declarations: [], bridges: [{ module: "./omega.studio.json#bridge", argv: ["python3", "explicit.py"], env: ["SYNTHETIC_REQUIRED"] }] });
  });

  it("selects only the graphs langgraph.json names rather than scanning for Python candidates", () => {
    const root = project();
    python(root);
    const config = path.join(root, "langgraph.json");
    writeFileSync(config, JSON.stringify({ graphs: { agent: "./agent.py:graph" } }));
    const source = discoverStudioProject(root);
    expect(source.bridges).toMatchObject([{ id: "agent", module: "omega:python-discovery" }]);
    expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module: "./agent.py", export: "graph", id: "agent" });
    expect(foreignSources.readForeignSources(config).graphs).toMatchObject([{ id: "agent", language: "python" }]);
    expect(existsSync(path.join(root, "omega.studio.json"))).toBe(false);
  });

  it("ignores symlink files directories and excluded or non-importable candidates", () => {
    const root = project();
    const outside = project();
    python(outside);
    symlinkSync(path.join(outside, "agent.py"), path.join(root, "agent.py"));
    symlinkSync(outside, path.join(root, "linked"), "dir");
    for (const name of [".private", "venv", "env", "node_modules", "__pycache__", "build", "dist", "tests", "not-importable"]) {
      mkdirSync(path.join(root, name));
      python(path.join(root, name));
    }
    for (const name of ["test_agent.py", "agent_test.py", "conftest.py", "__init__.py", "not-importable.py"]) python(root, name);
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
  });

  it.each(["EACCES", "EPERM", "ENOENT"])("skips descendant %s while preserving fallback and other Python candidates", (code) => {
    const root = project();
    const archive = path.join(root, "archive");
    mkdirSync(archive);
    scans.failures.set(archive, Object.assign(new Error("synthetic descendant scan failure"), { code }));
    expect(discoverStudioProject(root)).toMatchObject({ source: "fallback", declarations: [] });
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    writeFileSync(path.join(root, "notes.txt"), "not Python");
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    expect(scans.visited).toContain(archive);
    // A valid sibling remains eligible after the failed directory scan.
    mkdirSync(path.join(root, "working"));
    python(path.join(root, "working"));
    expect(discoverStudioProject(root).bridges).toHaveLength(1);
    expect(existsSync(path.join(root, "omega.studio.json"))).toBe(false);
  });

  it.each(["EACCES", "EPERM", "ENOENT"])("keeps root %s scan errors explicit", (code) => {
    const root = project();
    const failure = Object.assign(new Error("synthetic root scan failure"), { code });
    scans.failures.set(root, failure);
    expect(() => discoverStudioProject(root)).toThrow(failure);
  });

  it.each(["EIO", "programming"])("does not swallow descendant %s errors", (kind) => {
    const root = project();
    const archive = path.join(root, "archive");
    mkdirSync(archive);
    const failure = kind === "EIO" ? Object.assign(new Error("synthetic I/O failure"), { code: "EIO" }) : new TypeError("synthetic programming error");
    scans.failures.set(archive, failure);
    expect(() => discoverStudioProject(root)).toThrow(failure);
  });

  it("does not let explicit project JSON masquerade as automatic discovery", () => {
    const root = project();
    python(root);
    const automatic = discoverStudioProject(root).bridges?.[0];
    expect(automatic).toBeDefined();
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: automatic!.argv, module: automatic!.module, id: automatic!.id, env: [] } }));
    expect(() => discoverStudioProject(root)).toThrow("bridge has unknown field module");
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: automatic!.argv, env: [] } }));
    const explicit = discoverStudioProject(root).bridges![0]!;
    expect(explicit.module).toBe("./omega.studio.json#bridge");
    const isAutomatic = (foreignSources as unknown as { isPythonDiscoveryBridge?: (source: BridgeSource) => boolean }).isPythonDiscoveryBridge;
    expect(isAutomatic).toBeTypeOf("function");
    expect(isAutomatic!(automatic!)).toBe(true);
    expect(isAutomatic!(explicit)).toBe(false);
  });
});
