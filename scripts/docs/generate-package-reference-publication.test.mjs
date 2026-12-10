// Publication availability is driven by receipts, not workspace privacy or manifest versions.
// All receipt coordinates below are synthetic fixtures, not evidence of an actual publication.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "./lib.mjs";
import * as generator from "./generate-package-reference.mjs";
import { installSteps, loadDistribution } from "../release/coordinates.mjs";

const BASE_DISTRIBUTION = loadDistribution();
const DISTRIBUTION = {
  ...BASE_DISTRIBUTION,
  names: { ...BASE_DISTRIBUTION.names, npm: "@docs-fixture/omega" },
  ship: {
    cli: "@omega/cli",
    libraries: [...new Set([...BASE_DISTRIBUTION.ship.libraries, "@omega/agent-harness", "@omega/studio-adapter-omega-agents"])]
  }
};
const EMPTY = { version: 1, receipts: [] };
const REGISTRY = "https://registry.example.test/npm/";
const VERSION = "7.8.9-rc.2+docs.1";

function pkg(slug, overrides = {}) {
  return {
    slug,
    dir: path.join(REPO_ROOT, "packages", slug),
    manifest: { name: `@omega/${slug}`, version: "99.0.0", private: true, scripts: { build: "tsc" }, ...overrides }
  };
}

function receipt(packageName = "@docs-fixture/omega-agent-harness", overrides = {}) {
  return { package: packageName, version: VERSION, registry: REGISTRY, publishedAt: "2026-10-30T12:00:00Z", ...overrides };
}

function render(packageInfo, receipts = [], distribution = DISTRIBUTION) {
  return generator.renderPackagePage(packageInfo, [], {}, [], [], { distribution, receipts });
}

function installCommands(page) {
  return page.split("\n").filter((line) => /^npm install(?: |$)/.test(line));
}

function fixture(t, { document = EMPTY, omitReceipts = false, raw } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-package-publication-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "release"));
  writeFileSync(path.join(root, "release", "distribution.json"), JSON.stringify(DISTRIBUTION));
  if (!omitReceipts) {
    writeFileSync(path.join(root, "release", "npm-publish-receipts.json"), raw ?? JSON.stringify(document));
  }
  return root;
}

for (const [slug, publishedName] of [
  ["agent-harness", "@docs-fixture/omega-agent-harness"],
  ["studio-adapter-omega-agents", "@docs-fixture/omega-studio-adapter-omega-agents"],
  ["cli", "@docs-fixture/omega"]
]) {
  test(`empty receipts describe the coordinate for shipped ${slug} without an install command`, () => {
    for (const privateValue of [true, false]) {
      const page = render(pkg(slug, { private: privateValue }));
      assert.ok(page.includes(`The npm coordinate is \`${publishedName}\`. This checkout has no publication receipt for it;`));
      assert.doesNotMatch(page, /\b(?:npm|pnpm|yarn)\s+(?:install|add)\b/);
      assert.doesNotMatch(page, /is `private: true` and not published to npm/);
    }
  });
}

test("absent and empty receipt files produce identical coordinate-only pages", (t) => {
  const absent = generator.loadPackagePublication(fixture(t, { omitReceipts: true }));
  const empty = generator.loadPackagePublication(fixture(t));
  assert.deepEqual(absent, empty);
  const renderInput = (input) => generator.renderPackagePage(pkg("agent-harness"), [], {}, [], [], input);
  assert.equal(renderInput(absent), renderInput(empty));
  assert.match(renderInput(absent), /The npm coordinate is `@docs-fixture\/omega-agent-harness`\. This checkout has no publication receipt/);
  assert.deepEqual(installCommands(renderInput(absent)), []);
});

