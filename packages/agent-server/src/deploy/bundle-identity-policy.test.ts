import * as fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EMPTY_BUILD_CONFIG } from "./build-config.js";
import * as policy from "./bundle-secret-files.js";
import { bundleProject } from "./bundle.js";
import { planInstall } from "./deps/install-plan.js";
import { readPackageManifest } from "./deps/package-manifest.js";
import { checkDeployProject } from "./project-check.js";
import { pythonDependenciesStage } from "./stages/python-dependencies.js";

// Mutable module views for call observation; all fixture files and descriptors are ordinary local files.
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));
vi.mock("./bundle-secret-files.js", async (original) => ({ ...await original<typeof import("./bundle-secret-files.js")>() }));

let dir: string, root: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-bundle-identity-"));
  root = path.join(dir, "project");
  await mkdir(root);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

it("captures the exclusions once for validation and archive construction within one invocation", async () => {
  const selected = path.join(dir, "selected");
  await writeFile(selected, "");
  await writeFile(path.join(root, "omega.agent.json"), JSON.stringify({ id: "a", name: "A", model: "echo", instructions: "Hi." }));
  const selectedIdentity = fs.statSync(selected);
  const entry = path.join(root, "omega.agent.json");
  const stat = vi.spyOn(fs, "statSync");
  const lookups = () => stat.mock.calls.filter(([file]) => file === selected).length;
  policy.withBundleSecretFiles(() => [selected], () => {
    expect(checkDeployProject(root).source).toBe("init");
    const captured = policy.bundleSecretFiles();
    expect(captured?.(entry, selectedIdentity)).toBe(true);
    const baseline = lookups();
    expect(bundleProject(root).files.map((file) => file.path)).toEqual(["omega.agent.json"]);
    expect(policy.bundleSecretFiles()).toBe(captured);
    expect(lookups()).toBe(baseline);
  });
  policy.withBundleSecretFiles(() => [entry], () => {
    expect(policy.bundleSecretFiles()?.(selected, selectedIdentity)).toBe(false);
    expect(() => checkDeployProject(root)).toThrow("excluded");
  });
  expect(policy.bundleSecretFiles()).toBeUndefined();
});

it("consults the policy on opened archive metadata before reading even the gzip header", async () => {
  const source = path.join(root, "source.txt"), selected = path.join(dir, "selected");
  await writeFile(selected, "");
  await writeFile(source, "ordinary project source long enough for a header check\n");
  const opened = vi.spyOn(fs, "fstatSync");
  // This policy double declines the descriptor, not the directory walk. No files or identities change.
  const excluded = vi.fn((_absolute: string, stat?: fs.Stats) => stat !== undefined &&
    opened.mock.results.some((result) => result.type === "return" && result.value === stat));
  vi.spyOn(policy, "bundleSecretFiles").mockReturnValue(excluded);
  const header = vi.spyOn(fs, "readSync"), contents = vi.spyOn(fs, "readFileSync");
  policy.withBundleSecretFiles(() => [selected], () => {
    expect(() => bundleProject(root, { leaveOutEarlierBundles: true })).toThrow();
  });
  expect(excluded.mock.results.some((result) => result.value === true)).toBe(true);
  expect(header).not.toHaveBeenCalled();
  expect(contents).not.toHaveBeenCalled();
});

it.each(["package.json", "package-lock.json", "requirements.txt"] as const)(
  "applies the operation's exclusions before reading %s into a dependency context", async (name) => {
    const selected = path.join(root, name);
    const dependencies = { example: "1.0.0" };
    await writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies }));
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies } } }));
    await writeFile(path.join(root, "requirements.txt"), "# no packages needed\n");
    const manifest = readPackageManifest(root).manifest!;
    const plan = () => {
      if (name === "requirements.txt") return pythonDependenciesStage.plan({ root, build: EMPTY_BUILD_CONFIG });
      if (name === "package-lock.json") return planInstall(root, manifest);
      const result = readPackageManifest(root);
      if (result.problems.length > 0) throw new Error(result.problems[0]);
      return result.manifest;
    };
    const other = path.join(dir, "unrelated");
    await writeFile(other, "");
    const checked = vi.spyOn(fs, "fstatSync"), read = vi.spyOn(fs, "readFileSync");
    policy.withBundleSecretFiles(() => [other], () => expect(plan()).toBeDefined());
    // The ordinary allowed read must use the descriptor whose identity was checked, not reopen the path.
    expect(read.mock.calls).toHaveLength(1);
    const fd = read.mock.calls[0]![0];
    expect(typeof fd).toBe("number");
    expect(checked.mock.calls.some(([observed], i) => observed === fd &&
      checked.mock.invocationCallOrder[i]! < read.mock.invocationCallOrder[0]!)).toBe(true);
    read.mockClear();
    policy.withBundleSecretFiles(() => [selected], () => expect(plan).toThrow());
    expect(read).not.toHaveBeenCalled();
  }
);
