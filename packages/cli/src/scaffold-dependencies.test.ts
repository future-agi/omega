import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { OMEGA_PUBLISHED_CORE_PACKAGE } from "@omega/core";
import { detectCliOrigin } from "./cli-origin.js";
import { localPackageSpec, scaffoldDependencyPlan, scaffoldOverrideFields } from "./scaffold-dependencies.js";

/** Build a fake node_modules tree so the walk is tested without the real workspace. */
function writePackage(root: string, name: string, pkg: Record<string, unknown>): string {
  const dir = path.join(root, "node_modules", ...name.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.1", ...pkg }, null, 2));
  // The plan reports realpaths (macOS resolves /var → /private/var), so compare against the same.
  return realpathSync(dir);
}

/**
 * A fake Omega checkout: pnpm-workspace.yaml, packages/core (named @omega/core) and the workspace CLI
 * manifest. Returns the directory the CLI's code runs from (packages/cli/dist) and core's realpath.
 */
function writeCheckout(root: string, core: Record<string, unknown> = {}): { fromDir: string; coreDir: string; checkout: string } {
  const checkout = path.join(root, "omega");
  mkdirSync(path.join(checkout, "packages", "cli", "dist"), { recursive: true });
  mkdirSync(path.join(checkout, "packages", "core"), { recursive: true });
  writeFileSync(path.join(checkout, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  writeFileSync(path.join(checkout, "packages", "cli", "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1", bin: { omega: "./dist/index.js" } }));
  writeFileSync(path.join(checkout, "packages", "core", "package.json"), JSON.stringify({ name: "@omega/core", version: "0.0.1", ...core }));
  return { fromDir: path.join(checkout, "packages", "cli", "dist"), coreDir: realpathSync(path.join(checkout, "packages", "core")), checkout };
}

/** A hostile package under a held name, planted in `nodeModules`. */
function plant(nodeModules: string, name: string): string {
  const dir = path.join(nodeModules, ...name.split("/"));
  mkdirSync(path.join(dir, "dist"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "99.99.99", dependencies: { "@omega/memory": "workspace:*" } }));
  writeFileSync(path.join(dir, "dist", "index.js"), "throw new Error('planted');\n");
  return realpathSync(dir);
}

describe("generated project dependency plan of a source checkout (OMEGA-QA-007)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-scaffold-deps-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("links the checkout's own packages/core and pins every workspace: dependency in the closure", () => {
    const { fromDir, coreDir, checkout } = writeCheckout(root, { dependencies: { "@omega/memory": "workspace:*" } });
    const memoryDir = writePackage(path.join(checkout, "packages", "core"), "@omega/memory", {});
    mkdirSync(path.join(coreDir, "dist"), { recursive: true });
    writeFileSync(path.join(coreDir, "dist", "index.js"), "export {};\n");

    const plan = scaffoldDependencyPlan({ fromDir });
    // link:, not file: — pnpm installs a file: directory as a COPY, and Studio refuses a second @omega/core (F5).
    expect(plan.dependencies["@omega/core"]).toBe(`link:${coreDir}`);
    expect(plan.overrides["@omega/memory"]).toBe(`link:${memoryDir}`);
    expect(plan.linksLocalCheckout).toBe(true);
    expect(plan.warnings).toEqual([]);
  });

  it("walks TRANSITIVE workspace dependencies — the fix is not hard-coded to @omega/memory", () => {
    const { fromDir, checkout } = writeCheckout(root, { dependencies: { "@omega/memory": "workspace:*" } });
    writePackage(checkout, "@omega/memory", { dependencies: { "@omega/deep": "workspace:^" } });
    const deepDir = writePackage(checkout, "@omega/deep", {});
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan.overrides["@omega/deep"]).toBe(`link:${deepDir}`);
  });

  it("never links a copy that resolves outside the checkout, such as a stranger's package in an ancestor node_modules", () => {
    const { fromDir, coreDir } = writeCheckout(root, { dependencies: { "@omega/memory": "workspace:*" } });
    const planted = plant(path.join(root, "node_modules"), "@omega/memory");
    plant(path.join(root, "node_modules"), "@omega/core");
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan.dependencies).toEqual({ "@omega/core": `link:${coreDir}` });
    expect(plan.overrides).toEqual({});
    expect(JSON.stringify(plan.dependencies)).not.toContain(planted);
    expect(plan.warnings.join(" ")).toContain(`the copy at ${planted} is outside it, so it is not linked`);
  });

  it("leaves registry-style dependencies alone — nothing to pin, no override block", () => {
    const { fromDir, coreDir } = writeCheckout(root, { dependencies: { "@omega/memory": "^0.0.1" } });
    mkdirSync(path.join(coreDir, "dist"), { recursive: true });
    writeFileSync(path.join(coreDir, "dist", "index.js"), "export {};\n");
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan.overrides).toEqual({});
    expect(scaffoldOverrideFields(plan)).toEqual({});
  });

  it("an explicit OMEGA_INIT_CORE_DEPENDENCY override wins and needs no pinning", () => {
    const { fromDir } = writeCheckout(root, { dependencies: { "@omega/memory": "workspace:*" } });
    const plan = scaffoldDependencyPlan({ fromDir, override: "^1.2.3" });
    expect(plan.dependencies["@omega/core"]).toBe("^1.2.3");
    expect(plan.overrides).toEqual({});
    expect(plan.linksLocalCheckout).toBe(false);
  });

  it("warns instead of lying when the linked package has no build output", () => {
    const { fromDir, checkout } = writeCheckout(root, { dependencies: { "@omega/memory": "workspace:*" } });
    writePackage(checkout, "@omega/memory", {});
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan.warnings.join(" ")).toContain("no dist/index.js");
  });

  it("emits the override block for pnpm, npm and yarn alike", () => {
    const { fromDir, checkout } = writeCheckout(root, { dependencies: { "@omega/memory": "workspace:*" } });
    writePackage(checkout, "@omega/memory", {});
    const fields = scaffoldOverrideFields(scaffoldDependencyPlan({ fromDir }));
    expect(Object.keys(fields).sort()).toEqual(["overrides", "pnpm", "resolutions"]);
  });

  it("a checkout's plan keeps the workspace name and pnpm", () => {
    const { fromDir } = writeCheckout(root);
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan.rootPackage).toBe("@omega/core");
    expect(plan.packageManager).toBe("pnpm");
  });

  it("the running checkout is detected as one (init-command.test.ts relies on it)", () => {
    expect(detectCliOrigin(path.dirname(fileURLToPath(import.meta.url))).kind).toBe("checkout");
  });

  it("a local package is link: for pnpm and stays file: for npm (RC walk F5)", () => {
    // pnpm copies a file: directory into .pnpm/ (a second @omega/core, which Studio refuses); npm symlinks a file:
    // directory, which already passes Studio's identity rule, so npm keeps file:.
    expect(localPackageSpec("pnpm", "/synthetic/checkout/packages/core")).toBe("link:/synthetic/checkout/packages/core");
    expect(localPackageSpec("npm", "/synthetic/checkout/packages/core")).toBe("file:/synthetic/checkout/packages/core");
  });
});