test("a library receipt produces exactly one version-pinned install with shared registry setup", (t) => {
  const input = generator.loadPackagePublication(fixture(t, { document: { version: 1, receipts: [receipt()] } }));
  const page = generator.renderPackagePage(pkg("agent-harness"), [], {}, [], [], input);
  assert.deepEqual(installCommands(page), [`npm install @docs-fixture/omega-agent-harness@${VERSION}`]);
  assert.ok(page.includes(installSteps(DISTRIBUTION, { registry: REGISTRY }).steps[0]));
  assert.match(page, /2026-10-30T12:00:00Z/);
  assert.doesNotMatch(page, /not yet published|not published to npm|99\.0\.0|omega --help/);
  assert.doesNotMatch(page, /npm install(?: -g)? @omega\//);
});

test("a CLI receipt pins the shared global install step without a second install", () => {
  const page = render(pkg("cli"), [receipt("@docs-fixture/omega")]);
  const sharedInstall = installSteps(DISTRIBUTION, { registry: REGISTRY }).steps.find((step) => step.startsWith("npm install "));
  assert.deepEqual(installCommands(page), [`${sharedInstall}@${VERSION}`]);
  assert.doesNotMatch(page, /not yet published|99\.0\.0/);
});

test("receipts match the configured published name, not a workspace or old scope name", () => {
  const renamed = { ...DISTRIBUTION, names: { ...DISTRIBUTION.names, npm: "@docs-renamed/omega" } };
  const stale = [receipt(), receipt("@omega/agent-harness")];
  const page = render(pkg("agent-harness"), stale, renamed);
  assert.match(page, /The npm coordinate is `@docs-renamed\/omega-agent-harness`\. This checkout has no publication receipt/);
  assert.deepEqual(installCommands(page), []);
  assert.deepEqual(
    installCommands(render(pkg("agent-harness"), [receipt("@docs-renamed/omega-agent-harness")], renamed)),
    [`npm install @docs-renamed/omega-agent-harness@${VERSION}`]
  );
});

test("an unrelated receipt does not authorize an install for another shipped package", () => {
  const page = render(pkg("studio-adapter-omega-agents"), [receipt()]);
  assert.match(page, /The npm coordinate is `@docs-fixture\/omega-studio-adapter-omega-agents`\. This checkout has no publication receipt/);
  assert.deepEqual(installCommands(page), []);
});

test("unshipped workspace packages use directory labels and selectors, even with a receipt", () => {
  for (const privateValue of [false, true]) {
    const page = render(pkg("unshipped", { private: privateValue }), [receipt("@docs-fixture/omega-unshipped")]);
    const status = privateValue ? "`private: true` and not published to npm" : "a workspace package";
    assert.ok(page.includes(`\`packages/unshipped\` is ${status}: build it from source with \`pnpm --filter ./packages/unshipped build\`. Summaries are quoted from the source; a dash means the declaration has no doc comment yet.`));
    assert.deepEqual(installCommands(page), []);
    assert.doesNotMatch(page, /@docs-fixture\/omega-unshipped/);
  }
  assert.ok(render(pkg("unshipped", { private: false, scripts: {} })).includes(
    "`packages/unshipped` is a workspace package: it is plain JavaScript with no build step, used from a checkout. Summaries are quoted from the source; a dash means the declaration has no doc comment yet."
  ));
});

test("the Studio package page says it ships inside the CLI, not that it must be built from source", () => {
  const page = render(pkg("studio"), [receipt("@docs-fixture/omega-studio")]);
  assert.ok(page.includes("`packages/studio` is not published as a package of its own: it ships inside the Omega CLI, which runs it as `omega dev`. Summaries are quoted from the source; a dash means the declaration has no doc comment yet."));
  assert.doesNotMatch(page, /build it from source/);
  assert.deepEqual(installCommands(page), []);
});

for (const [slug, command] of [["agent-server", "omega serve"], ["hub", "omega hub"], ["studio", "omega dev"]]) {
  test(`bundled ${slug} renders directory and file labels without a standalone npm name`, () => {
    const packageInfo = pkg(slug);
    const built = path.join(packageInfo.dir, "dist", "index.js");
    const entries = [{ importPath: packageInfo.manifest.name, built }];
    const page = generator.renderPackagePage(packageInfo, entries, { [built]: { names: [], kinds: {} } }, [], [], { distribution: DISTRIBUTION, receipts: [] });
    assert.ok(page.startsWith(`# packages/${slug}\n`));
    assert.ok(page.includes(`package=${slug} -->`));
    assert.ok(page.includes(`which runs it as \`${command}\``));
    assert.ok(page.includes(`| \`packages/${slug}/dist/index.js\` |`));
    assert.ok(page.includes(`## \`packages/${slug}/dist/index.js\` value exports`));
    assert.ok(!page.includes(packageInfo.manifest.name));
    assert.deepEqual(installCommands(page), []);
  });
}

test("malformed receipt JSON is not treated as an absent receipt file", (t) => {
  const root = fixture(t, { raw: "{" });
  assert.throws(() => generator.loadPackagePublication(root), /npm-publish-receipts\.json/);
});

for (const [label, document] of [
  ["null", null],
  ["unsupported schema", { version: 2, receipts: [] }],
  ["missing receipts", { version: 1 }],
  ["non-array receipts", { version: 1, receipts: {} }],
  ["null receipt", { version: 1, receipts: [null] }],
  ["missing publication time", { version: 1, receipts: [receipt(undefined, { publishedAt: undefined })] }],
  ["invalid publication time", { version: 1, receipts: [receipt(undefined, { publishedAt: "yesterday" })] }],
  ["invalid package name", { version: 1, receipts: [receipt("@docs-fixture/omega;echo")] }],
  ["tag instead of version", { version: 1, receipts: [receipt(undefined, { version: "latest" })] }],
  ["version range", { version: 1, receipts: [receipt(undefined, { version: "^7.8.9" })] }],
  ["version with shell syntax", { version: 1, receipts: [receipt(undefined, { version: "7.8.9;echo" })] }],
  ["registry credentials", { version: 1, receipts: [receipt(undefined, { registry: "https://user:password@registry.example.test/" })] }],
  ["registry shell syntax", { version: 1, receipts: [receipt(undefined, { registry: "https://registry.example.test/;echo" })] }],
  ["non-http registry", { version: 1, receipts: [receipt(undefined, { registry: "file:///tmp/registry" })] }],
  ["ambiguous duplicate", { version: 1, receipts: [receipt(), receipt(undefined, { version: "8.0.0" })] }]
]) {
  test(`receipt input fails closed for ${label}`, (t) => {
    const root = fixture(t, { document });
    assert.throws(() => generator.loadPackagePublication(root), /npm-publish-receipts\.json/);
  });
}
