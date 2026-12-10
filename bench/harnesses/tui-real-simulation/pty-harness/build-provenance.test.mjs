import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, relative, resolve } from "node:path";

import {
  bindBuildProvenanceBoundary,
  BUILD_PROVENANCE_BOUNDARY_KIND,
  buildProvenance,
  GIT_SOURCE_PROVENANCE_KIND,
  PROVENANCE_TARGETS,
  resetBuildProvenanceCache,
  RUNTIME_PACKAGE_CLOSURE_KIND,
} from "./build-provenance.mjs";

const PACKAGE_GRAPH = {
  "@omega/cli": {
    dir: "packages/cli",
    dependencies: {
      "@omega/agent-harness": "workspace:*",
      "@omega/browser-tools-provider": "workspace:*",
      "@omega/core": "workspace:*",
    },
  },
  "@omega/agent-harness": { dir: "packages/agent-harness", dependencies: {} },
  "@omega/browser-tools-provider": { dir: "packages/browser-tools-provider", dependencies: {} },
  "@omega/core": {
    dir: "packages/core",
    dependencies: { "@omega/memory": "workspace:*" },
  },
  "@omega/memory": { dir: "packages/memory", dependencies: {} },
};

const temporaryRoots = [];

function temporaryRoot(prefix) {
  const root = mkdtempSync(resolve(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

test.after(() => {
  resetBuildProvenanceCache();
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

function fakeTree(contents) {
  const root = temporaryRoot("provenance-");
  for (const [name, entry] of Object.entries(PACKAGE_GRAPH)) {
    const path = resolve(root, entry.dir, "package.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ name, dependencies: entry.dependencies }));
  }
  for (const [target, value] of Object.entries(contents)) {
    const path = resolve(root, target);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  }
  return root;
}

function canonicalLauncher(root, relativePath = "omega-pinned") {
  const launcher = resolve(root, relativePath);
  mkdirSync(dirname(launcher), { recursive: true });
  symlinkSync(resolve(root, "packages/cli/dist/index.js"), launcher);
  return launcher;
}

const FULL = {
  ...Object.fromEntries(PROVENANCE_TARGETS.map((target, index) => [target, `build-${index}`])),
  "packages/agent-harness/dist/agent.js": "agent-subpath",
  "packages/memory/dist/index.js": "transitive-memory",
};

const CLEAN_SOURCE = Object.freeze({
  kind: GIT_SOURCE_PROVENANCE_KIND,
  commit: "1".repeat(40),
  clean: true,
  dirtyPathCount: 0,
  complete: true,
});

function provenance(root, options = {}) {
  return buildProvenance(root, {
    gitSource: () => CLEAN_SOURCE,
    ...options,
  });
}

test("the same bytes and source commit are the same build", () => {
  resetBuildProvenanceCache();
  const first = provenance(fakeTree(FULL), { env: {} });
  resetBuildProvenanceCache();
  const second = provenance(fakeTree(FULL), { env: {} });
  assert.equal(first.digest, second.digest);
  assert.equal(first.complete, true);
  assert.equal(first.source.commit, CLEAN_SOURCE.commit);
});

test("a rebuild that changes one dist changes the digest", () => {
  resetBuildProvenanceCache();
  const before = provenance(fakeTree(FULL), { env: {} });
  resetBuildProvenanceCache();
  const after = provenance(fakeTree({
    ...FULL,
    "packages/core/dist/index.js": "build-core-rebuilt",
  }), { env: {} });
  assert.notEqual(before.digest, after.digest);
});

test("the complete transitive dist closure includes browser tools and non-entrypoint files", () => {
  resetBuildProvenanceCache();
  const root = fakeTree(FULL);
  const before = provenance(root, { env: {} });
  assert.equal(before.runtimePackages.kind, RUNTIME_PACKAGE_CLOSURE_KIND);
  assert.equal(before.runtimePackages.complete, true);
  assert.equal(
    before.runtimePackages.packages.some(({ name }) => name === "@omega/browser-tools-provider"),
    true,
  );
  assert.equal(
    before.runtimePackages.packages.some(({ name }) => name === "@omega/memory"),
    true,
    "workspace dependencies of dependencies must be bound",
  );

  writeFileSync(resolve(root, "packages/agent-harness/dist/agent.js"), "changed-subpath");
  resetBuildProvenanceCache();
  assert.notEqual(provenance(root, { env: {} }).digest, before.digest);

  writeFileSync(resolve(root, "packages/agent-harness/dist/agent.js"), "agent-subpath");
  writeFileSync(resolve(root, "packages/memory/dist/index.js"), "changed-transitive-memory");
  resetBuildProvenanceCache();
  assert.notEqual(provenance(root, { env: {} }).digest, before.digest);
});

test("the runtime closure fails closed on a missing workspace dependency or browser provider", () => {
  const missingDependency = fakeTree(FULL);
  const coreManifest = resolve(missingDependency, "packages/core/package.json");
  writeFileSync(coreManifest, JSON.stringify({
    name: "@omega/core",
    dependencies: { "@omega/not-present": "workspace:*" },
  }));
  resetBuildProvenanceCache();
  const missing = provenance(missingDependency, { env: {} });
  assert.equal(missing.runtimePackages.complete, false);
  assert.equal(missing.complete, false);

  const missingBrowser = fakeTree(FULL);
  const cliManifest = resolve(missingBrowser, "packages/cli/package.json");
  writeFileSync(cliManifest, JSON.stringify({
    name: "@omega/cli",
    dependencies: {
      "@omega/agent-harness": "workspace:*",
      "@omega/core": "workspace:*",
    },
  }));
  resetBuildProvenanceCache();
  const browserless = provenance(missingBrowser, { env: {} });
  assert.equal(browserless.runtimePackages.complete, false);
  assert.equal(browserless.complete, false);
});

test("changing only the Git commit changes the build identity", () => {
  const root = fakeTree(FULL);
  resetBuildProvenanceCache();
  const before = provenance(root, { env: {} });
  resetBuildProvenanceCache();
  const after = provenance(root, {
    env: {},
    gitSource: () => ({ ...CLEAN_SOURCE, commit: "2".repeat(40) }),
  });
  assert.notEqual(after.digest, before.digest);
});

test("dirty source is bound and visible without making readable dists incomplete", () => {
  const root = fakeTree(FULL);
  resetBuildProvenanceCache();
  const clean = provenance(root, { env: {} });
  resetBuildProvenanceCache();
  const dirty = provenance(root, {
    env: {},
    gitSource: () => ({ ...CLEAN_SOURCE, clean: false, dirtyPathCount: 2 }),
  });
  assert.notEqual(dirty.digest, clean.digest);
  assert.equal(dirty.complete, true);
  assert.equal(dirty.source.clean, false);
  assert.equal(dirty.source.dirtyPathCount, 2);
});

test("touching a file is not a rebuild — identity is content, not mtime", () => {
  resetBuildProvenanceCache();
  const root = fakeTree(FULL);
  const first = provenance(root, { env: {} });
  resetBuildProvenanceCache();
  const touched = resolve(root, PROVENANCE_TARGETS[0]);
  const future = new Date(Date.now() + 86_400_000);
  utimesSync(touched, future, future);
  const second = provenance(root, { env: {} });
  assert.equal(first.digest, second.digest);
  const coreBefore = first.components.find(({ path }) => path === "packages/core/dist");
  const coreAfter = second.components.find(({ path }) => path === "packages/core/dist");
  assert.notEqual(coreBefore.modified, coreAfter.modified);
});

test("a missing dist is recorded, never thrown, and marks identity incomplete", () => {
  resetBuildProvenanceCache();
  const partial = { ...FULL };
  delete partial["packages/core/dist/index.js"];
  const value = provenance(fakeTree(partial), { env: {} });
  assert.equal(value.complete, false);
  const core = value.components.find(({ path }) => path === "packages/core/dist");
  assert.equal(core.sha256, "unreadable");
  assert.equal(typeof value.digest, "string");
});

test("every row stamp remeasures and detects a mid-campaign rebuild without a cache reset", () => {
  resetBuildProvenanceCache();
  const root = fakeTree(FULL);
  const first = provenance(root, { env: {} });
  writeFileSync(resolve(root, PROVENANCE_TARGETS[0]), "rebuilt-mid-shard");
  assert.notEqual(provenance(root, { env: {} }).digest, first.digest);
});

test("a mutation during a child run invalidates the pre-spawn build boundary", () => {
  const root = fakeTree(FULL);
  const beforeSpawn = provenance(root, { env: {} });
  writeFileSync(resolve(root, "packages/browser-tools-provider/dist/index.js"), "mutated-during-run");
  const afterSettle = provenance(root, { env: {} });
  const drifted = bindBuildProvenanceBoundary(beforeSpawn, afterSettle);
  assert.equal(drifted.kind, "omega-campaign-build-provenance/v1");
  assert.equal(drifted.digest, beforeSpawn.digest);
  assert.equal(drifted.complete, false);
  assert.deepEqual(drifted.boundary, {
    kind: BUILD_PROVENANCE_BOUNDARY_KIND,
    stable: false,
    beforeDigest: beforeSpawn.digest,
    afterDigest: afterSettle.digest,
  });

  const stableStart = provenance(root, { env: {} });
  const stableEnd = provenance(root, { env: {} });
  const stable = bindBuildProvenanceBoundary(stableStart, stableEnd);
  assert.equal(stable.complete, true);
  assert.equal(stable.boundary.stable, true);
});

test("the real tree reports commit-aware browser-inclusive identity", () => {
  resetBuildProvenanceCache();
  const value = buildProvenance(resolve(import.meta.dirname, "../../../.."), { env: {} });
  assert.equal(value.kind, "omega-campaign-build-provenance/v1");
  assert.match(value.digest, /^[0-9a-f]{16}$/u);
  assert.match(value.source.commit, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
  assert.equal(value.runtimePackages.complete, true);
  assert.equal(
    value.runtimePackages.packages.some(({ name }) => name === "@omega/browser-tools-provider"),
    true,
  );
});

test("a pinned launcher makes its own tree the measured build", () => {
  resetBuildProvenanceCache();
  const repo = fakeTree(FULL);
  const pin = fakeTree({ ...FULL, "packages/core/dist/index.js": "pinned-core" });
  const launcher = canonicalLauncher(pin);
  let observedSourceRoot;
  const value = buildProvenance(repo, {
    env: { OMEGA_BIN: launcher },
    gitSource: (root) => {
      observedSourceRoot = root;
      return CLEAN_SOURCE;
    },
  });
  assert.equal(value.pinned, true);
  assert.equal(value.launcherBound, true);
  assert.equal(value.root, realpathSync(pin));
  assert.equal(observedSourceRoot, realpathSync(pin));
  const core = value.components.find(({ path }) => path === "packages/core/dist");
  assert.ok(core.bytes >= "pinned-core".length);

  resetBuildProvenanceCache();
  const unpinned = provenance(repo, { env: {} });
  assert.notEqual(value.digest, unpinned.digest);
});

test("rebuilding the repository does not change a pinned identity", () => {
  const repo = fakeTree(FULL);
  const pin = fakeTree(FULL);
  const launcher = canonicalLauncher(pin);
  resetBuildProvenanceCache();
  const before = provenance(repo, { env: { OMEGA_BIN: launcher } });
  writeFileSync(resolve(repo, PROVENANCE_TARGETS[0]), "repo-rebuilt-by-another-lane");
  resetBuildProvenanceCache();
  assert.equal(provenance(repo, { env: { OMEGA_BIN: launcher } }).digest, before.digest);
});

test("a launcher edited to point elsewhere is a different system under test", () => {
  const repo = fakeTree(FULL);
  const pin = fakeTree(FULL);
  const launcher = canonicalLauncher(pin);
  resetBuildProvenanceCache();
  const before = provenance(repo, { env: { OMEGA_BIN: launcher } });
  const other = fakeTree({ ...FULL, "packages/cli/dist/index.js": "different-cli" });
  rmSync(launcher);
  symlinkSync(resolve(other, "packages/cli/dist/index.js"), launcher);
  const after = provenance(repo, { env: { OMEGA_BIN: launcher } });
  assert.notEqual(after.digest, before.digest);
  assert.equal(after.root, realpathSync(other));
});

test("a direct CLI entrypoint and canonical symlinks bind the repository runtime root", () => {
  const repo = fakeTree(FULL);
  for (const launcher of [
    resolve(repo, "packages/cli/dist/index.js"),
    canonicalLauncher(repo, "bin/omega"),
    canonicalLauncher(repo, "node_modules/.bin/omega"),
  ]) {
    resetBuildProvenanceCache();
    const value = provenance(repo, { env: { OMEGA_BIN: launcher } });
    assert.equal(value.pinned, true);
    assert.equal(value.launcherBound, true);
    assert.equal(value.root, realpathSync(repo));
    assert.equal(value.complete, true);
  }
});

test("relative and external symlink launchers resolve the tree they actually target", () => {
  const repo = fakeTree(FULL);
  const relativeLauncher = canonicalLauncher(repo, "bin/omega");
  resetBuildProvenanceCache();
  const relativeValue = provenance(repo, {
    env: { OMEGA_BIN: relative(process.cwd(), relativeLauncher) },
  });
  assert.equal(relativeValue.root, realpathSync(repo));
  assert.equal(relativeValue.pinned, true);

  const pin = fakeTree(FULL);
  const linkRoot = temporaryRoot("launcher-link-");
  const link = resolve(linkRoot, "omega");
  symlinkSync(resolve(pin, "packages/cli/dist/index.js"), link);
  resetBuildProvenanceCache();
  const linkedValue = provenance(repo, { env: { OMEGA_BIN: link } });
  assert.equal(linkedValue.root, realpathSync(pin));
  assert.equal(linkedValue.pinned, true);
  assert.equal(linkedValue.launcherBound, true);
});

test("a malicious nearby wrapper or unrelated external launcher cannot claim repository bytes", () => {
  const repo = fakeTree(FULL);
  const externalRoot = temporaryRoot("unbound-launcher-");
  for (const launcher of [resolve(repo, "bin/omega"), resolve(externalRoot, "omega")]) {
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(launcher, "#!/bin/sh\nexec /external/omega \"$@\"\n");
    resetBuildProvenanceCache();
    const value = provenance(repo, { env: { OMEGA_BIN: launcher } });
    assert.equal(value.root, realpathSync(repo));
    assert.equal(value.pinned, false);
    assert.equal(value.launcherBound, false);
    assert.equal(value.complete, false);
  }
});
