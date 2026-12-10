// Metadata-only candidate discovery; no SDK, child process, or deployed runtime is exercised.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeSource } from "@omega/studio-adapter-bridge";
import { discoverStudioProject } from "./manifest.js";
import * as foreignSources from "./foreign-sources.js";

const scans = vi.hoisted(() => ({
  failures: new Map<string, Error>(), visited: [] as string[],
  runtimeRoot: undefined as string | undefined, runtimeRoots: [] as string[]
}));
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
vi.mock("../worker/installed-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/installed-runtime.js")>();
  return { ...actual, resolveInstalledRuntime: (...args: Parameters<typeof actual.resolveInstalledRuntime>) => {
    const resolved = actual.resolveInstalledRuntime(...args);
    const installedRuntimeRoot = scans.runtimeRoot ?? resolved.installedRuntimeRoot;
    scans.runtimeRoots.push(installedRuntimeRoot);
    return { ...resolved, installedRuntimeRoot };
  } };
});

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  scans.failures.clear(); scans.visited.length = 0; scans.runtimeRoots.length = 0; scans.runtimeRoot = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-node-activation-")));
  roots.push(root);
  return root;
}
function node(root: string, name = "agent.mjs") {
  const text = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(path.join(root, "executed"))}, 'bad');\nthrow Error('must not execute');\n`;
  writeFileSync(path.join(root, name), text);
  return text;
}
// Namespace guards keep this file collectable before the new exports exist.
function discoverNode(root: string): BridgeSource | undefined {
  const discover = (foreignSources as unknown as {
    discoverNodeBridge?: (location: string) => BridgeSource | undefined;
  }).discoverNodeBridge;
  expect(discover, "Node metadata discovery must be exported").toBeTypeOf("function");
  return discover!(root);
}
function nodeMarker(): (source: BridgeSource) => boolean {
  const isAutomatic = (foreignSources as unknown as {
    isNodeDiscoveryBridge?: (source: BridgeSource) => boolean;
  }).isNodeDiscoveryBridge;
  expect(isAutomatic, "Node automatic bridge recognition must be exported").toBeTypeOf("function");
  return isAutomatic!;
}
function shadowRuntime(root: string) {
  const directory = path.join(root, "node_modules", "@omega", "studio-adapter-bridge");
  mkdirSync(path.join(directory, "node_runtime"), { recursive: true });
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({
    name: "@omega/studio-adapter-bridge", type: "module", exports: "./node_runtime/runtime.mjs"
  }));
  node(path.join(directory, "node_runtime"), "runtime.mjs");
}

const excludedFiles = [
  "agent.d.ts", "agent.d.mts", "agent.d.cts", "agent.tsx", "agent.jsx", "agent.cjs", "agent.cts",
  "agent.test.js", "agent.test.mjs", "agent.test.ts", "agent.test.mts",
  "agent.spec.js", "agent.spec.mjs", "agent.spec.ts", "agent.spec.mts", ".agent.mjs"
];
const excludedDirectories = [".private", "node_modules", "venv", "env", "__pycache__", "build", "dist", "tests", "test", "spec", "__tests__"];

describe("ordinary Node activation metadata", () => {
  it.each(["js", "mjs", "ts", "mts"])("discovers a no-manifest .%s candidate without importing or rewriting it", (extension) => {
    const root = project();
    const filename = `agent.${extension}`;
    const text = node(root, filename);
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    const source = discoverStudioProject(root);
    expect(source).toMatchObject({ root, source: "fallback", declarations: [] });
    expect(source.bridges).toHaveLength(1);
    expect(source.bridges![0]).toMatchObject({ id: "node-discovery", module: "omega:node-discovery", cwd: root, env: [] });
    expect(discoverNode(root)).toEqual(source.bridges![0]);
    expect(nodeMarker()(source.bridges![0]!)).toBe(true);
    expect(readFileSync(path.join(root, filename), "utf8")).toBe(text);
    expect(readdirSync(root)).toEqual([filename]);
    expect(existsSync(path.join(root, "executed"))).toBe(false);
    expect(existsSync(path.join(root, "omega.studio.json"))).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the installed fixed Node runtime with no project target and a canonical cwd", () => {
    const root = project();
    node(root);
    shadowRuntime(root);
    const aliases = project();
    const alias = path.join(aliases, "linked-project");
    symlinkSync(root, alias, "dir");
    const source = discoverStudioProject(alias);
    expect(source.root).toBe(root);
    expect(source.bridges).toHaveLength(1);
    const bridge = source.bridges![0]!;
    expect(bridge.argv).toHaveLength(2);
    expect(bridge.argv[0]).toBe("node");
    expect(path.isAbsolute(bridge.argv[1]!)).toBe(true);
    expect(bridge.argv[1]).toMatch(/[/\\]node_runtime[/\\]runtime\.mjs$/);
    expect(bridge.argv[1]!.startsWith(`${root}${path.sep}`)).toBe(false);
    expect(bridge).toMatchObject({ id: "node-discovery", module: "omega:node-discovery", cwd: root, env: [] });
    expect(scans.runtimeRoots).toHaveLength(1);
    const relative = path.relative(scans.runtimeRoots[0]!, bridge.argv[1]!);
    expect(relative).toMatch(/^(?:packages[/\\]studio-adapter-bridge|@omega[/\\]studio-adapter-bridge|node_modules[/\\]@omega[/\\]studio-adapter-bridge)[/\\](?:dist[/\\])?node_runtime[/\\]runtime\.mjs$/);
    expect(existsSync(path.join(root, "executed"))).toBe(false);
  });

  it("refuses project package shadows when the trusted installed runtime is missing", () => {
    const root = project();
    node(root);
    shadowRuntime(root);
    scans.runtimeRoot = project();
    // Resolve the guarded export before the throwing assertion: missing behavior must be an assertion failure.
    nodeMarker();
    const discover = (foreignSources as unknown as { discoverNodeBridge?: (location: string) => BridgeSource | undefined }).discoverNodeBridge;
    expect(discover).toBeTypeOf("function");
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    expect(() => discover!(root)).toThrow(/Node.*runtime.*missing/i);
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(path.join(root, "node_modules", "@omega", "studio-adapter-bridge", "node_runtime", "executed"))).toBe(false);
    expect(existsSync(path.join(root, "omega.studio.json"))).toBe(false);
  });

  it("rejects an installed runtime symlink that escapes its trusted root", () => {
    const root = project();
    node(root);
    const original = discoverNode(root);
    expect(original).toBeDefined();
    expect(scans.runtimeRoots).toHaveLength(1);
    const relative = path.relative(scans.runtimeRoots[0]!, original!.argv[1]!);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(relative.startsWith("..")).toBe(false);
    const trusted = project();
    const outside = project();
    node(outside, "runtime.mjs");
    const candidate = path.join(trusted, relative);
    mkdirSync(path.dirname(candidate), { recursive: true });
    symlinkSync(path.join(outside, "runtime.mjs"), candidate);
    scans.runtimeRoot = trusted;
    expect(() => discoverNode(root)).toThrow(/Node.*runtime.*missing/i);
    expect(existsSync(path.join(outside, "executed"))).toBe(false);
  });

  it("rejects directories in place of the trusted runtime file", () => {
    const root = project();
    node(root);
    const original = discoverNode(root);
    expect(original).toBeDefined();
    expect(scans.runtimeRoots).toHaveLength(1);
    const relative = path.relative(scans.runtimeRoots[0]!, original!.argv[1]!);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(relative.startsWith("..")).toBe(false);
    const trusted = project();
    mkdirSync(path.join(trusted, relative), { recursive: true });
    scans.runtimeRoot = trusted;
    expect(() => discoverNode(root)).toThrow(/Node.*runtime.*missing/i);
  });

  it("discovers nested modules without requiring Python identifiers or SDK-specific contents", () => {
    const root = project();
    const directory = path.join(root, "src", "my-agents");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "ordinary-module.ts"), "export const unrelated = 1;\n");
    expect(discoverNode(root)).toMatchObject({ cwd: root, env: [] });
    expect(discoverStudioProject(root)).toMatchObject({ source: "fallback", declarations: [], bridges: [{ id: "node-discovery" }] });
  });

  it("keeps empty and noncandidate folders empty without resolving a runtime", () => {
    const root = project();
    expect(discoverNode(root)).toBeUndefined();
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    writeFileSync(path.join(root, "notes.txt"), "No executable candidate.");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", main: "absent.mjs" }));
    expect(discoverNode(root)).toBeUndefined();
    expect(discoverStudioProject(root)).toMatchObject({ source: "fallback", declarations: [] });
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    expect(scans.runtimeRoots).toEqual([]);
  });

  it.each(excludedFiles)("ignores noncandidate file %s", (name) => {
    const root = project();
    node(root, name);
    expect(discoverNode(root)).toBeUndefined();
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    expect(scans.runtimeRoots).toEqual([]);
  });

  it.each(excludedDirectories)("does not descend into %s", (name) => {
    const root = project();
    const directory = path.join(root, "src", name);
    mkdirSync(directory, { recursive: true });
    node(directory);
    expect(discoverNode(root)).toBeUndefined();
    expect(scans.visited).not.toContain(directory);
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    expect(scans.runtimeRoots).toEqual([]);
  });

  it("ignores symlink candidate files and directories", () => {
    const root = project();
    const outside = project();
    node(outside);
    symlinkSync(path.join(outside, "agent.mjs"), path.join(root, "agent.mjs"));
    symlinkSync(outside, path.join(root, "linked"), "dir");
    expect(discoverNode(root)).toBeUndefined();
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    expect(scans.visited).not.toContain(path.join(root, "linked"));
  });

  it.each(["omega.workflow.json", "omega.agent.json"])("preserves %s init precedence over Node candidates", (filename) => {
    const root = project();
    node(root);
    writeFileSync(path.join(root, filename), "{}");
    const source = discoverStudioProject(root);
    expect(source).toMatchObject({ source: "fallback", declarations: [{ type: "json", module: filename }] });
    expect(source.bridges ?? []).toEqual([]);
    expect(scans.runtimeRoots).toEqual([]);
  });

  it("preserves explicit empty-manifest precedence for directory and file locations", () => {
    const root = project();
    node(root);
    writeFileSync(path.join(root, "omega.agent.json"), "{}");
    const manifest = path.join(root, "omega.studio.json");
    writeFileSync(manifest, JSON.stringify({ entries: [] }));
    for (const location of [root, manifest]) {
      const source = discoverStudioProject(location);
      expect(source).toMatchObject({ source: "manifest", declarations: [] });
      expect(source.bridges ?? []).toEqual([]);
    }
    expect(scans.runtimeRoots).toEqual([]);
  });

  it("leaves langgraph.json to its own graph selection rather than automatically activating Node", () => {
    const root = project();
    node(root);
    const config = path.join(root, "langgraph.json");
    const text = JSON.stringify({ graphs: { agent: "./agent.mjs:graph" } });
    writeFileSync(config, text);
    expect(discoverNode(root)).toBeUndefined();
    expect(discoverStudioProject(root).bridges).toMatchObject([{ id: "agent", module: "./langgraph.json", argv: [expect.any(String), expect.any(String), "--langgraph", "agent", "./agent.mjs", "graph"] }]);
    expect(readFileSync(config, "utf8")).toBe(text);
    expect(existsSync(path.join(root, "omega.studio.json"))).toBe(false);
  });

  it("keeps Python first in mixed projects; an explicit manifest is needed to select Node instead", () => {
    const root = project();
    node(root);
    writeFileSync(path.join(root, "agent.py"), "raise RuntimeError('not imported')\n");
    const source = discoverStudioProject(root);
    expect(source.bridges).toHaveLength(1);
    expect(source.bridges![0]).toMatchObject({ id: "python-discovery", module: "omega:python-discovery" });
    expect(nodeMarker()(source.bridges![0]!)).toBe(false);
    // Automatic discovery does not combine languages; keep the existing Python selection unchanged.
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: ["node", "explicit.mjs"], env: [] } }));
    expect(discoverStudioProject(root)).toMatchObject({ source: "manifest", bridges: [{ module: "./omega.studio.json#bridge", argv: ["node", "explicit.mjs"] }] });
  });

  it("falls back to Node when Python has only excluded candidates", () => {
    const root = project();
    node(root);
    writeFileSync(path.join(root, "test_agent.py"), "raise RuntimeError('not imported')\n");
    const source = discoverStudioProject(root);
    expect(source.bridges).toHaveLength(1);
    expect(source.bridges![0]).toMatchObject({ id: "node-discovery", module: "omega:node-discovery" });
  });

  it.each(["EACCES", "EPERM", "ENOENT"])("skips descendant %s and still discovers a valid Node sibling", (code) => {
    const root = project();
    const archive = path.join(root, "archive");
    mkdirSync(archive);
    scans.failures.set(archive, Object.assign(new Error("synthetic descendant scan failure"), { code }));
    expect(discoverNode(root)).toBeUndefined();
    expect(discoverStudioProject(root)).toMatchObject({ source: "fallback", declarations: [] });
    expect(discoverStudioProject(root).bridges ?? []).toEqual([]);
    expect(scans.visited).toContain(archive);
    const working = path.join(root, "working");
    mkdirSync(working);
    node(working);
    expect(discoverNode(root)).toMatchObject({ id: "node-discovery" });
    expect(discoverStudioProject(root).bridges).toHaveLength(1);
    expect(existsSync(path.join(root, "omega.studio.json"))).toBe(false);
  });

  it.each(["EACCES", "EPERM", "ENOENT"])("propagates root %s scan errors", (code) => {
    const root = project();
    // Check the new export outside the throwing assertion to avoid passing on a guard failure.
    discoverNode(root);
    const failure = Object.assign(new Error("synthetic root scan failure"), { code });
    scans.failures.set(root, failure);
    expect(() => discoverNode(root)).toThrow(failure);
    expect(() => discoverStudioProject(root)).toThrow(failure);
  });

  it.each(["EIO", "programming"])("propagates descendant %s errors", (kind) => {
    const root = project();
    discoverNode(root);
    const directory = path.join(root, "archive");
    mkdirSync(directory);
    const failure = kind === "EIO" ? Object.assign(new Error("synthetic I/O failure"), { code: "EIO" }) : new TypeError("synthetic programming error");
    scans.failures.set(directory, failure);
    expect(() => discoverNode(root)).toThrow(failure);
    expect(() => discoverStudioProject(root)).toThrow(failure);
  });

  it("does not let explicit project JSON forge the automatic Node marker", () => {
    const root = project();
    node(root);
    const automatic = discoverNode(root);
    expect(automatic).toBeDefined();
    const isAutomatic = nodeMarker();
    expect(isAutomatic(automatic!)).toBe(true);
    const manifest = path.join(root, "omega.studio.json");
    writeFileSync(manifest, JSON.stringify({ entries: [], bridge: { command: automatic!.argv, module: automatic!.module, id: automatic!.id, env: [] } }));
    expect(() => discoverStudioProject(root)).toThrow("bridge has unknown field module");
    writeFileSync(manifest, JSON.stringify({ entries: [], bridge: { command: automatic!.argv, env: [] } }));
    const explicit = discoverStudioProject(root).bridges![0]!;
    expect(explicit.module).toBe("./omega.studio.json#bridge");
    expect(isAutomatic(explicit)).toBe(false);
    expect(explicit.argv).toEqual(automatic!.argv);
  });
});
