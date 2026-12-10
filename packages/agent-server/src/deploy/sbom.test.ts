// The SBOM collector, run with this Node on a directory laid out like an image: a runtime staged by pnpm
// (store directories plus links at the top) and a project's npm-style node_modules with a nested copy. It
// counts real directories once and never follows a link.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSbom, SBOM_COLLECTOR, SbomError } from "./sbom.js";

const run = promisify(execFile);
let base: string;

async function pkg(directory: string, name: string, version: string, license?: string, extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "package.json"), JSON.stringify({ name, version, ...(license === undefined ? {} : { license }), ...extra }));
}
async function collect(root: string): Promise<ReturnType<typeof parseSbom>> {
  const script = path.join(root, "collect.mjs");
  await writeFile(script, SBOM_COLLECTOR);
  return parseSbom((await run(process.execPath, [script, root])).stdout);
}

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "omega-sbom-"));
  await pkg(base, "@omega/cli", "0.0.1", "Apache-2.0");
  const store = path.join(base, "node_modules", ".pnpm");
  await pkg(path.join(store, "@omega+core@file+packages+core", "node_modules", "@omega", "core"), "@omega/core", "0.0.1", "Apache-2.0");
  await pkg(path.join(store, "zod@3.25.76", "node_modules", "zod"), "zod", "3.25.76", "MIT");
  // pnpm's top-level entries and a package's own dependencies are links into the store: not counted again.
  await mkdir(path.join(base, "node_modules", "@omega"), { recursive: true });
  await symlink(path.join(store, "@omega+core@file+packages+core", "node_modules", "@omega", "core"), path.join(base, "node_modules", "@omega", "core"));
  await symlink(path.join(store, "zod@3.25.76", "node_modules", "zod"), path.join(store, "@omega+core@file+packages+core", "node_modules", "zod"));
  const app = path.join(base, "app", "node_modules");
  await pkg(path.join(app, "openai"), "openai", "4.104.0", "Apache-2.0");
  await pkg(path.join(app, "openai", "node_modules", "zod"), "zod", "3.23.8", "MIT");
  await pkg(path.join(app, "zod"), "zod", "3.25.76", "MIT");
  await mkdir(path.join(app, ".bin"), { recursive: true });
});
afterAll(async () => { await rm(base, { recursive: true, force: true }); });

describe("the SBOM collector", () => {
  it("lists the runtime and the project's packages with versions and licences, each once", async () => {
    const script = path.join(base, "collect.mjs");
    await writeFile(script, SBOM_COLLECTOR);
    const { stdout } = await run(process.execPath, [script, base]);
    const sbom = parseSbom(stdout);
    expect(sbom.node).toBe(process.versions.node);
    expect(sbom.runtime).toEqual([
      { name: "@omega/cli", version: "0.0.1", license: "Apache-2.0", source: null },
      { name: "@omega/core", version: "0.0.1", license: "Apache-2.0", source: "file" },
      { name: "zod", version: "3.25.76", license: "MIT", source: "registry" }
    ]);
    expect(sbom.project).toEqual([
      { name: "openai", version: "4.104.0", license: "Apache-2.0", source: null },
      { name: "zod", version: "3.23.8", license: "MIT", source: null },
      { name: "zod", version: "3.25.76", license: "MIT", source: null }
    ]);
  });

  it("refuses an SBOM that is not one", () => {
    expect(() => parseSbom("not json")).toThrow(SbomError);
    expect(() => parseSbom(JSON.stringify({ format: "other" }))).toThrow("is not omega-sbom/1");
    expect(() => parseSbom(JSON.stringify({ format: "omega-sbom/1", node: "22", runtime: [{ name: "x" }], project: [] }))).toThrow("without a name and version");
  });
});

describe("the SBOM collector records where each package came from", () => {
  it("SBOM-RECORDS-SOURCE: file, link, git, github, workspace, npmjs, another registry, and unknown", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sbom-source-"));
    try {
      const store = path.join(root, "app", "node_modules", ".pnpm");
      const inStore = (id: string, name: string) => path.join(store, id, "node_modules", name);
      await pkg(inStore("a@file+..+a", "a"), "a", "1.0.0");
      await pkg(inStore("b@link+..+b", "b"), "b", "1.0.0");
      await pkg(inStore("c@git+https+++example.test+o+c.git+abc", "c"), "c", "1.0.0");
      await pkg(inStore("d@github.com+o+d+abc", "d"), "d", "1.0.0");
      await pkg(inStore("e@https+++registry.npmjs.org+e+-+e-1.0.0.tgz", "e"), "e", "1.0.0");
      await pkg(inStore("@s+f@2.0.0", "@s/f"), "@s/f", "2.0.0");
      const modules = path.join(root, "app", "node_modules");
      await pkg(path.join(modules, "w"), "w", "1.0.0", undefined, { private: true });
      await pkg(path.join(modules, "n"), "n", "1.0.0", undefined, { _resolved: "https://registry.npmjs.org/n/-/n-1.0.0.tgz" });
      await pkg(path.join(modules, "o"), "o", "1.0.0", undefined, { _resolved: "https://npm.corp.example/o/-/o-1.0.0.tgz" });
      await pkg(path.join(modules, "g"), "g", "1.0.0", undefined, { _resolved: "git+ssh://git@example.test/g.git#abc" });
      await pkg(path.join(modules, "u"), "u", "1.0.0");
      const bySource = Object.fromEntries((await collect(root)).project.map((item) => [item.name, item.source]));
      expect(bySource).toEqual({ a: "file", b: "link", c: "git", d: "github", e: "registry.npmjs.org", "@s/f": "registry", w: "workspace", n: "registry.npmjs.org",
        o: "npm.corp.example", g: "git", u: null });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("SBOM-OLD-FORMAT-STILL-PARSES: an SBOM written before sources were recorded parses, and a recorded source must be text or null", () => {
    const old = { format: "omega-sbom/1", node: "22", runtime: [{ name: "x", version: "1.0.0", license: null }], project: [] };
    expect(parseSbom(JSON.stringify(old)).runtime[0]).toEqual({ name: "x", version: "1.0.0", license: null });
    const recorded = { ...old, runtime: [{ name: "x", version: "1.0.0", license: null, source: "registry.npmjs.org" }, { name: "y", version: "1.0.0", license: null, source: null }] };
    expect(parseSbom(JSON.stringify(recorded)).runtime.map((item) => item.source)).toEqual(["registry.npmjs.org", null]);
    expect(() => parseSbom(JSON.stringify({ ...old, runtime: [{ name: "x", version: "1.0.0", license: null, source: 7 }] }))).toThrow(SbomError);
  });
});
