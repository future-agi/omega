// Start from a sample in the standalone CLI bundle: there is no node_modules with the core and no package `samples/`.
// The bundle ships its samples as <bundle root>/studio-samples and its core as <bundle root>/omega-core (with its own
// package.json, under its published name). Studio finds both from a module beside them or one folder up (chunks/), the
// same rule that finds studio-ui-app, and links a created sample to that core under the name its package.json gives.
// The workspace layout is unchanged. The bundle here is simulated in a temporary folder outside the repository; its
// core carries the published name and, as the real bundle's does, imports the shared chunks beside it. A created
// sample's entries are then put through the worker's own project-core loading, as the worker does for each entry.
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { importProjectDependency, PUBLISHED_CORE } from "../module-scope.js";
import { withProjectCoreEntries } from "../worker/project-core-entry-scope.js";
import {
  createStudioSample, omegaCoreFolder, omegaCoreName, shippedSamples, STUDIO_SAMPLES_DIR, studioSampleList, studioSamplesDir
} from "./start-sample.js";

const REPO = path.resolve(STUDIO_SAMPLES_DIR, "..", "..", "..");
const CORE_NAME = PUBLISHED_CORE;
/** The fork inputs of a plain `omega dev` worker (no flags, no NODE_OPTIONS), as spawn.ts hands them to the worker. */
const STARTUP = { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" } as const;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  expect(path.relative(REPO, dir).startsWith(".."), "the folder is outside the repository").toBe(true);
  return dir;
}

/** A bundle root laid out as the CLI ships it: chunks/, studio-samples/ (unless `samples` is false) and omega-core/. */
function bundle(options: { readonly samples?: boolean; readonly core?: boolean } = {}): string {
  const root = path.join(scratch("studio-bundle-"), "omega");
  mkdirSync(path.join(root, "chunks"), { recursive: true });
  if (options.samples !== false) {
    const source = path.join(STUDIO_SAMPLES_DIR, "support-desk");
    cpSync(source, path.join(root, "studio-samples", "support-desk"), {
      recursive: true, filter: (file) => !/(^|[\\/])(\.omega|node_modules)([\\/]|$)/.test(path.relative(source, file))
    });
  }
  if (options.core !== false) {
    mkdirSync(path.join(root, "omega-core"));
    writeFileSync(path.join(root, "omega-core", "package.json"), JSON.stringify({ name: CORE_NAME, version: "0.0.0", type: "module", exports: "./index.mjs" }));
    // Like the real bundle's core, its module is only a door into the shared chunks: it works only where it is.
    writeFileSync(path.join(root, "omega-core", "index.mjs"), "export { marker, registerKnownSecretValuesSource } from \"../chunks/core-0000.mjs\";\n");
    writeFileSync(path.join(root, "chunks", "core-0000.mjs"),
      "export const marker = \"bundled core\";\nexport function registerKnownSecretValuesSource() { return () => {}; }\n");
  }
  return root;
}

/** A module URL inside the bundle: in its chunks/ folder (as the bundled Studio code is) or at its root. */
const chunkModule = (root: string): string => pathToFileURL(path.join(root, "chunks", "studio-0000.mjs")).href;
const rootModule = (root: string): string => pathToFileURL(path.join(root, "omega.mjs")).href;

