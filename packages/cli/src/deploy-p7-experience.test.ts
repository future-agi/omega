import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkDeployProject, LocalDeployError } from "@omega/agent-server";
import { readForeignSources } from "@omega/studio";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

// Keep the real checker/readers. Only the Docker deployment is simulated; its
// result deliberately contains no entry descriptions that could satisfy discovery.
const docker = vi.hoisted(() => vi.fn());
vi.mock("@omega/agent-server", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/agent-server")>(),
  deployLocalDocker: docker
}));

const SENTINEL = "synthetic-p7-env-map-value-never-print";
// fi-sec dotenv ruling (a): a root langgraph.json `env` map is sent as plain settings, and stderr names its keys only.
const MAP_NOTICE = "settings from langgraph.json: SYNTHETIC_P7_VALUE";
const IMPORT_USAGE = /\bimport\s+<[^>]*(?:langgraph|source|path|file|json)[^>]*>/iu;
const ownedRestores: Array<() => void> = [];
const environmentKeys = ["HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"] as const;
let root: string;
let home: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), "omega-deploy-p7-"));
  home = path.join(root, "home");
  fs.mkdirSync(home);
  for (const key of environmentKeys) {
    const previous = process.env[key];
    process.env[key] = key === "HOME" ? home : path.join(home, key.toLowerCase());
    ownedRestores.push(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  // A fail-closed network guard, not a simulated server. Restore only our spy.
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("unexpected network"); });
  ownedRestores.push(() => fetch.mockRestore());
  docker.mockReset();
  docker.mockResolvedValue({
    name: "p7-experience", revision: 2, previousRevision: 1,
    url: "http://127.0.0.1:43123", studioUrl: null,
    tokenFile: path.join(home, "token"), container: "p7-experience-r2",
    image: "p7-experience:2", volume: "p7-experience-runs", entries: [],
    bundle: { files: 3, sha256: "a".repeat(64), excluded: [] }
  });
});

/** The deployer's result for a first deploy of the project serving `entry`: its summary names the entry (Entries). */
function firstDeployServing(entry: string): void {
  docker.mockResolvedValue({
    name: "p7-experience", revision: 2, previousRevision: null,
    url: "http://127.0.0.1:43123", studioUrl: null,
    tokenFile: path.join(home, "token"), container: "p7-experience-r2",
    image: "p7-experience:2", volume: "p7-experience-runs", entries: [{ id: entry, status: "ready" }],
    bundle: { files: 3, sha256: "a".repeat(64), excluded: [] }
  });
}

