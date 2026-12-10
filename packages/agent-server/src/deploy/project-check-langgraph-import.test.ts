// Static deploy eligibility and bundle carrying only; no installed/deployed execution claim.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDeployProject } from "./project-check.js";
import { bundleProject } from "./bundle.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(config = "langgraph.json", module = "agent.mjs") {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-check-lg-import-")));
  roots.push(root);
  const configFile = path.join(root, config);
  const moduleFile = path.join(root, module);
  mkdirSync(path.dirname(configFile), { recursive: true });
  mkdirSync(path.dirname(moduleFile), { recursive: true });
  const relativeModule = `./${path.relative(path.dirname(configFile), moduleFile).split(path.sep).join("/")}`;
  writeFileSync(configFile, JSON.stringify({ graphs: { publicAlias: `${relativeModule}:selected` } }));
  writeFileSync(moduleFile, `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./executed', import.meta.url), 'unexpected');
throw Error('checker must not execute');\n`);
  const manifestFile = path.join(root, "omega.studio.json");
  writeFileSync(manifestFile, JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: `./${config}` }] }));
  return { root, configFile, moduleFile, manifestFile };
}
function problem(root: string): string {
  let error: unknown;
  try { checkDeployProject(root); } catch (caught) { error = caught; }
  expect(error, "selection must be refused for its selected-file problem").toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).not.toMatch(/lists no entries|nothing to deploy/);
  return message;
}

describe("imported LangGraph deploy eligibility", () => {
  for (const [id, useManifest] of [["R13-D01", false], ["R13-D02", true]] as const) {
    it(`${id} accepts supported imported selection from ${useManifest ? "manifest file" : "directory"}`, () => {
      const f = project();
      const before = readFileSync(f.manifestFile, "utf8");
      const checked = checkDeployProject(useManifest ? f.manifestFile : f.root);
      expect(checked).toMatchObject({ root: f.root, source: "manifest", manifestPath: f.manifestFile,
        bridge: true, entries: [], thirdPartyDependencies: [], stages: [], buildKey: false });
      expect(bundleProject(f.root).files.map(file => file.path)).toEqual(expect.arrayContaining([
        "langgraph.json", "agent.mjs", "omega.studio.json"
      ]));
      expect(readFileSync(f.manifestFile, "utf8")).toBe(before);
      expect(existsSync(path.join(f.root, "executed"))).toBe(false);
    });
  }
  it("R13-D03 refuses a selected module excluded from the bundle", () => {
    const f = project("langgraph.json", "node_modules/selected.mjs");
    const message = problem(f.root);
    expect(message).toContain("node_modules/selected.mjs");
    expect(message).toMatch(/bundle|excluded|never carries/i);
    expect(existsSync(path.join(f.root, "node_modules/executed"))).toBe(false);
  });
  it("R13-D04 refuses an excluded config even when its module is carried", () => {
    // Synthetic JSON config, not an environment/secret fixture; the bundler excludes this basename.
    const f = project(".env.langgraph.json", "agent.mjs");
    expect(bundleProject(f.root).files.map(file => file.path)).toContain("agent.mjs");
    expect(bundleProject(f.root).files.map(file => file.path)).not.toContain(".env.langgraph.json");
    const message = problem(f.root);
    expect(message).toContain(".env.langgraph.json");
    expect(message).toMatch(/bundle|excluded|never carries/i);
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  });
  it("R13-D05 preserves a separate missing selected module refusal", () => {
    const f = project();
    rmSync(f.moduleFile);
    const message = problem(f.root);
    expect(message).toContain("agent.mjs");
    expect(message).toMatch(/not exist|not found|missing|ENOENT/i);
  });
  it("R13-D06 refuses a selected module whose canonical path leaves the project", () => {
    const f = project();
    const outside = project();
    rmSync(f.moduleFile);
    symlinkSync(outside.moduleFile, f.moduleFile);
    expect(problem(f.root)).toMatch(/inside|outside|contain|symbolic|symlink|real path/i);
    expect(existsSync(path.join(outside.root, "executed"))).toBe(false);
  });
  it("R13-D07 refuses a config whose canonical path leaves the project", () => {
    const f = project();
    const outside = project();
    rmSync(f.configFile);
    symlinkSync(outside.configFile, f.configFile);
    expect(problem(f.root)).toMatch(/inside|outside|contain|symbolic|symlink|real path/i);
    expect(existsSync(path.join(outside.root, "executed"))).toBe(false);
  });
  it("R13-D08 reports a missing selected config before admitting eligibility", () => {
    const f = project();
    rmSync(f.configFile);
    const message = problem(f.root);
    expect(message).toContain("langgraph.json");
    expect(message).toMatch(/not exist|not found|missing|ENOENT/i);
  });
  it("R13-CD01 unrelated explicit empty manifests still fail deploy eligibility", () => {
    const f = project();
    writeFileSync(f.manifestFile, JSON.stringify({ entries: [] }));
    expect(() => checkDeployProject(f.root)).toThrow("omega.studio.json lists no entries");
  });
});
