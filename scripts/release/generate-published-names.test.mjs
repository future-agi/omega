// scripts/release/generate-published-names.mjs: core's published names come from the one release config.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadDistribution, validateDistribution } from "./coordinates.mjs";
import { BUILT_PATH, MODULE_PATH, assertBuiltPublishedNames, checkPublishedNames, publishedNameValues, renderPublishedNames } from "./generate-published-names.mjs";

const dist = loadDistribution();
const renamed = () => {
  const raw = JSON.parse(JSON.stringify(dist));
  raw.names = { npm: "@example/agents" };
  return validateDistribution(raw);
};

test("the in-tree module is what release/distribution.json generates, and names nothing a third party holds", async () => {
  assert.equal((await checkPublishedNames(dist)).fresh, true, "run node scripts/release/generate-published-names.mjs");
  const values = publishedNameValues(dist);
  assert.equal(values.OMEGA_PUBLISHED_CORE_PACKAGE, `${dist.names.npm}-core`);
  assert.equal(Object.hasOwn(values, "OMEGA_PUBLISHED_PYPI_PACKAGE"), false);
  assert.doesNotMatch(renderPublishedNames(dist), /OMEGA_PUBLISHED_PYPI_PACKAGE/);
  assert.equal(values.OMEGA_PUBLISHED_DOCS_URL, dist.links.docs);
  assert.doesNotMatch(renderPublishedNames(dist), /@omega\/|omega[-_]agents/);
});

test("changing the config's names changes the module, so a stale one is caught", () => {
  const other = renderPublishedNames(renamed());
  assert.notEqual(other, renderPublishedNames(dist));
  assert.match(other, /"@example\/agents-core"/);
  assert.doesNotMatch(other, /"example-agents"/);
});

test("a release refuses a stale module, and a core build that predates it", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "omega-published-names-"));
  try {
    await mkdir(path.dirname(path.join(repo, MODULE_PATH)), { recursive: true });
    await mkdir(path.dirname(path.join(repo, BUILT_PATH)), { recursive: true });
    await writeFile(path.join(repo, MODULE_PATH), renderPublishedNames(renamed()));
    await assert.rejects(assertBuiltPublishedNames(dist, repo), /does not match the release config/);
    await writeFile(path.join(repo, MODULE_PATH), renderPublishedNames(dist));
    await assert.rejects(assertBuiltPublishedNames(dist, repo), /is missing or does not load \(.*\); build core first/);
    const built = (values) => Object.entries(values).map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`).join("\n");
    await writeFile(path.join(repo, BUILT_PATH), built(publishedNameValues(renamed())));
    await assert.rejects(assertBuiltPublishedNames(dist, repo), /predates the release config \(OMEGA_PUBLISHED_CORE_PACKAGE\); rebuild core/);
    await writeFile(path.join(repo, BUILT_PATH), built(publishedNameValues(dist)));
    await assertBuiltPublishedNames(dist, repo);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("a legacy names.pypi reservation is rejected before generating published names", () => {
  const raw = JSON.parse(JSON.stringify(dist));
  raw.names.pypi = "example-reserved-agents";
  assert.throws(() => renderPublishedNames(validateDistribution(raw)), /remove the legacy Python coordinate/, "a reservation cannot restore a shipped Python coordinate");
});

test("defensive and third-party PyPI metadata do not affect the generated core module", () => {
  const raw = JSON.parse(JSON.stringify(dist));
  raw.defensive.pypi = ["example-reserved-agents"];
  raw.thirdPartyHeld.pypi = ["omega-agents"];
  assert.ok(renderPublishedNames(validateDistribution(raw)) === renderPublishedNames(dist), "PyPI safety metadata does not generate a Python coordinate");
});

test("the shipped npm-only distribution generates only npm install guidance", () => {
  const config = JSON.parse(JSON.stringify(dist));
  assert.ok(!Object.hasOwn(config.names, "pypi"), "the shipped config needs no legacy coordinate removal to validate");
  assert.ok(validateDistribution(config) === config, "the shipped npm-only distribution validates unchanged");
  const values = publishedNameValues(config);
  assert.ok(!Object.hasOwn(values, "OMEGA_PUBLISHED_PYPI_PACKAGE"), "generated values expose no Python package coordinate");
  assert.ok(values.OMEGA_PUBLISHED_CORE_PACKAGE === `${config.names.npm}-core`, "generated core guidance retains the npm coordinate");
  assert.ok(renderPublishedNames(config) === renderPublishedNames(dist), "the shipped configuration generates the expected module");
  assert.doesNotMatch(renderPublishedNames(config), /OMEGA_PUBLISHED_PYPI_PACKAGE|futureagi-omega/, "generated source contains no retired Python package coordinate");
});
