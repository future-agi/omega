// The runtime image omega deploy stages from a checkout (`pnpm deploy`; agent-server buildRuntimeImage) holds the
// CLI at the top of the staged directory (/srv/omega; a template may copy it, marker included, to /opt/omega): its manifest is
// the workspace CLI's (@omega/cli, bin ./bin/omega.mjs, no release identity) and no workspace is above it. At RC1
// `omega init` refused that CLI ("not omega's own manifest"). The runtime builder now writes a marker beside the
// manifest; only a marked runtime is recognised, and init links the runtime's own copy of @omega/core.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectCliOrigin } from "./cli-origin.js";
import { scaffoldDependencyPlan } from "./scaffold-dependencies.js";

// Spelled out rather than imported so these tests compile, and fail on their assertions, at RC1.
const RUNTIME_IMAGE_MARKER = "omega-runtime-image.json";
const NOT_OMEGA = /is not omega's own manifest \(not a release, the bundle, or an Omega checkout\), so omega cannot tell which release it is\. Reinstall omega\./;

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/**
 * A `pnpm deploy --legacy` runtime at `<root>/omega`: the CLI manifest at the top, every package in
 * node_modules/.pnpm, and @omega/* linked at the top of node_modules (linkOmegaPackages). Returns the
 * directory the CLI's code runs from (dist) and the realpaths of the core and memory copies.
 */