describe("start from a sample in the CLI bundle", () => {
  it("bundle layout: samples found under <bundle root>/studio-samples", () => {
    const root = bundle();
    const expected = path.join(root, "studio-samples") + path.sep;
    expect(studioSamplesDir(chunkModule(root))).toBe(expected);
    expect(studioSamplesDir(rootModule(root))).toBe(expected);
    // The same sample, with the same agents, as the package ships.
    expect(shippedSamples(chunkModule(root))).toEqual(shippedSamples());
    expect(shippedSamples(chunkModule(root)).map((sample) => sample.id)).toEqual(["support-desk"]);
    const project = path.join(scratch("studio-bundle-project-"), "scratch");
    mkdirSync(project);
    expect(studioSampleList(project, 0, chunkModule(root))).toMatchObject({ canCreate: true, reason: null, samples: [{ id: "support-desk" }] });
    // A bundle that shipped none still says so.
    const bare = bundle({ samples: false });
    expect(shippedSamples(chunkModule(bare))).toEqual([]);
    expect(studioSampleList(project, 0, chunkModule(bare))).toMatchObject({ canCreate: false, reason: "This Studio was installed without its samples." });
  });

  it("bundle layout: core falls back to <bundle root>/omega-core and the link uses its package.json name", async () => {
    const root = bundle();
    const core = realpathSync(path.join(root, "omega-core"));
    expect(omegaCoreFolder(path.join(root, "chunks"))).toBe(core);
    expect(omegaCoreFolder(root)).toBe(core);
    expect(omegaCoreName(core)).toBe(CORE_NAME);
    const coreless = bundle({ core: false });
    expect(() => omegaCoreFolder(path.join(coreless, "chunks"))).toThrow("could not find the Omega core");

    const project = path.join(scratch("studio-bundle-project-"), "scratch");
    mkdirSync(project);
    const created = createStudioSample(project, "support-desk", 0, chunkModule(root));
    expect(created).toMatchObject({ sample: "support-desk", folder: "studio-samples/support-desk", manifest: "omega.studio.json" });
    expect(readdirSync(project).sort()).toEqual(["omega.studio.json", "studio-samples"]);
    const folder = path.join(project, "studio-samples", "support-desk");
    // One link, under the core's own published name, to the bundle's core; nothing under the workspace's name. It is a
    // package folder inside the project (the shape the worker takes for a published core), not a symlink out of it.
    expect(readdirSync(path.join(folder, "node_modules"))).toEqual([CORE_NAME.split("/")[0]]);
    const link = path.join(folder, "node_modules", ...CORE_NAME.split("/"));
    expect(lstatSync(link).isSymbolicLink()).toBe(false);
    expect(lstatSync(link).isDirectory()).toBe(true);
    expect(readdirSync(link).sort()).toEqual(["index.mjs", "package.json"]);
    expect(JSON.parse(readFileSync(path.join(link, "package.json"), "utf8"))).toMatchObject({ name: CORE_NAME, version: "0.0.0", type: "module" });
    expect(readFileSync(path.join(link, "index.mjs"), "utf8")).toContain(JSON.stringify(pathToFileURL(path.join(core, "index.mjs")).href));
    expect(existsSync(path.join(folder, "entries", "support.ts"))).toBe(true);

    // The worker's project-core loading, entry by entry as worker-runtime.ts does it, takes the link and reaches the
    // bundle's core (through its chunks), instead of refusing the project.
    const loaded = await withProjectCoreEntries({ kind: "project", path: project }, async (entries) => {
      expect(entries.length).toBeGreaterThan(0);
      expect(entries).toContain(pathToFileURL(path.join(folder, "entries", "support.ts")).href);
      return Promise.all(entries.map((entry) => importProjectDependency(entry, STARTUP)));
    });
    for (const namespaces of loaded) {
      expect(namespaces).toHaveLength(1);
      expect(namespaces[0]?.["marker"]).toBe("bundled core");
      expect(typeof namespaces[0]?.["registerKnownSecretValuesSource"]).toBe("function");
    }

    // A module in the created folder imports the core by that name with no install.
    writeFileSync(path.join(folder, "probe.mjs"), `import { marker } from ${JSON.stringify(CORE_NAME)};\nconsole.log(marker);\n`);
    const out = execFileSync(process.execPath, [path.join(folder, "probe.mjs")], { cwd: folder, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    expect(out.trim()).toBe("bundled core");
  });

  it("bundle layout: a core with no module to import is refused before anything is written", () => {
    const root = bundle();
    writeFileSync(path.join(root, "omega-core", "package.json"), JSON.stringify({ name: CORE_NAME, version: "0.0.0", type: "module" }));
    const project = path.join(scratch("studio-bundle-project-"), "scratch");
    mkdirSync(project);
    expect(() => createStudioSample(project, "support-desk", 0, chunkModule(root))).toThrow("names no module to import");
    expect(readdirSync(project)).toEqual([]);
  });

  it("workspace layout unchanged", () => {
    // The samples are this package's samples/ (beside src/ and dist/), whichever way they are asked for.
    const packageSamples = fileURLToPath(new URL("../../samples/", import.meta.url));
    expect(STUDIO_SAMPLES_DIR).toBe(packageSamples);
    expect(studioSamplesDir()).toBe(packageSamples);
    expect(studioSamplesDir(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "start-sample.ts")).href)).toBe(packageSamples);
    expect(shippedSamples().map((sample) => sample.id)).toEqual(["support-desk"]);
    // The core is the workspace's, found through node_modules, and a created sample links it as @omega/core.
    const core = omegaCoreFolder();
    expect(omegaCoreName(core)).toBe("@omega/core");
    const project = path.join(scratch("studio-workspace-project-"), "scratch");
    mkdirSync(project);
    createStudioSample(project, "support-desk", 0);
    const folder = path.join(project, "studio-samples", "support-desk");
    expect(readdirSync(path.join(folder, "node_modules"))).toEqual(["@omega"]);
    expect(lstatSync(path.join(folder, "node_modules", "@omega", "core")).isSymbolicLink()).toBe(true);
    expect(realpathSync(path.join(folder, "node_modules", "@omega", "core"))).toBe(core);
  });
});