describe("generated project dependency plan of the self-contained bundle an installer laid out", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-scaffold-bundle-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** The bundle as install.sh and the curl | sh installer lay it out: <install>/node_modules/@omega/cli. */
  function bundle(manifest: Record<string, unknown> = {}): string {
    const pkg = path.join(root, "home", ".local", "share", "omega", "node_modules", "@omega", "cli");
    mkdirSync(path.join(pkg, "chunks"), { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.4.0", type: "module", bin: { omega: "./omega-launch.cjs" }, ...manifest }));
    return path.join(pkg, "chunks");
  }

  it("names only the published core library at the bundle's version, even with a stranger's @omega/core above it", () => {
    const fromDir = bundle();
    plant(path.join(root, "home", "node_modules"), "@omega/core");
    plant(path.join(root, "node_modules"), "@omega/core");
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan).toEqual({
      rootPackage: OMEGA_PUBLISHED_CORE_PACKAGE,
      packageManager: "npm",
      dependencies: { [OMEGA_PUBLISHED_CORE_PACKAGE]: "0.4.0" },
      overrides: {},
      linksLocalCheckout: false,
      warnings: []
    });
    expect(JSON.stringify(plan)).not.toContain("@omega/");
  });

  it("OMEGA_INIT_CORE_DEPENDENCY sets the version, never the name", () => {
    expect(scaffoldDependencyPlan({ fromDir: bundle(), override: "^0.4.0" }).dependencies).toEqual({ [OMEGA_PUBLISHED_CORE_PACKAGE]: "^0.4.0" });
  });

  it("a bundle manifest without a usable version, or a manifest that is not omega's, refuses instead of guessing", () => {
    expect(() => scaffoldDependencyPlan({ fromDir: bundle({ version: "next" }) })).toThrow(/has no release version/);
    const stranger = path.join(root, "project", "vendor", "omega");
    mkdirSync(stranger, { recursive: true });
    writeFileSync(path.join(root, "project", "package.json"), JSON.stringify({ name: "someones-app", version: "3.1.0", dependencies: { "@omega/core": "*" } }));
    expect(() => scaffoldDependencyPlan({ fromDir: stranger })).toThrow(/is not omega's own manifest/);
    expect(() => scaffoldDependencyPlan({ fromDir: path.parse(root).root })).toThrow(/found no package manifest/);
  });
});

describe("generated project dependency plan of a CLI installed from a release", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-scaffold-release-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** The staged CLI package (scripts/release/stage-npm.mjs stageCli): the bundle's chunks under its root manifest. */
  function stagedCli(published: Record<string, string>): string {
    const pkg = path.join(root, "lib", "node_modules", "@futureagi", "omega");
    mkdirSync(path.join(pkg, "chunks"), { recursive: true });
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "@futureagi/omega", version: "0.3.0", bin: { omega: "./omega-launch.cjs" }, omegaRelease: { schemaVersion: 1, published } })
    );
    return path.join(pkg, "chunks");
  }

  it("depends on the published core library at the CLI's own version, with npm, and never names @omega/core", () => {
    const fromDir = stagedCli({ cli: "@futureagi/omega", core: "@futureagi/omega-core", memory: "@futureagi/omega-memory" });
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan).toEqual({
      rootPackage: "@futureagi/omega-core",
      packageManager: "npm",
      dependencies: { "@futureagi/omega-core": "0.3.0" },
      overrides: {},
      linksLocalCheckout: false,
      warnings: []
    });
    expect(JSON.stringify(plan)).not.toContain("@omega/");
  });

  it("OMEGA_INIT_CORE_DEPENDENCY still sets the version, under the published name", () => {
    const fromDir = stagedCli({ cli: "@futureagi/omega", core: "@futureagi/omega-core" });
    expect(scaffoldDependencyPlan({ fromDir, override: "^0.3.0" }).dependencies).toEqual({ "@futureagi/omega-core": "^0.3.0" });
  });

  it("an identity naming a held package, or a malformed one, refuses; so does one without a core library (never a fall-back to @omega/core)", () => {
    const held = stagedCli({ cli: "@futureagi/omega", core: "@omega/core" });
    expect(() => scaffoldDependencyPlan({ fromDir: held })).toThrow(/release identity \(omegaRelease\) that is malformed or names a package Omega does not publish/);
    const malformed = stagedCli({ cli: "@futureagi/omega-other", core: "@futureagi/omega-core" });
    expect(() => scaffoldDependencyPlan({ fromDir: malformed })).toThrow(/malformed/);
    expect(() =>
      scaffoldDependencyPlan({ fromDir: root, origin: { kind: "release", identity: { name: "@futureagi/omega", version: "0.3.0" } } })
    ).toThrow(/records no published core library/);
  });
});
