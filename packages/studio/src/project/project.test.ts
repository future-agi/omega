// Finding and loading a project from real files: manifest entries, fallbacks, per-entry load errors and
// manifest env. The modules are small .mjs files written to a temp directory; nothing runs a model.
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "./entry-loader.js";
import { parseDotenv } from "./env.js";
import { discoverStudioProject, NO_ENTRIES_MESSAGE, workflowModuleSource } from "./manifest.js";

const dirs: string[] = [];
// The test runner rewrites `import()` in source it transforms, so these tests load entry modules with Node's
// own loader (require of ES modules); the built CLI's tests and the e2e cover the default `import()`.
const nodeRequire = createRequire(import.meta.url);
const importModule = async (url: string) => nodeRequire(fileURLToPath(url)) as Record<string, unknown>;
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function project(files: Record<string, string>): Promise<string> {
  // The real path: the loader names files relative to the project, and macOS's tmpdir is a symlink.
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-studio-project-")));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content, "utf8");
  }
  return dir;
}

const graph = (id: string) =>
  `export const workflow = { id: '${id}', name: '${id}', nodes: [{ id: 'input', kind: 'input' }, { id: 'final', kind: 'output' }], ` +
  "edges: [{ id: 'e', source: 'input', target: 'final' }] };\n";
const agentSpec = { id: "helper", name: "Helper", model: "echo", instructions: "Help.", tools: [] };
const declare = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "workflow", module: `./${id}.mjs`, export: "workflow", ...extra });

