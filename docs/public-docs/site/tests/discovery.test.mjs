/**
 * Directory auto-discovery (lib/discover.mjs): a module dropped into a registry
 * directory is registered without editing a list, and a module that does not honour
 * its directory's contract fails the build instead of being skipped.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BLOCKS } from "../blocks/index.mjs";
import { assertUnique, discover } from "../lib/discover.mjs";
import { makeFixture, read } from "./_fixture.mjs";

const SITE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function tempDir(t, prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeFiles(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, ...relative.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
}

/** A copy of the builder, so a test can drop modules into it without touching the real one. */
async function copyBuilder(from, to) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name === "tests") continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) await copyBuilder(source, target);
    else if (entry.isFile()) await copyFile(source, target);
  }
}

test("discover imports every module but the index, tests and _helpers, in order then file name", async (t) => {
  const directory = await tempDir(t, "omega-docs-discover-");
  await writeFiles(directory, {
    "index.mjs": "throw new Error('the index is not discovered');\n",
    "_helper.mjs": "throw new Error('helpers are not discovered');\n",
    "late.test.mjs": "throw new Error('tests are not discovered');\n",
    "notes.md": "# Not a module\n",
    "b.mjs": "export const block = { name: 'b', order: 10 };\n",
    "a.mjs": "export const block = { name: 'a', order: 20 };\n",
    "c.mjs": "export const block = { name: 'c', order: 10 };\n"
  });
  const found = await discover(directory, "block", { ordered: true });
  assert.deepEqual(found.map((entry) => entry.value.name), ["b", "c", "a"]);
  assert.throws(() => assertUnique(found, (block) => block.order, "block order"), /\/b\.mjs and .*\/c\.mjs both claim block order 10/);
});

test("a module without its directory's export, or without a numeric order, fails loudly", async (t) => {
  const typo = await tempDir(t, "omega-docs-discover-typo-");
  await writeFiles(typo, { "tabs.mjs": "export const blok = { name: 'tabs', order: 5 };\n" });
  await assert.rejects(discover(typo, "block"), /tabs\.mjs must export `block`/);

  const unordered = await tempDir(t, "omega-docs-discover-order-");
  await writeFiles(unordered, { "steps.mjs": "export const block = { name: 'steps' };\n" });
  await assert.rejects(discover(unordered, "block", { ordered: true }), /steps\.mjs: `block\.order` must be a number/);
});

test("the paragraph block is the fallback, tried last, and .nojekyll is written last", async () => {
  // Imported here, not at the top: emit/index.mjs discovers its emitters with a top-level await,
  // and on Node 22 a module graph that imports it statically next to build.mjs (via _fixture.mjs)
  // never settles (exit 13, "unsettled top-level await"). build.mjs imports it lazily for the same reason.
  const { EMITTERS } = await import("../emit/index.mjs");
  const orders = BLOCKS.map((block) => block.order);
  assert.deepEqual(orders, [...orders].sort((left, right) => left - right));
  assert.equal(BLOCKS.at(-1).name, "paragraph");
  assert.equal(EMITTERS.at(-1).name, "nojekyll");
});

test("a module dropped into each registry directory is registered without editing a list", async (t) => {
  // At the same depth as in the repo, with the repo's scripts beside it: emitters import ../../../../scripts.
  const root = await tempDir(t, "omega-docs-builder-");
  const builder = path.join(root, "docs", "public-docs", "site");
  await symlink(path.resolve(SITE_DIR, "..", "..", "..", "scripts"), path.join(root, "scripts"), "dir");
  await copyBuilder(SITE_DIR, builder);
  await writeFiles(builder, {
    "blocks/shout.mjs":
      "export const block = { name: 'shout', order: 5, read({ line, index, inline }) {\n" +
      "  return line.startsWith('!! ') ? { html: `<p class=\"shout\">${inline(line.slice(3))}</p>`, next: index + 1 } : null;\n" +
      "} };\n",
    "highlight/shout.mjs": "export const language = { names: ['shout'], highlight: (code) => `<span class=\"t-k\">${code}</span>` };\n",
    "diagram/boxes.mjs": "export const diagram = { fences: ['boxes'], render: (source) => `<figure class=\"boxes\">${source.split('\\n').length}</figure>` };\n",
    "shell/dropped-part.mjs": "export const part = { slot: 'body', order: 99, render: ({ page }) => `<!-- part on ${page.slug} -->` };\n",
    "emit/hello.mjs":
      "export const emitter = { name: 'hello', order: 50, async emit({ writeFile, sequence }) { await writeFile('extra/hello.txt', String(sequence.length)); } };\n",
    "assets/css/95-dropped.css": ".dropped-in{color:red}\n",
    "assets/js/95-dropped.js": "  var droppedIn=1;\n"
  });
  const fence = "```";
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": ["# Agents", "", "!! loud", "", `${fence}shout`, "quiet", fence, "", `${fence}boxes`, "A", "B", fence].join("\n")
  });
  const run = spawnSync(process.execPath, [path.join(builder, "build.mjs"), "--repo-root", fixture.root, "--out", fixture.out], {
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" }
  });
  assert.equal(run.status, 0, run.stderr);

  const html = await read(fixture, "guides/agents");
  assert.match(html, /<p class="shout">loud<\/p>/);
  assert.match(html, /<code class="language-shout"><span class="t-k">quiet<\/span><\/code>/);
  assert.match(html, /<figure class="boxes">2<\/figure>/);
  assert.match(html, /<!-- part on guides\/agents -->\n<\/body>/);
  assert.match(html, /\n\.dropped-in\{color:red\}\n<\/style>/);
  assert.match(html, /\n {2}var droppedIn=1;\n\}\)\(\);\n<\/script>/);
  assert.ok(existsSync(path.join(fixture.out, "extra", "hello.txt")));
  assert.match(await readFile(path.join(fixture.out, "extra", "hello.txt"), "utf8"), /^\d+$/);
});