function writeRuntime(root: string, options: { marker?: unknown; memorySpec?: string } = {}): { runtime: string; fromDir: string; coreDir: string; memoryDir: string } {
  const runtime = path.join(root, "omega");
  write(path.join(runtime, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1", bin: { omega: "./bin/omega.mjs" }, dependencies: { "@omega/core": "workspace:*" } }));
  write(path.join(runtime, "dist", "index.js"), "export {};\n");
  const store = path.join(runtime, "node_modules", ".pnpm", "@omega+core@file+packages+core", "node_modules", "@omega");
  write(path.join(store, "core", "package.json"), JSON.stringify({ name: "@omega/core", version: "0.0.1", dependencies: { "@omega/memory": options.memorySpec ?? "workspace:*", zod: "^3.23.8" } }));
  write(path.join(store, "core", "dist", "index.js"), "export {};\n");
  write(path.join(store, "memory", "package.json"), JSON.stringify({ name: "@omega/memory", version: "0.0.1" }));
  mkdirSync(path.join(runtime, "node_modules", "@omega"), { recursive: true });
  // linkOmegaPackages links relatively, so a copied runtime keeps resolving inside itself.
  symlinkSync(path.relative(path.join(runtime, "node_modules", "@omega"), path.join(store, "core")), path.join(runtime, "node_modules", "@omega", "core"), "dir");
  if (options.marker !== undefined) {
    write(path.join(runtime, RUNTIME_IMAGE_MARKER), typeof options.marker === "string" ? options.marker : JSON.stringify(options.marker));
  }
  return { runtime: realpathSync(runtime), fromDir: path.join(runtime, "dist"), coreDir: realpathSync(path.join(store, "core")), memoryDir: realpathSync(path.join(store, "memory")) };
}

const MARKER = { schemaVersion: 1, kind: "omega-runtime-image", source: "checkout", cli: { name: "@omega/cli", version: "0.0.1" } };

describe("omega init in a runtime image staged from a checkout", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-runtime-origin-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("recognises a marked runtime and links its own @omega/core, pinning the @omega closure inside it", () => {
    const { runtime, fromDir, coreDir, memoryDir } = writeRuntime(root, { marker: MARKER });
    const origin = detectCliOrigin(fromDir);
    expect(origin).toEqual({ kind: "runtime-image", root: runtime, coreDir });
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan.rootPackage).toBe("@omega/core");
    expect(plan.packageManager).toBe("pnpm");
    expect(plan.dependencies).toEqual({ "@omega/core": `link:${coreDir}` });
    expect(plan.overrides).toEqual({ "@omega/memory": `link:${memoryDir}` });
    expect(plan.linksLocalCheckout).toBe(true);
    expect(plan.warnings).toEqual([]);
  });

  it("pins an @omega dependency the deployed manifest carries as a plain version, never leaving it to the registry", () => {
    const { fromDir, memoryDir } = writeRuntime(root, { marker: MARKER, memorySpec: "0.0.1" });
    const plan = scaffoldDependencyPlan({ fromDir });
    expect(plan.overrides).toEqual({ "@omega/memory": `link:${memoryDir}` });
  });

  it("refuses, never warns, when an @omega dependency has no copy inside the runtime (a stranger's copy above it is not linked)", () => {
    for (const memorySpec of ["workspace:*", "0.0.1"]) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      const { runtime, fromDir } = writeRuntime(root, { marker: MARKER, memorySpec });
      rmSync(path.join(runtime, "node_modules", ".pnpm", "@omega+core@file+packages+core", "node_modules", "@omega", "memory"), { recursive: true, force: true });
      expect(() => scaffoldDependencyPlan({ fromDir })).toThrow(/depends on @omega\/memory@.*but no copy of @omega\/memory is inside it.*Rebuild the runtime image\./);
      write(path.join(root, "node_modules", "@omega", "memory", "package.json"), JSON.stringify({ name: "@omega/memory", version: "99.99.99" }));
      expect(() => scaffoldDependencyPlan({ fromDir })).toThrow(/is outside it\).*Rebuild the runtime image\./);
    }
  });

  it("a runtime copied to another directory, marker included, is still recognised there", () => {
    const { runtime } = writeRuntime(path.join(root, "srv"), { marker: MARKER });
    const moved = path.join(root, "opt", "omega");
    cpSync(runtime, moved, { recursive: true, verbatimSymlinks: true });
    const realMoved = realpathSync(moved);
    const origin = detectCliOrigin(path.join(moved, "dist"));
    expect(origin.kind).toBe("runtime-image");
    expect(origin).toMatchObject({ root: realMoved });
    expect((origin as { coreDir: string }).coreDir.startsWith(`${realMoved}${path.sep}`)).toBe(true);
    const plan = scaffoldDependencyPlan({ fromDir: path.join(moved, "dist") });
    expect(Object.values(plan.overrides).every((spec) => spec.startsWith(`link:${realMoved}${path.sep}`))).toBe(true);
  });

  it("a copy WITHOUT the marker refuses with the RC1 message", () => {
    const { runtime } = writeRuntime(path.join(root, "srv"), { marker: MARKER });
    const moved = path.join(root, "opt", "omega");
    cpSync(runtime, moved, { recursive: true, verbatimSymlinks: true });
    rmSync(path.join(moved, RUNTIME_IMAGE_MARKER));
    expect(() => detectCliOrigin(path.join(moved, "dist"))).toThrow(NOT_OMEGA);
  });

  it("an OMEGA_INIT_CORE_DEPENDENCY override still wins under the workspace name, as in a checkout", () => {
    const { fromDir } = writeRuntime(root, { marker: MARKER });
    const plan = scaffoldDependencyPlan({ fromDir, override: "file:/pinned/core" });
    expect(plan.dependencies).toEqual({ "@omega/core": "file:/pinned/core" });
    expect(plan.overrides).toEqual({});
  });

  it("WITHOUT the marker the same layout still refuses with the RC1 message (no widening)", () => {
    const { fromDir } = writeRuntime(root);
    expect(() => detectCliOrigin(fromDir)).toThrow(NOT_OMEGA);
    expect(() => scaffoldDependencyPlan({ fromDir })).toThrow(NOT_OMEGA);
  });

  it("a marker that does not match the CLI beside it refuses", () => {
    for (const marker of ["{not json", { ...MARKER, kind: "something-else" }, { ...MARKER, cli: { name: "@omega/cli", version: "9.9.9" } }, { ...MARKER, cli: { name: "@other/cli", version: "0.0.1" } }, { ...MARKER, cli: { name: "@omega/cli" } }, []]) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      const { fromDir } = writeRuntime(root, { marker });
      expect(() => detectCliOrigin(fromDir)).toThrow(/does not describe the omega CLI beside it/);
    }
  });

  it("a marker cannot vouch for a CLI manifest with no release version", () => {
    for (const version of [undefined, null, 1, "", "latest"]) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      const { runtime, fromDir } = writeRuntime(root, { marker: { ...MARKER, cli: { name: "@omega/cli", version } } });
      const manifest = JSON.parse(readFileSync(path.join(runtime, "package.json"), "utf8")) as Record<string, unknown>;
      if (version === undefined) delete manifest["version"]; else manifest["version"] = version;
      writeFileSync(path.join(runtime, "package.json"), JSON.stringify(manifest));
      expect(() => detectCliOrigin(fromDir)).toThrow(/does not describe the omega CLI beside it/);
    }
  });

  it("a marked runtime whose @omega/core is missing or resolves outside it refuses", () => {
    const missing = writeRuntime(path.join(root, "a"), { marker: MARKER });
    rmSync(path.join(missing.runtime, "node_modules", "@omega", "core"));
    expect(() => detectCliOrigin(missing.fromDir)).toThrow(/is not that runtime's own @omega\/core/);

    const outside = writeRuntime(path.join(root, "b"), { marker: MARKER });
    rmSync(path.join(outside.runtime, "node_modules", "@omega", "core"));
    write(path.join(root, "stranger", "core", "package.json"), JSON.stringify({ name: "@omega/core", version: "99.99.99" }));
    symlinkSync(path.join(root, "stranger", "core"), path.join(outside.runtime, "node_modules", "@omega", "core"), "dir");
    expect(() => detectCliOrigin(outside.fromDir)).toThrow(/is not that runtime's own @omega\/core/);
  });

  it("the marker name is the one agent-server's runtime builder writes", () => {
    const source = readFileSync(fileURLToPath(new URL("../../agent-server/src/deploy/runtime-source.ts", import.meta.url)), "utf8");
    expect(source).toContain(`export const RUNTIME_IMAGE_MARKER = "${RUNTIME_IMAGE_MARKER}";`);
    expect(source).toContain('kind: "omega-runtime-image"');
    expect(existsSync(fileURLToPath(new URL("../../agent-server/src/deploy/runtime-image.ts", import.meta.url)))).toBe(true);
  });
});
