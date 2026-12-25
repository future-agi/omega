// What a deploy installs, decided before anything is built, against lockfiles real package managers wrote
// (npm 10, pnpm 9.15.9 and Yarn 1.22.22 for one project: zod, typescript as a dev dependency, @omega/core as a
// file: link and an @omega/memory override, as an `omega init` project made outside the Omega checkout has).
// The refusals each name the one command that fixes them; the pruned files keep everything but the
// runtime-provided packages, and the digest moves only when what is installed would.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DependencyPlanError, planInstall } from "./install-plan.js";
import { readPackageManifest } from "./package-manifest.js";

// Native ESM namespace exports cannot be spied on; keep real filesystem behavior behind a mutable mock.
vi.mock("node:fs", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs")>() }));

const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const LOCKS = { npm: ["npm-lock.fixture.json", "package-lock.json"], pnpm: ["pnpm-lock.fixture.yaml", "pnpm-lock.yaml"], yarn: ["yarn-lock.fixture.txt", "yarn.lock"] } as const;
type Manager = keyof typeof LOCKS;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-install-plan-"));
  await cp(path.join(FIXTURES, "package.fixture.json"), path.join(root, "package.json"));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

async function withLock(manager: Manager): Promise<void> {
  const [from, to] = LOCKS[manager];
  await cp(path.join(FIXTURES, from), path.join(root, to));
}

function plan() {
  const read = readPackageManifest(root);
  expect(read.problems).toEqual([]);
  return planInstall(root, read.manifest);
}

function refusal(): string {
  try { plan(); } catch (error) { if (error instanceof DependencyPlanError) return error.message; throw error; }
  throw new Error("expected the plan to be refused");
}

async function editPackage(edit: (pkg: Record<string, any>) => void): Promise<void> {
  const file = path.join(root, "package.json");
  const pkg = JSON.parse(await readFile(file, "utf8"));
  edit(pkg);
  await writeFile(file, JSON.stringify(pkg, null, 2));
}

// Keep the two release names explicit: testing only the current generated name would miss RC1 projects.
const CORE_NAMES = ["@future-agi/omega-core", "@futureagi/omega-core"] as const;
const CORE_ONLY = [[CORE_NAMES[0]], [CORE_NAMES[1]], [...CORE_NAMES]];

async function writeNpmProject(dependencies: Record<string, string>) {
  const files = {
    "package.json": `${JSON.stringify({ type: "module", dependencies }, null, 2)}\n`,
    "package-lock.json": `${JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies },
        ...Object.fromEntries(Object.keys(dependencies).map((name) => [`node_modules/${name}`, { version: "1.0.0" }]))
      }
    }, null, 2)}\n`
  };
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
  return files;
}

describe("planInstall published-core-only projects", () => {
  it.each(CORE_ONLY.map((names) => ({ names })))("installs nothing without a lockfile for $names", async ({ names }) => {
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      type: "module", dependencies: Object.fromEntries(names.map((name) => [name, "^1.0.0"]))
    }));
    expect(plan()).toBeUndefined();
  });

  it.each(CORE_ONLY.flatMap((names) => ["valid", "invalid"].map((lock) => ({ names, lock }))))(
    "does not select or read a $lock lockfile for $names", async ({ names, lock }) => {
      await writeNpmProject(Object.fromEntries(names.map((name) => [name, "^1.0.0"])));
      if (lock === "invalid") await writeFile(path.join(root, "package-lock.json"), "{invalid JSON");
      const { manifest, problems } = readPackageManifest(root);
      expect(problems).toEqual([]);
      const read = vi.spyOn(fs, "readFileSync");
      const exists = vi.spyOn(fs, "existsSync");
      expect(planInstall(root, manifest)).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(exists).not.toHaveBeenCalled();
    }
  );

  it.each(CORE_NAMES)("checks remaining production names before spec validation for %s", async (name) => {
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      dependencies: { "@omega/core": "workspace:*" },
      optionalDependencies: { [name]: "workspace:*" },
      devDependencies: { typescript: "^5.8.3" }
    }));
    expect(plan()).toBeUndefined();
  });

  it.each(CORE_NAMES)("keeps the complete existing npm plan byte-for-byte for %s plus another dependency", async (name) => {
    const dependencies = { [name]: "^1.0.0", zod: "^1.0.0" };
    const files = await writeNpmProject(dependencies);
    expect(plan()).toEqual({
      manager: "npm", managerVersion: null, lockfile: "package-lock.json", files,
      packages: dependencies, needsGit: false,
      digest: createHash("sha256").update(JSON.stringify(["npm", null, Object.entries(files)])).digest("hex")
    });
    await rm(path.join(root, "package-lock.json"));
    expect(refusal()).toBe(`The project depends on ${name}, zod but has no lockfile (package-lock.json, pnpm-lock.yaml or yarn.lock), ` +
      "so a deploy cannot install exactly what you tested. Run `npm install` to write package-lock.json, then deploy again.");
  });

  it.each([
    { name: "@future-agi/omega-core-extra", spec: "^1.0.0" },
    { name: "@FUTURE-AGI/omega-core", spec: "^1.0.0" },
    { name: "@futureagi/omega-core2", spec: "^1.0.0" },
    ...CORE_NAMES.map((name) => ({ name, spec: "npm:zod@1.0.0" })),
    { name: CORE_NAMES[0], spec: " npm:zod@1.0.0 " }
  ])("treats $name at $spec as a normal dependency", async ({ name, spec }) => {
    const dependencies = { [name]: spec };
    const files = await writeNpmProject(dependencies);
    expect(plan()).toMatchObject({ manager: "npm", packages: dependencies, files });
    await rm(path.join(root, "package-lock.json"));
    expect(refusal()).toContain(`The project depends on ${name} but has no lockfile`);
  });

  it("does not let an alias hide beside the other published core name", async () => {
    const dependencies = { [CORE_NAMES[0]]: "^1.0.0", [CORE_NAMES[1]]: "npm:zod@1.0.0" };
    const files = await writeNpmProject(dependencies);
    expect(plan()).toMatchObject({ manager: "npm", packages: dependencies, files });
  });

  it.each(CORE_NAMES)("still refuses an alias of the internal runtime scope under %s", async (name) => {
    await writeNpmProject({ [name]: "npm:@omega/core@1.0.0" });
    expect(refusal()).toContain("the runtime provides every @omega/* package and a deploy never fetches that scope from a registry");
  });

  it("leaves @omega/*-only projects unchanged even with an invalid lockfile", async () => {
    await writeNpmProject({ "@omega/core": "file:../core", "@omega/memory": "workspace:*" });
    await writeFile(path.join(root, "package-lock.json"), "{invalid JSON");
    const { manifest } = readPackageManifest(root);
    const read = vi.spyOn(fs, "readFileSync");
    expect(planInstall(root, manifest)).toBeUndefined();
    expect(planInstall(root, manifest, { runtimeProvidesPublishedCore: false })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(CORE_NAMES)("plans a frozen npm ci install for %s when the runtime does not provide published core (installed CLI)", async (name) => {
    const dependencies = { [name]: "^1.0.0" };
    const files = await writeNpmProject(dependencies);
    const { manifest, problems } = readPackageManifest(root);
    expect(problems).toEqual([]);
    const planned = planInstall(root, manifest, { runtimeProvidesPublishedCore: false })!;
    expect(planned).toEqual({
      manager: "npm", managerVersion: null, lockfile: "package-lock.json", files,
      packages: dependencies, needsGit: false,
      digest: createHash("sha256").update(JSON.stringify(["npm", null, Object.entries(files)])).digest("hex")
    });
  });

  it.each(CORE_NAMES)("falls back to unlocked npm install for %s without a lockfile when the runtime does not provide published core", async (name) => {
    const dependencies = { [name]: "^1.0.0" };
    const packageJson = `${JSON.stringify({ type: "module", dependencies }, null, 2)}\n`;
    await writeFile(path.join(root, "package.json"), packageJson);
    const { manifest, problems } = readPackageManifest(root);
    expect(problems).toEqual([]);
    const planned = planInstall(root, manifest, { runtimeProvidesPublishedCore: false })!;
    expect(planned).toEqual({
      manager: "npm", managerVersion: null, lockfile: null, files: { "package.json": packageJson },
      packages: dependencies, needsGit: false,
      digest: createHash("sha256").update(JSON.stringify(["npm", null, "unlocked", [["package.json", packageJson]]])).digest("hex")
    });
  });

  it.each(CORE_NAMES)("validates specs and lockfile mismatches for %s when the runtime does not provide published core", async (name) => {
    await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { [name]: "workspace:*" } }));
    expect(() => planInstall(root, readPackageManifest(root).manifest, { runtimeProvidesPublishedCore: false }))
      .toThrow(/workspace link/);

    await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { [name]: "^1.0.0" }, packageManager: "pnpm@9.15.9" }));
    expect(() => planInstall(root, readPackageManifest(root).manifest, { runtimeProvidesPublishedCore: false }))
      .toThrow(/has no pnpm lockfile.*pnpm install/);

    await writeNpmProject({ [name]: "^1.0.0" });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { [name]: "^2.0.0" } }));
    expect(() => planInstall(root, readPackageManifest(root).manifest, { runtimeProvidesPublishedCore: false }))
      .toThrow(/package-lock\.json does not match package\.json/);
  });
});