afterEach(() => {
  try { expect(globalThis.fetch).not.toHaveBeenCalled(); }
  finally {
    for (const restore of ownedRestores.splice(0).reverse()) restore();
    docker.mockReset();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: {
    print: (line: string) => { out.push(line); },
    printError: (line: string) => { err.push(line); },
    env: { HOME: home, XDG_STATE_HOME: path.join(home, "xdg_state_home") }
  } };
}

// Pass-through observation only: do not substitute filesystem or metadata results.
function observeFileIo() {
  const reads = vi.spyOn(fs, "readFileSync");
  const writes = vi.spyOn(fs, "writeFileSync");
  syncBuiltinESMExports();
  ownedRestores.push(() => {
    reads.mockRestore();
    writes.mockRestore();
    syncBuiltinESMExports();
  });
  return { reads, writes };
}

function sourceFixture(extraGraphSettings: Record<string, unknown> = {}) {
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const input = path.join(project, "langgraph.json");
  const manifest = path.join(project, "omega.studio.json");
  const marker = path.join(project, "module-executed");
  const envFile = path.join(project, "runtime-env.txt");
  fs.writeFileSync(input, JSON.stringify({
    graphs: { "foreign-js": "./foreign.mjs:graph" },
    env: { SYNTHETIC_P7_VALUE: SENTINEL },
    ...extraGraphSettings
  }));
  fs.writeFileSync(path.join(project, "python-graphs.json"), JSON.stringify({
    graphs: { "foreign-py": "./worker.py:worker_graph" }, env: "runtime-env.txt"
  }));
  // An env-file pointer is metadata, not permission to open it. A directory here
  // also makes an accidental content read fail instead of yielding any value.
  fs.mkdirSync(envFile);
  for (const module of ["native.mjs", "foreign.mjs"]) {
    fs.writeFileSync(path.join(project, module),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'unexpected'); throw new Error('must not execute'); export const workflow = {}; export const graph = {};\n`);
  }
  fs.writeFileSync(path.join(project, "worker.py"),
    `open(${JSON.stringify(marker)}, 'w').write('unexpected')\nraise RuntimeError('must not execute')\n`);
  return { project, input, manifest, marker, envFile };
}

function mixedFixture() {
  const fixture = sourceFixture();
  fs.writeFileSync(fixture.manifest, JSON.stringify({
    name: "p7-experience",
    entries: [{ id: "native-flow", kind: "workflow", module: "./native.mjs", export: "workflow" }],
    foreignSources: [
      { format: "langgraph", path: "./langgraph.json" },
      { format: "langgraph", path: "./python-graphs.json" }
    ]
  }));
  return fixture;
}

function expectImportHelp(text: string) {
  expect(text).toMatch(IMPORT_USAGE);
  expect(text).toMatch(/metadata[- ]only|described only|not[- ]runnable/iu);
}

describe("omega deploy P7 experience", () => {
  it("lists import and its source argument in top-level deploy help", async () => {
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["--help", "--all"], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    // The full page opens with its index (deploy-help-index.test.ts), then the reference unchanged.
    expect(run.out.join("\n").startsWith("omega deploy: the full reference. ")).toBe(true);
    expect(run.out.join("\n").endsWith(`\n${deployHelp()}`)).toBe(true);
    expect(run.out.join("\n")).toMatch(IMPORT_USAGE);
    expect(observed.reads).not.toHaveBeenCalled();
    expect(observed.writes).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
  });

  it("lists import and its source argument in invalid-option usage", async () => {
    const run = capture();
    expect(await deployCommand(["--p7-unknown"], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/unknown/iu);
    expect(run.err.join("\n")).toMatch(IMPORT_USAGE);
    expect(run.out).toEqual([]);
    expect(docker).not.toHaveBeenCalled();
  });

  it.each(["--help", "-h"])("accepts import %s without a source or target and without file I/O", async (flag) => {
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["import", flag], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expectImportHelp(run.out.join("\n"));
    expect(observed.reads).not.toHaveBeenCalled();
    expect(observed.writes).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
  });

  it("accepts import <existing input> --help without reading or changing the input or creating a manifest", async () => {
    const fixture = sourceFixture();
    const before = fs.readFileSync(fixture.input, "utf8");
    const files = fs.readdirSync(fixture.project).sort();
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["import", fixture.input, "--help"], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expectImportHelp(run.out.join("\n"));
    expect(observed.reads).not.toHaveBeenCalled();
    expect(observed.writes).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
    expect(fs.readFileSync(fixture.input, "utf8")).toBe(before);
    expect(fs.existsSync(fixture.manifest)).toBe(false);
    expect(fs.readdirSync(fixture.project).sort()).toEqual(files);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("displays import help even when the supplied source does not exist", async () => {
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["import", path.join(root, "absent.json"), "--help"], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expectImportHelp(run.out.join("\n"));
    expect(observed.reads).not.toHaveBeenCalled();
    expect(observed.writes).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, "omega.studio.json"))).toBe(false);
  });

  it("names the declared runnable native entry of a mixed project in the local deploy's summary, with no Declared native entry line", async () => {
    // Round 11: a local Docker deploy names its entries in its summary (Entries), not in "Declared native entry" lines before it starts;
    // a --control-plane deploy still lists each entry's id, kind and module.
    firstDeployServing("native-flow");
    const fixture = mixedFixture();
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker"], run.io)).toBe(0);
    expect(run.err).toEqual([MAP_NOTICE]);
    expect(docker).toHaveBeenCalledTimes(1);
    expect(docker).toHaveBeenCalledWith(expect.objectContaining({ projectPath: fixture.project }));
    const native = run.out.flatMap((line) => line.split("\n")).filter((line) => line.includes("native-flow"));
    expect(native).toEqual(["  Entries         native-flow ready"]);
    expect(run.out.join("\n")).not.toContain("Declared native entry");
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("describes both foreign graph languages in a mixed project as metadata-only, not runnable", async () => {
    const fixture = mixedFixture();
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker"], run.io)).toBe(0);
    expect(run.err).toEqual([MAP_NOTICE]);
    expect(docker).toHaveBeenCalledTimes(1);
    const said = run.out.join("\n");
    for (const [id, language, location] of [
      ["foreign-js", "node", "./foreign.mjs:graph"],
      ["foreign-py", "python", "./worker.py:worker_graph"]
    ] as const) {
      const row = run.out.flatMap((line) => line.split("\n")).find((line) => line.includes(id)) ?? "";
      expect(row).toContain(language);
      expect(row).toContain(location);
      expect(row.replace(/\bnot(?: yet)?[- ]runnable\b/giu, "")).not.toMatch(/\b(?:runnable|ready|running|live|deployed)\b/iu);
    }
    // Allow either a section heading or per-graph wording, not one prescribed sentence.
    expect(said).toMatch(/(?:foreign|graphs?|described)[^\n]*(?:metadata[- ]only|not[- ]runnable|described only)|(?:metadata[- ]only|not[- ]runnable|described only)[^\n]*(?:foreign|graphs?)/iu);
    expect(said).not.toContain(SENTINEL);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("control: refuses an unsupported imported foreign-only manifest before Docker", async () => {
    const fixture = sourceFixture({ image_distro: "alpine" });
    const imported = capture();
    expect(await deployCommand(["import", fixture.input], imported.io)).toBe(0);
    expect(imported.err).toEqual([]);
    expect(JSON.parse(fs.readFileSync(fixture.manifest, "utf8")).entries).toEqual([]);
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker"], run.io)).toBe(1);
    expect(run.err.join("\n")).toBe("Unsupported LangGraph execution setting: image_distro.");
    expect(docker).not.toHaveBeenCalled();
    const said = [...run.out, ...run.err].join("\n");
    expect(said).not.toMatch(/\bDeployed\b/iu);
    expect(run.out.join("\n").replace(/\b(?:not(?: yet| currently)?[- ]|no )runnable\b/giu, ""))
      .not.toMatch(/\b(?:runnable|ready|running|live|deployed)\b/iu);
    expect(said).not.toContain(SENTINEL);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("control: actual metadata readers and deploy never execute modules, read env files, or disclose env-map values", async () => {
    const fixture = mixedFixture();
    const observed = observeFileIo();
    const metadata = readForeignSources(fixture.manifest);
    expect(metadata.graphs).toEqual([
      { id: "foreign-js", language: "node", module: "./foreign.mjs", export: "graph" },
      { id: "foreign-py", language: "python", module: "./worker.py", export: "worker_graph" }
    ]);
    expect(checkDeployProject(fixture.project).entries).toEqual([
      { id: "native-flow", kind: "workflow", module: "./native.mjs" }
    ]);
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker"], run.io)).toBe(0);
    expect(run.err).toEqual([MAP_NOTICE]); // the map's key, never its value
    expect(docker).toHaveBeenCalledTimes(1);
    expect([...run.out, ...run.err, JSON.stringify(metadata)].join("\n")).not.toContain(SENTINEL);
    expect(observed.reads.mock.calls.some(([file]) => String(file) === fixture.envFile)).toBe(false);
    expect(observed.writes).not.toHaveBeenCalled();
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("control: preserves the failing agent, import error, removal and restored revision in CLI stderr", async () => {
    const fixture = mixedFixture();
    // Synthetic deployer failure tests CLI passthrough only. The unchanged P1
    // local-docker-bridge tests prove the actual removal/restoration state machine.
    const message = "Revision 2 of p7-experience did not start: agent billing did not load (missing_dependency): ModuleNotFoundError: No module named 'missing_pkg'. Revision 2 was removed. Revision 1 is serving again.";
    docker.mockRejectedValueOnce(new LocalDeployError(message));
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker"], run.io)).toBe(1);
    expect(docker).toHaveBeenCalledTimes(1);
    expect(run.err).toEqual([MAP_NOTICE, message]);
    expect(run.out.join("\n")).not.toMatch(/\bDeployed\b/u);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it.each([
    ["native", "missing"], ["native", "malformed"], ["native", "unsupported"],
    ["bridge", "missing"], ["bridge", "malformed"], ["bridge", "unsupported"]
  ] as const)("keeps %s deploy eligibility in human and JSON output when foreign metadata is %s", async (kind, fault) => {
    const fixture = mixedFixture();
    if (kind === "bridge") {
      const manifest = JSON.parse(fs.readFileSync(fixture.manifest, "utf8"));
      fs.writeFileSync(fixture.manifest, JSON.stringify({ ...manifest, entries: [], bridge: { command: ["python3"] } }));
    }
    if (fault === "missing") fs.rmSync(fixture.input);
    else if (fault === "malformed") fs.writeFileSync(fixture.input, "{not valid JSON");
    else fs.writeFileSync(fixture.input, JSON.stringify({ graphs: { "foreign-js": "./foreign.mjs:graph" }, auth: { value: SENTINEL } }));
    const checked = checkDeployProject(fixture.project);
    if (kind === "native") firstDeployServing("native-flow");
    if (kind === "native") expect(checked.entries[0]?.id).toBe("native-flow");
    else expect(checked.bridge).toBe(true);
    const human = capture(), machine = capture();
    const humanCode = await deployCommand(["--project", fixture.project, "--local-docker"], human.io);
    const jsonCode = await deployCommand(["--project", fixture.project, "--local-docker", "--json"], machine.io);
    expect({ humanCode, jsonCode }).toEqual({ humanCode: 0, jsonCode: 0 });
    expect(docker).toHaveBeenCalledTimes(2);
    if (kind === "native") expect(human.out.join("\n")).toContain("native-flow");
    const diagnostic = human.err.join("\n");
    expect(diagnostic).toMatch(/foreign|describ/iu);
    expect(diagnostic.length).toBeLessThanOrEqual(2_000);
    expect(JSON.parse(machine.out.join("\n"))).toMatchObject({ name: "p7-experience", revision: 2 });
    expect([...human.out, ...human.err, ...machine.out, ...machine.err].join("\n")).not.toContain(SENTINEL);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("control: mixed-project --json stdout remains one complete parseable deployment result", async () => {
    const fixture = mixedFixture();
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker", "--json"], run.io)).toBe(0);
    expect(run.err).toEqual([MAP_NOTICE]); // keys only, on stderr: stdout stays one parseable result
    // Parse the ENTIRE stdout, not a selected line that could hide discovery prose.
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({ name: "p7-experience", revision: 2, entries: [] });
    expect(docker).toHaveBeenCalledTimes(1);
    expect(run.out.join("\n")).not.toContain(SENTINEL);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });
});
