import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT, loadDistribution } from "./coordinates.mjs";
import { COOKBOOKS, documentedOutput, mapExampleImports, writeCookbooks, writeQuickstart, writeStudioProject } from "./lib/install-fixtures.mjs";

const dist = loadDistribution();

test("install.sh recommends npm with the pinned pnpm version when pnpm is missing", async () => {
  const installer = await readFile(path.join(REPO_ROOT, "install.sh"), "utf8");
  const { packageManager } = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8"));
  const hint = installer.match(/command -v pnpm[^\n]*\|\| die "([^"]+)"/)?.[1];
  assert.equal(hint, `pnpm not found. Run: npm install -g ${packageManager} (or pass --tarball <url> --sha256 <hex>)`);
});

test("example imports map to published names; other text is untouched", () => {
  const text = 'import { runAgent } from "@omega/core";\nimport "@omega/memory";\nconst t = await import(\'@omega/core/testing\');\n// from "@omega/core" in a comment stays\nimport x from "node:fs";\n';
  const mapped = mapExampleImports(dist, text);
  assert.match(mapped, /from "@future-agi\/omega-core";/);
  assert.match(mapped, /import "@future-agi\/omega-memory";/);
  assert.match(mapped, /import\('@future-agi\/omega-core\/testing'\)/);
  assert.match(mapped, /from "node:fs"/);
});

test("documented outputs are read from the page's output-of blocks", () => {
  const page = "x\n<!-- output-of: node a.ts -->\n```text\nline one\nline two\n```\n";
  assert.equal(documentedOutput(page, "node a.ts"), "line one\nline two");
  assert.throws(() => documentedOutput(page, "node b.ts"), /no documented output/);
});

test("the quickstart, cookbooks and Studio project are copied from the repository with only imports changed", async () => {
  const project = await mkdtemp(path.join(tmpdir(), "omega-fixtures-test-"));
  try {
    const documented = await writeQuickstart(dist, { sourceRoot: REPO_ROOT, project });
    assert.match(documented.hello, /^tool get_weather ok=true/);
    assert.match(documented.trace, /^run\.started/);
    const original = await readFile(path.join(REPO_ROOT, "examples", "docs", "get-started", "hello.ts"), "utf8");
    const copied = await readFile(path.join(project, "quickstart", "hello.ts"), "utf8");
    assert.equal(copied, original.replace('from "@omega/core"', 'from "@future-agi/omega-core"'));
    const tests = await writeCookbooks(dist, { sourceRoot: REPO_ROOT, project });
    assert.equal(tests.length, COOKBOOKS.length);
    for (const file of tests) assert.doesNotMatch(await readFile(file, "utf8"), /from ["']@omega\//);
    const studio = await writeStudioProject(dist, { sourceRoot: REPO_ROOT, project });
    const manifest = JSON.parse(await readFile(path.join(studio, "omega.studio.json"), "utf8"));
    assert.deepEqual(manifest.entries.map((entry) => entry.id), ["router"]);
    assert.doesNotMatch(await readFile(path.join(studio, manifest.entries[0].module), "utf8"), /from "@omega\//);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