describe("planInstall", () => {
  it.each(["npm", "pnpm", "yarn"] as const)("plans a %s install of the production dependencies, runtime packages pruned from both files", async (manager) => {
    await withLock(manager);
    const planned = plan()!;
    expect(planned).toMatchObject({ manager, lockfile: LOCKS[manager][1], packages: { zod: "^3.23.8" }, needsGit: false });
    expect(planned.managerVersion).toBe({ npm: null, pnpm: "9.15.9", yarn: "1.22.22" }[manager]);
    const pkg = JSON.parse(planned.files["package.json"]!);
    expect(pkg.dependencies).toEqual({ zod: "^3.23.8" });
    expect(pkg.devDependencies).toEqual({ typescript: "^5.8.3" });
    // Overrides of runtime packages point at a checkout the build does not have: gone, with the emptied maps.
    expect(pkg).not.toHaveProperty("overrides");
    expect(pkg).not.toHaveProperty("resolutions");
    expect(pkg).not.toHaveProperty("pnpm");
    const lock = planned.files[LOCKS[manager][1]]!;
    expect(lock).not.toContain("@omega/");
    expect(lock).toContain("zod");
    expect(lock).toContain("typescript");
  });

  it("gives the same digest for the same inputs and a new one when the lockfile changes", async () => {
    await withLock("npm");
    const first = plan()!.digest;
    expect(plan()!.digest).toBe(first);
    await writeFile(path.join(root, "README.md"), "source changes do not touch the dependency layer\n");
    expect(plan()!.digest).toBe(first);
    const lockFile = path.join(root, "package-lock.json");
    const lock = JSON.parse(await readFile(lockFile, "utf8"));
    lock.packages["node_modules/zod"].version = "3.25.75";
    await writeFile(lockFile, JSON.stringify(lock, null, 2));
    expect(plan()!.digest).not.toBe(first);
  });

  it("installs nothing, and needs no lockfile, when every production dependency comes with the runtime", async () => {
    await editPackage((pkg) => { pkg.dependencies = { "@omega/core": "file:../omega/packages/core" }; });
    expect(plan()).toBeUndefined();
    expect(planInstall(root, undefined)).toBeUndefined();
  });

  it("refuses a project with dependencies and no lockfile, naming the command that writes one", () => {
    expect(refusal()).toBe("The project depends on zod but has no lockfile (package-lock.json, pnpm-lock.yaml or yarn.lock), so a deploy cannot " +
      "install exactly what you tested. Run `npm install` to write package-lock.json, then deploy again.");
  });

  it.each([
    ["npm", "npm install"], ["pnpm", "pnpm install"], ["yarn", "yarn install"]
  ] as const)("refuses a %s lockfile that disagrees with package.json, naming %s", async (manager, fix) => {
    await withLock(manager);
    await editPackage((pkg) => { pkg.dependencies.zod = "^3.24.0"; pkg.dependencies.openai = "^4.0.0"; });
    const message = refusal();
    expect(message).toMatch(new RegExp(`^${LOCKS[manager][1].replace(".", "\\.")} does not match package\\.json \\(`));
    expect(message).toContain("openai");
    expect(message).toContain(`Run \`${fix}\` to update the lockfile, then deploy again.`);
  });

  it("refuses a dependency the lockfile still has but package.json dropped (npm and pnpm record the project's own specs)", async () => {
    await withLock("pnpm");
    await editPackage((pkg) => { delete pkg.devDependencies; });
    expect(refusal()).toContain("typescript is in the lockfile's devDependencies but not in package.json");
  });

  it("refuses lockfiles of two managers, and takes the one packageManager names", async () => {
    await withLock("npm");
    await withLock("yarn");
    expect(refusal()).toMatch(/has package-lock\.json and yarn\.lock, lockfiles of more than one package manager.*Run `npm pkg set packageManager=npm@10\.9\.2`/);
    await editPackage((pkg) => { pkg.packageManager = "yarn@1.22.19"; });
    expect(plan()).toMatchObject({ manager: "yarn", managerVersion: "1.22.19", lockfile: "yarn.lock" });
  });

  it("refuses packageManager without that manager's lockfile, and bun", async () => {
    await withLock("npm");
    await editPackage((pkg) => { pkg.packageManager = "pnpm@9.15.9"; });
    expect(refusal()).toContain("package.json says packageManager pnpm, but it has no pnpm lockfile, so a deploy cannot install exactly what you tested. Run `pnpm install`");
    await editPackage((pkg) => { pkg.packageManager = "bun@1.2.0"; });
    expect(refusal()).toContain("packageManager bun");
  });

  it("refuses a Yarn 2+ lockfile, an npm 6 lockfile and a pnpm 7 lockfile with what to run", async () => {
    await writeFile(path.join(root, "yarn.lock"), "__metadata:\n  version: 8\n  cacheKey: 10c0\n");
    expect(refusal()).toContain("yarn.lock was written by Yarn 2 or later");
    expect(refusal()).toContain("Run `npm install --package-lock-only` and remove yarn.lock.");
    await rm(path.join(root, "yarn.lock"));
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 1, dependencies: {} }));
    expect(refusal()).toContain("package-lock.json is lockfileVersion 1, written by npm 6 or older; run `npm install` with npm 7 or later");
    await rm(path.join(root, "package-lock.json"));
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: 5.4\n\nspecifiers:\n  zod: ^3.23.8\n");
    expect(refusal()).toContain("pnpm-lock.yaml is lockfileVersion 5.4, written by pnpm 7 or older");
  });

  it("refuses workspace and local-path dependencies the dependency stage cannot reach, every one at once", async () => {
    await withLock("npm");
    await editPackage((pkg) => { pkg.dependencies["shared-lib"] = "workspace:*"; pkg.dependencies.helpers = "file:../helpers"; });
    try { plan(); expect.unreachable(); } catch (error) {
      expect(error).toBeInstanceOf(DependencyPlanError);
      expect((error as DependencyPlanError).problems).toEqual([
        'helpers is a local path: the dependency stage installs from a registry with package.json and the lockfile only, so publish helpers to a registry the build can reach.',
        'shared-lib is "workspace:*", a workspace link: a deploy installs one project from its registry, so publish shared-lib to a registry the build can reach.'
      ]);
    }
  });

  it("refuses an npm alias of a runtime-provided package, which would fetch the @omega scope from a registry", async () => {
    await withLock("npm");
    await editPackage((pkg) => { pkg.dependencies["omega-core"] = "npm:@omega/core@0.0.1"; pkg.dependencies["zod-alias"] = "npm:zod@3.23.8"; });
    try { plan(); expect.unreachable(); } catch (error) {
      expect((error as DependencyPlanError).problems).toEqual([
        'omega-core is "npm:@omega/core@0.0.1", an alias of @omega/core: the runtime provides every @omega/* package and a deploy never fetches ' +
        "that scope from a registry, so depend on Omega's published package instead, such as @future-agi/omega-core (or remove omega-core), run your package manager's install, then deploy again."
      ]);
    }
  });

  it("installs from npm-shrinkwrap.json when it sits beside package-lock.json, as npm does", async () => {
    // The verifier's pair: the shrinkwrap pins zod 3.24.0, package-lock.json 3.25.76; npm installs the shrinkwrap's.
    await withLock("npm");
    const shrinkwrap = JSON.parse(await readFile(path.join(FIXTURES, LOCKS.npm[0]), "utf8"));
    shrinkwrap.packages["node_modules/zod"].version = "3.24.0";
    await writeFile(path.join(root, "npm-shrinkwrap.json"), JSON.stringify(shrinkwrap, null, 2));
    const planned = plan()!;
    expect(planned).toMatchObject({ manager: "npm", lockfile: "npm-shrinkwrap.json" });
    expect(Object.keys(planned.files).sort()).toEqual(["npm-shrinkwrap.json", "package.json"]);
    expect(JSON.parse(planned.files["npm-shrinkwrap.json"]!).packages["node_modules/zod"].version).toBe("3.24.0");
    await editPackage((pkg) => { pkg.packageManager = "npm@10.9.2"; });
    expect(plan()).toMatchObject({ lockfile: "npm-shrinkwrap.json" });
  });

  it("marks a git dependency, which needs git in the image", async () => {
    await withLock("yarn");
    await editPackage((pkg) => { pkg.dependencies.zod = "github:colinhacks/zod#v3.23.8"; });
    await writeFile(path.join(root, "yarn.lock"), (await readFile(path.join(root, "yarn.lock"), "utf8")).replace("zod@^3.23.8:", '"zod@github:colinhacks/zod#v3.23.8":'));
    expect(plan()).toMatchObject({ needsGit: true });
  });
});