describe("Studio project loading", () => {
  it("loads every entry and gives each failure its own named error", async () => {
    const dir = await project({
      "good.mjs": graph("good"),
      "agent.mjs": `export const helper = ${JSON.stringify(agentSpec)};\n`,
      "nodeps.mjs": "import '@omega-fixture/not-installed';\nexport const workflow = {};\n",
      "badpath.mjs": "import './missing-helper.mjs';\nexport const workflow = {};\n",
      "throws.mjs": "throw new TypeError('boom at load');\n",
      "invalid.mjs": "export const workflow = { id: 'x', name: 'X', nodes: [{ id: 'a', kind: 'input' }], " +
        "edges: [{ id: 'e', source: 'a', target: 'nope' }] };\n",
      "omega.studio.json": JSON.stringify({ name: "demo", entries: [
        declare("good", { label: "Good one", inputSchema: { type: "object" } }),
        { id: "helper", kind: "agent", module: "./agent.mjs", export: "helper" },
        declare("nodeps"), declare("badpath"), declare("throws"), declare("invalid"),
        declare("absent"), declare("noexport", { module: "./good.mjs", export: "missing" }),
        declare("mismatch", { kind: "agent", module: "./good.mjs" }), declare("tree", { kind: "tree", module: "./good.mjs" }),
        declare("chart", { kind: "chart", module: "./good.mjs" }),
        { id: "malformed", kind: "workflow", module: "", export: "workflow" }
      ] })
    });
    const { project: loaded } = await loadStudioProject(discoverStudioProject(dir), { importModule });
    const summary = Object.fromEntries(loaded.entries.map((entry) => [entry.id, entry.loadError?.code ?? "ready"]));
    expect(summary).toEqual({
      good: "ready", helper: "ready", nodeps: "missing_dependency", badpath: "module_failed", throws: "module_failed", invalid: "invalid_graph",
      absent: "module_not_found", noexport: "export_not_found", mismatch: "kind_mismatch", tree: "kind_mismatch", chart: "unsupported_kind",
      malformed: "invalid_entry"
    });
    const byId = new Map(loaded.entries.map((entry) => [entry.id, entry]));
    expect(byId.get("good")).toMatchObject({ label: "Good one", inputSchema: { type: "object" }, source: { module: "./good.mjs", export: "workflow" } });
    expect(byId.get("good")!.body!.fixture).toBeDefined();
    expect(byId.get("helper")!.body!.fixture).toBeUndefined();
    expect(byId.get("nodeps")!.loadError).toEqual({
      code: "missing_dependency",
      message: 'Entry "nodeps" needs the package "@omega-fixture/not-installed", which is not installed in this project (imported from ./nodeps.mjs).',
      hint: "Install it (for example `pnpm add @omega-fixture/not-installed` or `npm install @omega-fixture/not-installed`), then restart omega dev."
    });
    expect(byId.get("badpath")!.loadError!.message).toContain("imports ./missing-helper.mjs, which does not exist");
    expect(byId.get("throws")!.loadError!.message).toMatch(/^Entry "throws": importing \.\/throws\.mjs failed: TypeError(?: \(\.\/throws\.mjs:1\))?$/);
    expect(byId.get("throws")!.loadError!.hint).toContain("run `node ./throws.mjs`");
    expect(byId.get("noexport")!.loadError!.hint).toBe("It exports `workflow`.");
    expect(byId.get("mismatch")!.loadError!.message).toBe('Entry "mismatch" is declared as a agent, but ./good.mjs#workflow is a workflow.');
    expect(loaded).toMatchObject({ name: "demo", source: "manifest", root: dir });
  });

  it("falls back to omega.workflow.json and omega.agent.json, and says what to add when there is nothing", async () => {
    const dir = await project({
      "omega.workflow.json": JSON.stringify({ id: "wf", name: "Workflow", nodes: [{ id: "input", kind: "input" }], edges: [] }),
      "omega.agent.json": JSON.stringify(agentSpec)
    });
    const { project: loaded } = await loadStudioProject(discoverStudioProject(dir), { importModule });
    expect(loaded.source).toBe("fallback");
    expect(loaded.entries.map((entry) => [entry.id, entry.kind, entry.source.module, entry.loadError?.code ?? "ready"])).toEqual([
      ["workflow", "workflow", "omega.workflow.json", "ready"], ["agent", "agent", "omega.agent.json", "ready"]
    ]);
    // A folder with neither is an empty project (omega dev works in any folder); Home then says what to add.
    const empty = await project({ "README.md": "nothing here" });
    const none = discoverStudioProject(empty);
    expect([none.source, none.name, none.declarations]).toEqual(["fallback", path.basename(empty), []]);
    expect((await loadStudioProject(none, { importModule })).project.entries).toEqual([]);
    expect(NO_ENTRIES_MESSAGE).toContain("omega.studio.json");
  });

  it.each(["constructor", "toString", "__proto__"])("ROW28-R04 public loader stages %s as an own string and preserves own shell precedence", async (name) => {
    const dir = await project({ "omega.studio.json": JSON.stringify({ entries: [] }) });
    const source = { ...discoverStudioProject(dir), langgraphEnv: { [name]: "inline-value" } };
    for (const shell of [undefined, "shell-value"]) {
      const env: NodeJS.ProcessEnv = shell === undefined ? {} : { [name]: shell };
      const prototype = Object.getPrototypeOf(env);
      const loaded = await loadStudioProject(source, { env, beforeImport: (values) => {
        // Staged for the agent process, never written to this environment: only the shell's own value is there.
        expect(Object.hasOwn(env, name)).toBe(shell !== undefined);
        if (shell !== undefined) expect(env[name]).toBe(shell);
        expect(values.every((value) => typeof value === "string")).toBe(true);
        expect(values).toEqual(shell === undefined ? ["inline-value"] : ["inline-value", shell]);
      } });
      expect(loaded.project.secretValues.every((value) => typeof value === "string")).toBe(true);
      expect(Object.getPrototypeOf(env)).toBe(prototype);
    }
  });

  it("applies manifest env before any module loads, keeps the shell's value, and refuses a conflicting entry", async () => {
    const dir = await project({
      "reads.mjs": `export const seen = process.env.STUDIO_TEST_A;\n${graph("reads")}`,
      "other.mjs": graph("other"),
      ".env.project": "# comment\nexport STUDIO_TEST_A=\"from-project-file\"\nSTUDIO_TEST_SHELL=from-manifest\n",
      "omega.studio.json": JSON.stringify({ env: ".env.project", entries: [
        declare("reads"),
        declare("same", { module: "./other.mjs", env: { STUDIO_TEST_A: "from-project-file" } }),
        declare("conflict", { module: "./other.mjs", env: { STUDIO_TEST_A: "something-else" } }),
        declare("nofile", { module: "./other.mjs", env: ".env.missing" })
      ] })
    });
    const env: NodeJS.ProcessEnv = { STUDIO_TEST_SHELL: "from-shell" };
    const { project: loaded } = await loadStudioProject(discoverStudioProject(dir), { env, importModule });
    expect(env).toEqual({ STUDIO_TEST_SHELL: "from-shell", STUDIO_TEST_A: "from-project-file" });
    expect(loaded.entries.map((entry) => entry.loadError?.code ?? "ready")).toEqual(["ready", "ready", "env_conflict", "env_unreadable"]);
    expect(loaded.entries[2]!.loadError!.message).toContain("STUDIO_TEST_A, which The project env already set");
    // An unreadable env file is named as the manifest declares it; no value is (the manifest comment says so).
    expect(loaded.entries[3]!.loadError!.message).toBe("omega.studio.json env file .env.missing does not exist.");
    expect(JSON.stringify(loaded.entries.map((entry) => entry.loadError))).not.toMatch(/from-project-file|from-manifest|something-else/);
    expect([...loaded.secretValues].sort()).toStrictEqual(["from-manifest", "from-project-file", "from-shell", "something-else"]);
  });

  it("names every env value (an entry's too) to beforeImport before any entry module is imported; a throw there imports nothing", async () => {
    const dir = await project({
      "a.mjs": graph("a"),
      "omega.studio.json": JSON.stringify({ env: { STUDIO_TEST_P: "project-value-1" }, entries: [declare("a", { env: { STUDIO_TEST_E: "entry-value-1" } })] })
    });
    const order: string[] = [];
    const counted = async (url: string) => { order.push("import"); return importModule(url); };
    await loadStudioProject(discoverStudioProject(dir), {
      env: {}, importModule: counted, beforeImport: (values) => { order.push(`values ${[...values].sort().join(" ")}`); }
    });
    expect(order).toEqual(["values entry-value-1 project-value-1", "import"]);
    order.length = 0;
    await expect(loadStudioProject(discoverStudioProject(dir), {
      env: {}, importModule: counted, beforeImport: () => { throw new Error("the parent did not take the values"); }
    })).rejects.toThrow("the parent did not take the values");
    expect(order).toEqual([]);
  });

  it("a manifest that is not valid JSON is named without the excerpt JSON.parse quotes (it may hold an env value)", async () => {
    const invalidEnvValue = ["sk", "unquoted", "1234567890"].join("-");
    const dir = await project({ "omega.studio.json": `{ "env": { "STUDIO_TEST_KEY": ${invalidEnvValue} }, "entries": [] }` });
    expect(() => discoverStudioProject(dir)).toThrow(/^\.\/omega\.studio\.json is not valid JSON: JSON Unexpected character at line 1 column 31$/);
  });

  it("--workflow is a one-entry project named after its workflow", async () => {
    const dir = await project({ "flow.mjs": graph("my-flow") });
    const { project: loaded } = await loadStudioProject(workflowModuleSource("flow.mjs", dir), { importModule });
    expect(loaded.entries.map((entry) => [entry.id, entry.source.module, entry.source.export])).toEqual([["my-flow", "./flow.mjs", "workflow"]]);
  });

  it("gives source-checkout guidance when @future-agi/omega-core is missing in a project", async () => {
    const dir = await project({
      "support.mjs": 'import "@future-agi/omega-core";\nexport const agent = {};\n',
      "omega.studio.json": JSON.stringify({ entries: [{ id: "support", kind: "agent", module: "./support.mjs", export: "agent" }] })
    });
    const { project: loaded } = await loadStudioProject(discoverStudioProject(dir), { importModule });
    expect(loaded.entries[0]?.loadError).toMatchObject({
      code: "missing_dependency",
      message: 'Entry "support" needs the package "@future-agi/omega-core", which is not installed in this project (imported from ./support.mjs).'
    });
    expect(loaded.entries[0]?.loadError?.hint).toContain("pnpm add @future-agi/omega-core");
    expect(loaded.entries[0]?.loadError?.hint).toContain("omega init");
    expect(loaded.entries[0]?.loadError?.hint).toContain("@omega/core");
    expect(loaded.entries[0]?.loadError?.hint).toContain("then restart omega dev.");
  });

  it("parses dotenv files the usual way", () => {
    expect(parseDotenv("A=1\n# c\nexport B='two words'\nC=\"line\\nnext\"\nD=bare # trailing\nnot a line\n")).toEqual({
      A: "1", B: "two words", C: "line\nnext", D: "bare"
    });
  });
});
