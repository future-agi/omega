import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { deployCommand } from "./deploy-command.js";

const docker = vi.hoisted(() => vi.fn());
vi.mock("@omega/agent-server", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/agent-server")>(), deployLocalDocker: docker
}));
let root: string;
let result: Record<string, unknown>;
let network: MockInstance<typeof globalThis.fetch>;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-p7-described-"));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "described", entries: [], bridge: { command: ["python3", "server.py"] } }));
  writeFileSync(path.join(root, "server.py"), "raise RuntimeError('CLI must not execute the project')\n");
  network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No CLI network request expected"));
  result = {
    name: "described", revision: 1, previousRevision: null, url: "http://127.0.0.1:43124", studioUrl: null,
    tokenFile: path.join(root, "token"), container: "described-r1", image: "described:1", volume: "described-runs",
    entries: [{ id: "agent", status: "ready", error: null }], bundle: { files: 2, sha256: "a".repeat(64), excluded: [] }
  };
  docker.mockReset();
  docker.mockImplementation(async () => result);
});
afterEach(() => {
  try { expect(network).not.toHaveBeenCalled(); }
  finally { network.mockRestore(); docker.mockReset(); rmSync(root, { recursive: true, force: true }); }
});
async function run(json = false) {
  const out: string[] = [], err: string[] = [];
  const manifest = readFileSync(path.join(root, "omega.studio.json"), "utf8");
  const code = await deployCommand(["--project", root, "--local-docker", ...(json ? ["--json"] : [])], {
    print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: { HOME: root, MODEL_KEY: "synthetic-value-must-not-print" }
  });
  expect(readFileSync(path.join(root, "omega.studio.json"), "utf8")).toBe(manifest);
  expect(existsSync(path.join(root, "token"))).toBe(false);
  return { code, out, err, text: out.join("\n") };
}

describe("P7 described deployment output", () => {
  it.each(["native", "save", "replay"])("prints the described framework and %s state tier", async (state) => {
    result.entries = [{ id: "support", status: "ready", error: null, framework: "pydantic-ai", state, requiredEnv: ["MODEL_KEY"], optionalEnv: ["MODEL_ENDPOINT"] }];
    const shown = await run();
    expect(shown.code).toBe(0);
    expect(shown.err).toEqual([]);
    expect(shown.text).toMatch(/Described agent "support"/u);
    expect(shown.text).toContain('framework "pydantic-ai"');
    expect(shown.text).toContain(`state tier "${state}"`);
    expect(shown.text).toMatch(/Required env[^\n]*MODEL_KEY/u);
    expect(shown.text).toMatch(/Optional env[^\n]*MODEL_ENDPOINT/u);
    expect(shown.text).not.toContain("synthetic-value-must-not-print");
  });

  it("distinguishes explicitly empty environment lists from absence", async () => {
    result.entries = [
      { id: "empty", status: "ready", error: null, framework: null, requiredEnv: [], optionalEnv: [] },
      { id: "legacy", status: "ready", error: null }
    ];
    const shown = await run();
    expect(shown.code).toBe(0);
    expect(shown.text).toContain('Described agent "empty"');
    expect(shown.text).toMatch(/Required env[^\n]*none declared/u);
    expect(shown.text).toMatch(/Optional env[^\n]*none declared/u);
    expect(shown.text).not.toContain('Described agent "legacy"');
    expect(shown.text).not.toContain("framework null");
    expect(shown.text).not.toContain("state tier");
  });

  it("keeps legacy entry output unchanged when no display fields were supplied", async () => {
    const shown = await run();
    expect(shown.code).toBe(0);
    expect(shown.text).toContain("agent ready");
    expect(shown.text).not.toMatch(/Described agent|state tier|Required env|Optional env/u);
  });

  it("does not invent descriptions from inherited metadata", async () => {
    result.entries = [Object.assign(Object.create({ framework: "phantom", state: "save", requiredEnv: ["PHANTOM_KEY"], optionalEnv: [] }), { id: "agent", status: "ready", error: null })];
    const shown = await run();
    expect(shown.code).toBe(0);
    expect(shown.text).toContain("agent ready");
    expect(shown.text).not.toMatch(/Described agent|state tier|Required env|Optional env|phantom|PHANTOM_KEY/u);
  });

  it("does not derive adapter or module identities from an entry id", async () => {
    result.entries = [{ id: "pkg.agent", status: "ready", error: null, framework: "openai-agents", state: "native", adapter: "private-adapter-marker", module: "private-module-marker", export: "private-export-marker" }];
    const shown = await run();
    expect(shown.text).toContain('Described agent "pkg.agent"');
    expect(shown.text).not.toMatch(/private-adapter-marker|private-module-marker|private-export-marker|pkg\.py/u);
    expect(shown.text).not.toMatch(/Required env|Optional env/u);
  });

  it("escapes framework terminal controls as data", async () => {
    result.entries = [{ id: "agent", status: "ready", error: null, framework: "pkg\nforged\u009b31m", state: "save" }];
    const shown = await run();
    const line = shown.out.flatMap((text) => text.split("\n")).find((text) => text.includes("Described agent")) ?? "";
    expect(line).toContain('"pkg\\nforged\\u009b31m"');
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
  });

  it("does not mistake a missing path's name for a no-agent diagnosis", async () => {
    const out: string[] = [], err: string[] = [];
    const missing = path.join(root, "nothing to deploy");
    expect(await deployCommand(["--project", missing, "--local-docker"], {
      print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: { HOME: root }
    })).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual([`Project ${missing} does not exist.`]);
    expect(docker).not.toHaveBeenCalled();
  });

  it("escapes DEL and C1 in JSON without changing parsed metadata", async () => {
    result.entries = [{ id: "agent", status: "ready", error: null, framework: "pkg\u007f\u009b31m", state: "save", optionalEnv: [] }];
    const shown = await run(true);
    expect(shown.code).toBe(0);
    expect(shown.err).toEqual([]);
    expect(JSON.parse(shown.text)).toEqual(result);
    expect(shown.text).not.toMatch(/[\u007f-\u009f]/u);
    expect(shown.text).toContain("\\u007f\\u009b");
  });

  it("keeps JSON as one result with metadata and no human output", async () => {
    result.entries = [{ id: "agent", status: "ready", error: null, framework: "openai-agents", state: "native", requiredEnv: ["MODEL_KEY"], optionalEnv: [] }];
    const shown = await run(true);
    expect(shown.code).toBe(0);
    expect(shown.err).toEqual([]);
    expect(shown.out).toHaveLength(1);
    expect(JSON.parse(shown.text)).toEqual(result);
    expect(shown.text).not.toContain("Described agent");
    expect(shown.text).not.toContain("synthetic-value-must-not-print");
  });
});
