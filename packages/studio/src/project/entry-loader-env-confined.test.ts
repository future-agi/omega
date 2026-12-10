// A manifest env file read by loadStudioProject (the project's env and each entry's env) stays inside the project: a path that
// leaves the root through `..` or a symbolic link, or a file over the size cap, is refused before any value is applied, and
// the refusal names the file and no value.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "./entry-loader.js";
import { discoverStudioProject } from "./manifest.js";
import { LANGGRAPH_DOTENV_MAX_BYTES } from "./langgraph-dotenv.js";

const nodeRequire = createRequire(import.meta.url);
const importModule = async (url: string) => nodeRequire(fileURLToPath(url)) as Record<string, unknown>;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const SECRET = "outside-secret-value-0001";
const graph = "export const workflow = { id: 'a', name: 'a', nodes: [{ id: 'input', kind: 'input' }, { id: 'final', kind: 'output' }], edges: [{ id: 'e', source: 'input', target: 'final' }] };\n";

/** A project root with a sibling file outside it that holds a marker value. */
function layout(manifest: Record<string, unknown>, files: Record<string, string> = {}): { root: string; outside: string } {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-entry-env-")));
  roots.push(parent);
  const root = path.join(parent, "project");
  mkdirSync(root);
  const outside = path.join(parent, "outside.env");
  writeFileSync(outside, `ESCAPED_NAME=${SECRET}\n`);
  writeFileSync(path.join(root, "a.mjs"), graph);
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(root, name), content);
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify(manifest));
  return { root, outside };
}
const entry = (extra: Record<string, unknown> = {}) => ({ id: "a", kind: "workflow", module: "./a.mjs", export: "workflow", ...extra });

describe("ENTRY-LOADER-MANIFEST-ENV-CONFINED loadStudioProject", () => {
  it("refuses a project env file that leaves the root through `..`, and applies none of its names", async () => {
    const { root } = layout({ env: "../outside.env", entries: [entry()] });
    const env: NodeJS.ProcessEnv = {};
    await expect(loadStudioProject(discoverStudioProject(root), { env, importModule })).rejects.toThrow(/must stay inside the project/);
    expect(Object.hasOwn(env, "ESCAPED_NAME")).toBe(false);
  });

  it("refuses a project env file that is a symbolic link to a file outside the root", async () => {
    const { root, outside } = layout({ env: ".env", entries: [entry()] });
    symlinkSync(outside, path.join(root, ".env"));
    const env: NodeJS.ProcessEnv = {};
    const error = await loadStudioProject(discoverStudioProject(root), { env, importModule }).then(() => undefined, (caught: Error) => caught);
    expect(error?.message).toMatch(/without symbolic links/);
    expect(error?.message).not.toContain(SECRET);
    expect(Object.hasOwn(env, "ESCAPED_NAME")).toBe(false);
  });

  it("refuses an entry env file that leaves the root through `..` or a symbolic link, naming it on that entry only", async () => {
    const { root, outside } = layout({ entries: [entry({ env: "../outside.env" }), entry({ id: "b", env: ".env.link" })] });
    writeFileSync(path.join(root, "b.mjs"), graph.replace("'a'", "'b'").replace("'a'", "'b'"));
    symlinkSync(outside, path.join(root, ".env.link"));
    const env: NodeJS.ProcessEnv = {};
    const { project } = await loadStudioProject(discoverStudioProject(root), { env, importModule });
    expect(project.entries.map((item) => item.loadError?.code)).toEqual(["env_unreadable", "env_unreadable"]);
    expect(project.entries[0]!.loadError!.message).toMatch(/must stay inside the project/);
    expect(project.entries[1]!.loadError!.message).toMatch(/without symbolic links/);
    expect(JSON.stringify(project.entries.map((item) => item.loadError))).not.toContain(SECRET);
    expect(Object.hasOwn(env, "ESCAPED_NAME")).toBe(false);
  });

  it("refuses a project env file over the size cap", async () => {
    const { root } = layout({ env: ".env", entries: [entry()] }, { ".env": `FILLER=${"x".repeat(LANGGRAPH_DOTENV_MAX_BYTES + 1)}\n` });
    await expect(loadStudioProject(discoverStudioProject(root), { env: {}, importModule })).rejects.toThrow(/larger than/);
  });

  it("guard: a regular env file inside the project still applies", async () => {
    const { root } = layout({ env: ".env", entries: [entry({ env: ".env.entry" })] }, { ".env": "PROJECT_NAME_OK=one\n", ".env.entry": "ENTRY_NAME_OK=two\n" });
    const env: NodeJS.ProcessEnv = {};
    const { project } = await loadStudioProject(discoverStudioProject(root), { env, importModule });
    expect(project.entries[0]!.loadError).toBeUndefined();
    expect(env).toMatchObject({ PROJECT_NAME_OK: "one", ENTRY_NAME_OK: "two" });
  });
});
