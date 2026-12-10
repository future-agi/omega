import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publishedReadme } from "./readme.mjs";

function repo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "readme-publish-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "examples"), { recursive: true });
  writeFileSync(path.join(root, "examples", "a.mjs"), "one\ntwo\nthree\nfour\n");
  return root;
}

test("an include marker becomes the file's lines in the fence that follows it, and the marker is gone", (t) => {
  const root = repo(t);
  const md = "# Pkg\n\n<!-- include: examples/a.mjs#L2-L3 -->\n```js\nstale\n```\n\nAfter.";
  const out = publishedReadme(md, root);
  assert.equal(out, "# Pkg\n\n```js\ntwo\nthree\n```\n\nAfter.");
  assert.doesNotMatch(out, /include:|examples\/a\.mjs/);
});

test("a marker with no fence gets one; verified-by markers are dropped; a missing file keeps the README's fence", (t) => {
  const root = repo(t);
  assert.equal(publishedReadme("<!-- include: examples/a.mjs#L1-L1 -->\ntext", root), "```mjs\none\n```\ntext");
  assert.equal(publishedReadme("<!-- verified-by: scripts/x.mjs -->\n```bash\nrun\n```", root), "```bash\nrun\n```");
  assert.equal(publishedReadme("<!-- include: examples/missing.mjs#L1-L2 -->\n```js\nkept\n```", root), "```js\nkept\n```");
});

test("a {@link} wrapped onto the next comment line loses the line's leading asterisk", async () => {
  const { joinWrappedLinks } = await import("./tsdoc.mjs");
  assert.equal(joinWrappedLinks("See {@link  * MemoryReadQuery} and {@link X | a\n * label}."), "See {@link MemoryReadQuery} and {@link X | a label}.");
  assert.equal(joinWrappedLinks("Plain * text {@link Y}."), "Plain * text {@link Y}.");
});
