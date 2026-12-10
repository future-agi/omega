// A project's env (a map, a dotenv file, or a langgraph.json env) cannot set a host-configuration or loader-influencing name where the
// worker applies it. The refusal names the key, echoes no value, and writes nothing to the target environment.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readManifestEnv, StudioEnvironment } from "./env.js";
import { discoverStudioProject } from "./manifest.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const project = (): string => { const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-env-reserved-"))); roots.push(root); return root; };

const OMEGA_NAMES = ["OMEGA_BRIDGE_POSTGRES_PYTHON", "OMEGA_BRIDGE_SERDE_SINGLE_TENANT", "OMEGA_BRIDGE_CHILD_UID", "OMEGA_LAYOUT_H_CHILD_IDENTITY"];
const LOADER_NAMES = ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "GLIBC_TUNABLES"];
const VALUE = "marker-value-0001";
function refusal(action: () => unknown): Error {
  try { action(); } catch (error) { return error as Error; }
  throw new Error("expected a refusal");
}

describe("PROJECT-ENV-OMEGA-REFUSED StudioEnvironment", () => {
  it.each([...OMEGA_NAMES, ...LOADER_NAMES])("apply refuses %s, naming the key, and sets nothing", (name) => {
    const target: NodeJS.ProcessEnv = {};
    const error = refusal(() => new StudioEnvironment(target).apply({ [name]: VALUE, ORDINARY_SETTING: "x" }, "The project env"));
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(VALUE);
    expect(Object.keys(target)).toEqual([]);
  });

  it.each([...OMEGA_NAMES, ...LOADER_NAMES])("stage refuses %s", (name) => {
    const error = refusal(() => new StudioEnvironment({}).stage({ [name]: VALUE }, "LangGraph env"));
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(VALUE);
  });

  it("guard: ordinary names still apply", () => {
    const target: NodeJS.ProcessEnv = {};
    new StudioEnvironment(target).apply({ OPENAI_API_KEY: "k", MY_OMEGA_SETTING: "v" }, "The project env");
    expect(target).toEqual({ OPENAI_API_KEY: "k", MY_OMEGA_SETTING: "v" });
  });

  it.each([...OMEGA_NAMES, ...LOADER_NAMES])("a dotenv file naming %s is refused when its variables are applied", (name) => {
    const root = project();
    writeFileSync(path.join(root, ".env"), `${name}=${VALUE}\nORDINARY_SETTING=x\n`);
    const target: NodeJS.ProcessEnv = {};
    const error = refusal(() => new StudioEnvironment(target).apply(readManifestEnv(".env", root), "The project env"));
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(VALUE);
    expect(Object.keys(target)).toEqual([]);
  });
});

describe("PROJECT-ENV-OMEGA-REFUSED langgraph.json env", () => {
  const langGraph = (env: unknown, files: Record<string, string> = {}): string => {
    const root = project();
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:graph" }, env }));
    writeFileSync(path.join(root, "graph.py"), "raise RuntimeError('discovery must not import')\n");
    for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); writeFileSync(path.join(root, name), text); }
    return root;
  };
  it.each([...OMEGA_NAMES, "PYTHONPATH", "GLIBC_TUNABLES"])("an inline map naming %s is refused, naming the key and no value", (name) => {
    const error = refusal(() => discoverStudioProject(langGraph({ [name]: VALUE })));
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(VALUE);
  });
  it.each([...OMEGA_NAMES, "PYTHONPATH", "GLIBC_TUNABLES"])("a dotenv file naming %s is refused, naming the key and no value", (name) => {
    const error = refusal(() => discoverStudioProject(langGraph(".env", { ".env": `${name}=${VALUE}\n` })));
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(VALUE);
  });
});
