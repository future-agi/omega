import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withInitPnpmLockfile } from "./init-command.js";
import { initPnpmLockfile } from "./init-pnpm-lockfile.js";

// The pnpm-lock.yaml omega init writes copies its registry entries from one lockfile only: the one at the linked checkout's own
// root. Synthetic checkouts in a temp folder; the integrity values are marker strings, not real hashes.

const DEV = { "@types/node": "^22.15.21", tsx: "^4.19.4", typescript: "^5.8.3" } as const;

/** A v9 lockfile locking the dev tools; `marker` goes into every integrity value, so a test can tell which file was copied. */
function lockfile(marker: string, edit: (lines: string[]) => string[] = (lines) => lines): string {
  return edit([
    "lockfileVersion: '9.0'", "", "settings:", "  autoInstallPeers: true", "  excludeLinksFromLockfile: false", "",
    "importers:", "", "  .: {}", "",
    "packages:", "",
    "  '@types/node@22.19.19':", `    resolution: {integrity: sha512-${marker}types}`, "",
    "  tsx@4.20.3:", `    resolution: {integrity: sha512-${marker}tsx}`, "    hasBin: true", "",
    "  typescript@5.9.2:", `    resolution: {integrity: sha512-${marker}typescript}`, "    hasBin: true", "",
    "  undici-types@6.21.0:", `    resolution: {integrity: sha512-${marker}undici}`, "",
    "snapshots:", "",
    "  '@types/node@22.19.19':", "    dependencies:", "      undici-types: 6.21.0", "",
    "  tsx@4.20.3: {}", "",
    "  typescript@5.9.2: {}", "",
    "  undici-types@6.21.0: {}", ""
  ]).join("\n");
}

let root: string, checkout: string, core: string, project: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-init-lockfile-")));
  checkout = path.join(root, "parent", "checkout");
  core = path.join(checkout, "packages", "core");
  project = path.join(root, "project");
  mkdirSync(core, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(core, "package.json"), JSON.stringify({ name: "@omega/core" }));
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function lock(dependencies: Record<string, string> = { "@omega/core": `link:${core}` }, overrides: Record<string, string> = {}): string | undefined {
  return initPnpmLockfile({ projectDir: project, checkoutRoot: checkout, dependencies, devDependencies: DEV, overrides });
}

describe("the init lockfile is read from the linked checkout's own root", () => {
  it("copies the checkout's own lockfile entries", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker"));
    const written = lock();
    expect(written).toContain("sha512-checkoutmarkertsx");
    expect(written).toContain(`version: "link:${path.relative(project, core).split(path.sep).join("/")}"`);
  });
  it("gives no lockfile for a checkout without one, even with a lockfile planted in a parent folder", () => {
    writeFileSync(path.join(root, "parent", "pnpm-lock.yaml"), lockfile("plantedmarker"));
    expect(lock()).toBeUndefined();
  });
  it("reads the checkout's lockfile, not one planted above a core linked from outside the checkout", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker"));
    const outside = path.join(root, "elsewhere", "pkg", "core");
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(root, "elsewhere", "pnpm-lock.yaml"), lockfile("plantedmarker"));
    const written = lock({ "@omega/core": `link:${outside}` }, { "@omega/core": `link:${outside}` });
    expect(written).toContain("sha512-checkoutmarkertsx");
    expect(written).not.toContain("plantedmarker");
  });
  it.skipIf(process.platform === "win32")("gives no lockfile, and does not wait, where the checkout's pnpm-lock.yaml is a FIFO", () => {
    expect(spawnSync("mkfifo", [path.join(checkout, "pnpm-lock.yaml")]).status).toBe(0);
    expect(lock()).toBeUndefined();
  });
  it("gives no lockfile where the checkout's pnpm-lock.yaml is a symlink to a file outside it", () => {
    writeFileSync(path.join(root, "parent", "elsewhere-lock.yaml"), lockfile("plantedmarker"));
    symlinkSync(path.join(root, "parent", "elsewhere-lock.yaml"), path.join(checkout, "pnpm-lock.yaml"));
    expect(lock()).toBeUndefined();
  });
});

/** The .npmrc a scaffold gets without a lockfile: the frozen first install turned off. */
const FALLBACK_NPMRC = { path: ".npmrc", content: "# Written by omega init.\nfrozen-lockfile=false\nupdate-notifier=false\n" };

/** The scaffold's files after the lockfile step, for a plan linking the synthetic checkout's core. */
function scaffold(dependencies: Record<string, string> = { "@omega/core": `link:${core}` }): Array<{ readonly path: string; readonly content: string }> {
  const files = [{ path: "package.json", content: "{}" }, FALLBACK_NPMRC, { path: "pnpm-workspace.yaml", content: "packages: []\n" }];
  withInitPnpmLockfile(files, project, { rootPackage: "@omega/core", packageManager: "pnpm", dependencies, overrides: {},
    linksLocalCheckout: true, checkoutRoot: checkout, warnings: [] });
  return files;
}

