// The internal packages (scripts/lib/internal-packages.mjs) stay internal: built and tested here, inlined
// into the CLI bundle where the CLI uses them, and never published, versioned, given an API report or
// documented on a generated page. Every workspace package is "private": true, so that flag proves
// nothing; these are the facts that do.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { INTERNAL_PACKAGES, INTERNAL_PACKAGE_DIRS, INTERNAL_PACKAGE_NAMES, isInInternalPackage, isInternalPackageDir } from "../lib/internal-packages.mjs";
import { namedModules } from "../lib/module-specifiers.mjs";
import { EXCLUDED_PACKAGES as NO_PACKAGE_PAGE, referencedPackages } from "../docs/generate-package-reference.mjs";
import { isScannedFile } from "../docs/generate-env-reference.mjs";
import { EXCLUDED_PACKAGES as NO_OPTIONS_TABLES } from "../docs/generate-options-tables.mjs";
import { listPackageDirs } from "../reference/ts/entries.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const json = (file) => JSON.parse(readFileSync(path.join(ROOT, file), "utf8"));
const DEPENDENCY_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"];

const distribution = json("release/distribution.json");
const shippedLibraries = distribution.ship.libraries;
const shipped = new Set([...shippedLibraries, distribution.ship.cli]);

/** The workspace directory of a package name, from the package manifests. */
function workspaceDirOf(name) {
  for (const dir of readdirSync(path.join(ROOT, "packages"))) {
    const manifest = path.join(ROOT, "packages", dir, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === name) return dir;
  }
  throw new Error(`no workspace package is named ${name}`);
}

function sourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".dist-staging-")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(?:[cm]?[jt]s|tsx)$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("the list names real workspace packages, each private, by its manifest name", () => {
  assert.ok(INTERNAL_PACKAGES.length > 0);
  for (const { dir, name } of INTERNAL_PACKAGES) {
    const manifest = json(`packages/${dir}/package.json`);
    assert.equal(manifest.name, name, `packages/${dir}`);
    assert.equal(manifest.private, true, `${name} stays private`);
    assert.equal(manifest.publishConfig, undefined, `${name} has no publishConfig`);
  }
  assert.deepEqual([...INTERNAL_PACKAGE_DIRS], INTERNAL_PACKAGES.map((entry) => entry.dir));
  assert.deepEqual([...INTERNAL_PACKAGE_NAMES], INTERNAL_PACKAGES.map((entry) => entry.name));
  assert.equal(isInternalPackageDir("managed-client"), true);
  assert.equal(isInternalPackageDir("sdk"), false);
  assert.equal(isInInternalPackage("packages/managed-client/src/client.ts"), true);
  assert.equal(isInInternalPackage("packages/sdk/src/index.ts"), false);
  assert.equal(isInInternalPackage("docs/packages/managed-client/x.md"), false);
});

test("no release file ships, versions or tiers an internal package", () => {
  const versionGroup = json("release/version-policy.json").versionGroup.packages;
  const tiers = Object.keys(json("release/export-stability.json").packages);
  const product = json("product-boundary.json").packages;
  for (const name of INTERNAL_PACKAGE_NAMES) {
    assert.ok(!shipped.has(name), `release/distribution.json ships ${name}`);
    assert.ok(!versionGroup.includes(name), `release/version-policy.json versions ${name}`);
    assert.ok(!tiers.includes(name), `release/export-stability.json gives ${name} a tier`);
    assert.ok(!existsSync(path.join(ROOT, "api-reports", name.split("/").pop())), `api-reports/ has a report for ${name}`);
    // A complete boundary has no "mixed" package; the client is fetch-only framework code.
    assert.equal(product.find((entry) => entry.name === name)?.classification, "framework", `product-boundary.json classifies ${name}`);
  }
});

test("no shipped library depends on or imports an internal package", () => {
  for (const library of shippedLibraries) {
    const dir = workspaceDirOf(library);
    const manifest = json(`packages/${dir}/package.json`);
    for (const field of DEPENDENCY_FIELDS) {
      for (const name of INTERNAL_PACKAGE_NAMES) assert.equal(manifest[field]?.[name], undefined, `${library} ${field} names ${name}`);
    }
    const files = sourceFiles(path.join(ROOT, "packages", dir, "src"));
    assert.ok(files.length > 0, `${library} has sources`);
    for (const file of files) {
      const specifiers = namedModules(readFileSync(file, "utf8"), file).map((entry) => entry.specifier);
      for (const specifier of specifiers) {
        const hit = INTERNAL_PACKAGE_NAMES.find((name) => specifier === name || specifier.startsWith(`${name}/`));
        assert.equal(hit, undefined, `${path.relative(ROOT, file)} imports ${specifier}`);
      }
    }
  }
});

test("the CLI reaches the managed client through its own dependency, and the SDK no longer exports it", () => {
  const cli = json("packages/cli/package.json");
  assert.equal(cli.dependencies["@omega/managed-client"], "workspace:*");
  assert.equal(cli.dependencies["@omega/sdk"], undefined, "the CLI's only use of @omega/sdk was the managed client");
  const sdk = json("packages/sdk/package.json");
  // "./react" and "./langgraph" are the SDK's own public subpaths, not the managed client.
  assert.deepEqual(Object.keys(sdk.exports), [".", "./react", "./langgraph"]);
  const client = json("packages/managed-client/package.json");
  assert.deepEqual(Object.keys(client.exports), [".", "./client", "./approval-callback"]);
});

test("the docs generators skip every internal package", () => {
  const pages = new Set(referencedPackages().map((pkg) => pkg.slug));
  const extracted = new Set(listPackageDirs(ROOT).map((dir) => path.basename(dir)));
  assert.ok(pages.has("gateway") && extracted.has("sdk"), "the generators still cover the other packages");
  for (const { dir, name } of INTERNAL_PACKAGES) {
    assert.ok(NO_PACKAGE_PAGE.has(dir) && !pages.has(dir), `generate-package-reference.mjs writes a page for ${name}`);
    assert.ok(!extracted.has(dir), `scripts/reference extracts ${name}`);
    assert.ok(NO_OPTIONS_TABLES.has(name), `generate-options-tables.mjs reads ${name}`);
    assert.equal(isScannedFile(`packages/${dir}/src/client.ts`), false, `generate-env-reference.mjs scans ${name}`);
  }
  assert.equal(isScannedFile("packages/core/src/models.ts"), true, "the env scan still covers core");
});
