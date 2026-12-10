// The worker's private loader with omega.studio.json's `bridge` key: it starts the agent process (no shell, a working
// directory inside the project, variables by name), reads describe, and lists each described agent as an entry after
// the declared ones; one the process could not load keeps its own load error; a process that never describes is one
// load error under the bridge's id; an id another entry has refuses the bridge. Nothing is imported into the worker:
// the stand-in importer below refuses every import. Only the bootstrap plumbing is a stand-in, as in
// init-model-providers.test.ts; the agent process is a real one (studio-adapter-bridge/test/fake-bridge.mjs).
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverStudioProject } from "../project/manifest.js";
import { createProtectedProjectLoader } from "./protected-project-loader.js";

const seam = vi.hoisted(() => ({ importModule: vi.fn(async () => { throw new Error("A bridge entry must never import a module into the worker"); }) }));

vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({
    assertLive: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }),
    ticketRequest: () => "bridge-loader-test"
  }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: seam.importModule })
}));

const FAKE = fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const roots: string[] = [];
beforeEach(() => { seam.importModule.mockClear(); vi.stubEnv("OMEGA_DEPLOY_NAME", ""); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function load(bridge: Record<string, unknown>, entries: unknown[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-loader-"));
  roots.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "bridged", entries, bridge }));
  const loader = createProtectedProjectLoader({} as never);
  const loaded = await loader.load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined });
  return { root, project: loaded.project };
}

const described = [
  { id: "triage", label: "Triage", state: "replay", inputSchema: { type: "string" } },
  { id: "broken", loadError: { code: "missing_dependency", message: "ModuleNotFoundError: No module named 'missing_pkg'" } }
];

describe("a project with a bridge", () => {
  it("reads the bridge from omega.studio.json without starting anything", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-source-"));
    roots.push(root);
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: ["python3", "-I", "server.py"], env: ["ANTHROPIC_API_KEY"] } }));
    const source = discoverStudioProject(root);
    expect(source.declarations).toEqual([]);
    expect(source.bridges).toEqual([{ id: "bridge", module: "./omega.studio.json#bridge", argv: ["python3", "-I", "server.py"], cwd: root, env: ["ANTHROPIC_API_KEY"] }]);
  });

  it("PYTHON-CHILD-ENV-FILTERED: a launcher child reads declared and passed names from the boot environment, not from values project code wrote to the live env afterwards", async () => {
    process.env["FAKE_LISTED"] = "late-live-write";
    const launchPath = process.env["PATH"];
    process.env["PATH"] = "/late-live-write";
    try {
      const { root } = await load({ command: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(described)], env: ["FAKE_LISTED"] });
      const seen = JSON.parse(await readFile(path.join(root, ".omega", "bridge", "process", "env.json"), "utf8")) as { names: string[]; listed: string | null };
      expect(seen.listed, "a declared name written to the live env after boot never reaches the child").toBeNull();
      expect(seen.names).toContain("PATH");
    } finally {
      delete process.env["FAKE_LISTED"];
      if (launchPath === undefined) delete process.env["PATH"]; else process.env["PATH"] = launchPath;
    }
  });

  it("lists each described agent as an entry, the one that did not load with its own error", async () => {
    const { project } = await load({ command: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(described)] });
    expect(project.entries.map((entry) => [entry.id, entry.kind, entry.loadError?.code ?? null])).toEqual([
      ["triage", "bridge", null], ["broken", "bridge", "missing_dependency"]
    ]);
    const triage = project.entries[0]!;
    expect(triage).toMatchObject({ label: "Triage", source: { module: "./omega.studio.json#bridge", export: "triage" }, inputSchema: { type: "string" } });
    expect(triage.body?.fixture).toBeDefined();
    expect(triage.body?.workflow?.metadata).toMatchObject({ studioAdapter: "bridge" });
    expect(project.entries[1]!.loadError!.message).toBe("ModuleNotFoundError: No module named 'missing_pkg'");
    expect(project.entries[1]!.body).toBeUndefined();
    expect(seam.importModule).not.toHaveBeenCalled();
  });

  it("is one load error under the bridge's id when its process exits before it describes anything", async () => {
    const { project } = await load({ command: [process.execPath, FAKE, "--mode", "exit"] });
    expect(project.entries).toHaveLength(1);
    expect(project.entries[0]).toMatchObject({ id: "bridge", kind: "bridge", source: { module: "./omega.studio.json#bridge", export: null } });
    expect(project.entries[0]!.loadError!.message).toContain("exited with code 1 before it answered. Last line: PermissionError");
  });

  it("refuses the bridge when its process describes an id the manifest already declares", async () => {
    const declared = [{ id: "triage", kind: "workflow", module: "./missing.ts", export: "workflow" }];
    const { project } = await load({ command: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(described)] }, declared);
    expect(project.entries.map((entry) => entry.id)).toEqual(["triage", "bridge"]);
    expect(project.entries[1]!.loadError).toMatchObject({ code: "invalid_entry", hint: "Give one of them another id." });
    expect(project.entries[1]!.loadError!.message).toContain("describes entry \"triage\", which omega.studio.json already declares");
  });

  it("starts nothing for a working directory outside the project", async () => {
    const { project } = await load({ command: [process.execPath, FAKE], cwd: "../" });
    expect(project.entries).toHaveLength(1);
    expect(project.entries[0]!.loadError!.message).toContain("outside the project");
  });
});


