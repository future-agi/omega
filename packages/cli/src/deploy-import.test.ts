import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { bundleProject, checkDeployProject } from "@omega/agent-server";
import * as studio from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function project(value: unknown = { graphs: { agent: "./agent.ts:graph" } }) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-import-cli-"));
  directories.push(root);
  const input = path.join(root, "langgraph.json");
  const output = path.join(root, "omega.studio.json");
  writeFileSync(input, JSON.stringify(value));
  return { root, input, output };
}
function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

describe("omega deploy import", () => {
  it("dispatches deploy import to a metadata-only manifest and graph listing", async () => {
    const { root, input, output } = project({
      graphs: { agent: "./agent.ts:graph", python: { path: "./worker.py" } },
      node_version: "20", env: ".env", dependencies: ["."], image_distro: "wolfi"
    });
    const marker = path.join(root, "executed");
    writeFileSync(path.join(root, "agent.ts"), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'bad'); throw new Error('must not execute');`);
    writeFileSync(path.join(root, "worker.py"), `open(${JSON.stringify(marker)}, 'w').write('bad')\nraise RuntimeError('must not execute')\n`);
    mkdirSync(path.join(root, ".env"));
    const before = readFileSync(input, "utf8");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("unexpected network"); });
    const run = capture();
    expect(await deployCommand(["import", input], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    const manifest = JSON.parse(readFileSync(output, "utf8"));
    expect(manifest).toEqual({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
    // CLI already depends on Studio, not studio-protocol; exercise its public reader and normal parser.
    const read = (studio as unknown as { readForeignSources?: (file: string) => { manifest: unknown } }).readForeignSources;
    expect(read).toBeTypeOf("function");
    expect(read!(output).manifest).toEqual(manifest);
    const said = run.out.join("\n");
    expect(said).toContain("omega.studio.json");
    expect(said).toContain("described only, not runnable until runtime support");
    expect(said).toMatch(/agent.*node.*\.\/agent\.ts.*graph/u);
    expect(said).toMatch(/python.*python.*\.\/worker\.py.*default/u);
    expect(said).toMatch(/env.*secret.*later/iu);
    expect(readFileSync(input, "utf8")).toBe(before);
    expect(existsSync(marker)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(readdirSync(root).sort()).toEqual([".env", "agent.ts", "langgraph.json", "omega.studio.json", "worker.py"]);
  });

  it("omits env-map values and never reads an env file during import", async () => {
    const sentinel = "synthetic-cli-value-never-copy";
    for (const env of [{ SYNTHETIC_IMPORT_VALUE: sentinel }, ".env"]) {
      const { root, input, output } = project({ graphs: { agent: "./agent.js" }, env });
      mkdirSync(path.join(root, ".env"));
      const before = readFileSync(input, "utf8");
      const run = capture();
      expect(await deployCommand(["import", input], run.io)).toBe(0);
      const manifest = readFileSync(output, "utf8");
      expect([...run.out, ...run.err, manifest].join("\n")).not.toContain(sentinel);
      expect(JSON.parse(manifest)).not.toHaveProperty("env");
      expect(readFileSync(input, "utf8")).toBe(before);
    }
  });

  it("refuses a second import without overwriting its manifest", async () => {
    const { input, output } = project();
    expect(await deployCommand(["import", input], capture().io)).toBe(0);
    const before = readFileSync(output, "utf8");
    const run = capture();
    expect(await deployCommand(["import", input], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("already exists");
    expect(run.out).toEqual([]);
    expect(readFileSync(output, "utf8")).toBe(before);
  });

  it("refuses existing and dangling output symlinks without following them", async () => {
    for (const dangling of [false, true]) {
      const { root, input, output } = project();
      const target = path.join(root, "untouched.json");
      if (!dangling) writeFileSync(target, "unchanged");
      symlinkSync(target, output);
      const run = capture();
      expect(await deployCommand(["import", input], run.io)).toBe(1);
      expect(run.err.join("\n")).toContain("already exists");
      expect(run.out).toEqual([]);
      expect(lstatSync(output).isSymbolicLink()).toBe(true);
      if (dangling) expect(existsSync(target)).toBe(false);
      else expect(readFileSync(target, "utf8")).toBe("unchanged");
    }
  });

  it("refuses invalid sources before creating a manifest", async () => {
    const cases: Array<{ value: unknown; message: string }> = [
      { value: { graphs: {} }, message: "names no graphs" },
      { value: [], message: "must be a JSON object" },
      { value: { graphs: { agent: "../agent.ts" } }, message: "inside the project" },
      { value: { graphs: { agent: "./agent.ts" }, auth: {} }, message: 'sets "auth"' }
    ];
    for (const item of cases) {
      const { input, output } = project(item.value);
      const before = readFileSync(input, "utf8");
      const run = capture();
      expect(await deployCommand(["import", input], run.io)).toBe(1);
      expect(run.err.join("\n")).toContain(item.message);
      expect(existsSync(output)).toBe(false);
      expect(readFileSync(input, "utf8")).toBe(before);
    }
    const { input, output } = project();
    writeFileSync(input, '{"env":{"TOKEN":"synthetic-malformed-cli-value"},"graphs":!}');
    const run = capture();
    expect(await deployCommand(["import", input], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("is not valid JSON");
    expect(run.err.join("\n")).not.toContain("synthetic-malformed-cli-value");
    expect(existsSync(output)).toBe(false);
  });

  it("requires one import input and refuses extra or unknown arguments", async () => {
    const { input, output } = project();
    for (const args of [["import"], ["import", ""], ["import", "--unknown"], ["import", input, "extra"],
      ["import", input, "--local-docker"], ["import", input, "--json"]]) {
      const run = capture();
      expect(await deployCommand(args, run.io)).toBe(1);
      expect(run.err.join("\n")).toContain("omega deploy import <langgraph.json>");
      expect(run.out).toEqual([]);
      expect(existsSync(output)).toBe(false);
    }
  });

  it("reports a missing import source without creating output", async () => {
    const { root, output } = project();
    const missing = path.join(root, "absent.json");
    const run = capture();
    expect(await deployCommand(["import", missing], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("absent.json");
    expect(existsSync(output)).toBe(false);
  });

  it("accepts deployment of an imported TypeScript graph, which runs without a build", async () => {
    const { root, input } = project();
    writeFileSync(path.join(root, "agent.ts"), "export const graph: { ok: true } = { ok: true };\n");
    expect(await deployCommand(["import", input], capture().io)).toBe(0);
    expect(() => checkDeployProject(root)).not.toThrow();
  });

  it("control: excludes a synthetic .env from the existing bundler", () => {
    const { root } = project();
    writeFileSync(path.join(root, ".env"), "SYNTHETIC_BUNDLE_VALUE=synthetic-bundle-value-never-include\n");
    const bundle = bundleProject(root);
    expect(bundle.files.map((file) => file.path)).not.toContain(".env");
    expect(bundle.excluded).toContainEqual({ path: ".env", reason: "secret" });
    expect(gunzipSync(bundle.archive).toString("utf8")).not.toContain("synthetic-bundle-value-never-include");
  });
});