/**
 * Replaces the tsx snapshot (`tsx@4.20.3: {}`) with one that depends on `name` at `version`, and adds that dependency's own
 * package and snapshot entries, so each case is refused by its own check and not by a missing entry.
 */
const tsxDependsOn = (name: string, version: string) => (lines: string[]): string[] => {
  const key = `'${name}@${version.replace(/^'|'$/gu, "")}'`, packageKey = key.replace(/\(.*\)'$/u, "'");
  return lines.flatMap((line) => line === "  tsx@4.20.3: {}" ? ["  tsx@4.20.3:", "    dependencies:", `      ${name}: ${version}`, "", `  ${key}: {}`]
    : line === "packages:" ? [line, "", `  ${packageKey}:`, "    resolution: {integrity: sha512-checkoutmarkerdependency}"] : [line]);
};

describe("each lockfile the scaffold cannot copy exactly gives the old .npmrc and no lockfile", () => {
  function expectFallback(dependencies?: Record<string, string>): void {
    expect(lock(dependencies)).toBeUndefined();
    const files = scaffold(dependencies);
    expect(files.map((file) => file.path)).not.toContain("pnpm-lock.yaml");
    expect(files.find((file) => file.path === ".npmrc")).toEqual(FALLBACK_NPMRC);
  }
  it("a copyable checkout lockfile gives a lockfile and the frozen .npmrc (the control)", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker"));
    const files = scaffold();
    expect(files.map((file) => file.path)).toContain("pnpm-lock.yaml");
    expect(files.find((file) => file.path === ".npmrc")?.content).not.toContain("frozen-lockfile=false");
  });
  it("a dependency on a patched package (patch_hash)", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker", tsxDependsOn("esbuild", "0.25.0(patch_hash=syntheticmarker)")));
    expectFallback();
  });
  it("a dependency with a link: value", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker", tsxDependsOn("local-helper", "link:../helper")));
    expectFallback();
  });
  it("a dependency with a file: value", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker", tsxDependsOn("local-helper", "file:../helper.tgz")));
    expectFallback();
  });
  it("a dependency line the reader cannot parse (a quoted value with a space)", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker", tsxDependsOn("local-helper", "'file:a b'")));
    expectFallback();
  });
  it("a checkout lockfile that is not version 9", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker", (lines) => ["lockfileVersion: '6.0'", ...lines.slice(1)]));
    expectFallback();
  });
  it("a checkout with no lockfile", () => {
    expectFallback();
  });
  it("a range none of the locked versions meets", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker", (lines) => lines.map((line) => line.replace("typescript@5.9.2", "typescript@4.9.5"))));
    expectFallback();
  });
  it("a core spec that is not link: (a file: spec)", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker"));
    expect(lock({ "@omega/core": `file:${core}` })).toBeUndefined();
  });
  it("a link on another drive (simulated: no relative path from the project to the core)", () => {
    writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker"));
    const relative = path.relative.bind(path);
    vi.spyOn(path, "relative").mockImplementation((from, to) => to === core ? path.join(path.sep, "other-drive", "core") : relative(from, to));
    expectFallback();
  });
});

describe("each copied package resolves from the registry by its integrity alone", () => {
  const withResolution = (key: string, resolution: string) => (lines: string[]): string[] => {
    const at = lines.indexOf(`  ${key}:`, lines.indexOf("packages:"));
    return lines.map((line, index) => index === at + 1 ? `    resolution: ${resolution}` : line);
  };
  for (const [label, key, resolution] of [
    ["a tarball resolution", "tsx@4.20.3", "{tarball: https://registry.invalid/tsx/-/tsx-4.20.3.tgz}"],
    ["a git resolution", "tsx@4.20.3", "{commit: 0123456789abcdef0123456789abcdef01234567, repo: https://git.invalid/tsx.git, type: git}"],
    ["a directory resolution", "tsx@4.20.3", "{directory: ../tsx, type: directory}"],
    ["an integrity with a tarball beside it", "tsx@4.20.3", "{integrity: sha512-checkoutmarkertsx, tarball: https://registry.invalid/tsx.tgz}"],
    ["a dependency's tarball resolution", "undici-types@6.21.0", "{tarball: file:../undici-types.tgz}"]
  ] as const) {
    it(`gives the old .npmrc and no lockfile for ${label}`, () => {
      writeFileSync(path.join(checkout, "pnpm-lock.yaml"), lockfile("checkoutmarker", withResolution(key, resolution)));
      expect(lock()).toBeUndefined();
      const files = scaffold();
      expect(files.map((file) => file.path)).not.toContain("pnpm-lock.yaml");
      expect(files.find((file) => file.path === ".npmrc")).toEqual(FALLBACK_NPMRC);
    });
  }
});