// Display metadata proof uses the real fake-agent subprocess above and stand-in private bootstrap, not a provider.
function displayMetadata(value: object): object {
  return Object.fromEntries(["framework", "state", "requiredEnv", "optionalEnv"].filter((key) => Object.hasOwn(value, key))
    .map((key) => [key, (value as Record<string, unknown>)[key]]));
}

describe("bridge describe display metadata", () => {
  it("preserves validated display metadata on a ready described entry", async () => {
    const secret = "bridge-display-env-value-never-projected-0042";
    vi.stubEnv("DISPLAY_REQUIRED", secret);
    vi.stubEnv("DISPLAY_OPTIONAL", secret);
    const display = { framework: "example-framework", state: "save", requiredEnv: ["DISPLAY_REQUIRED"], optionalEnv: ["DISPLAY_OPTIONAL"] };
    const { project } = await load({ command: [process.execPath, FAKE, "--mode", "serve", "--entries",
      JSON.stringify([{ id: "ready", ...display, unknownDisplay: "not-allowed" }])] });
    expect(displayMetadata(project.entries[0]!)).toEqual(display);
    expect(project.entries[0]!.body?.fixture).toBeDefined();
    expect(project.entries[0]).not.toHaveProperty("unknownDisplay");
    expect(JSON.stringify(project.entries[0])).not.toContain(secret);
  });

  it("carries what the process says about itself: pauses, streams and runtime", async () => {
    const { project } = await load({ command: [process.execPath, FAKE, "--mode", "serve", "--entries",
      JSON.stringify([{ id: "asks", state: "native", streams: ["message", "update"], interrupts: true }, { id: "quiet", state: "replay" }])] });
    expect(project.entries[0]).toMatchObject({ interrupts: true, streams: ["message", "update"], runtime: { language: "node", version: process.versions.node } });
    expect(project.entries[1]).toMatchObject({ interrupts: false, streams: [], runtime: { language: "node", version: process.versions.node } });
  });

  it("preserves validated display metadata on a described load-error entry", async () => {
    const display = { framework: "example-framework", state: "native", requiredEnv: ["DISPLAY_REQUIRED"], optionalEnv: [] };
    const { project } = await load({ command: [process.execPath, FAKE, "--mode", "serve", "--entries",
      JSON.stringify([{ id: "broken", ...display, loadError: { code: "missing_dependency", message: "Missing package" } }])] });
    expect(displayMetadata(project.entries[0]!)).toEqual(display);
    expect(project.entries[0]!.body).toBeUndefined();
    expect(project.entries[0]!.loadError).toMatchObject({ code: "missing_dependency", message: "Missing package" });
  });

  it("preserves null and empty arrays without inventing optional env metadata", async () => {
    const { project } = await load({ command: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify([
      { id: "empty", framework: null, state: "replay", requiredEnv: [], optionalEnv: [] },
      { id: "absent-optional", framework: null, state: "save", requiredEnv: [] }
    ])] });
    expect(displayMetadata(project.entries[0]!)).toEqual({ framework: null, state: "replay", requiredEnv: [], optionalEnv: [] });
    expect(displayMetadata(project.entries[1]!)).toEqual({ framework: null, state: "save", requiredEnv: [] });
    expect(project.entries[1]).not.toHaveProperty("optionalEnv");
  });

  it("does not synthesize metadata for a process that never described", async () => {
    const { project } = await load({ command: [process.execPath, FAKE, "--mode", "exit"] });
    expect(project.entries).toHaveLength(1);
    expect(project.entries[0]!.loadError).toBeDefined();
    expect(displayMetadata(project.entries[0]!)).toEqual({});
  });
});
