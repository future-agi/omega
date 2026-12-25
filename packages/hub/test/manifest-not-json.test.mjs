// A manifest that is not valid JSON: the finding names the place and quotes nothing of the file.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readManifest } from "../src/manifest.mjs";
import { remixFiles } from "../src/template.mjs";

/** Made up. */
const VALUE = ["zqv", "wkx", "jyp"].join("");

for (const [text, place] of [
  [`{\n  "token": ${VALUE}\n}`, "line 2 column 12"],
  [`{"token": "${VALUE}" x}`, "line 1 column 23"],
  [`{\n  "token": "${VALUE}",\n}`, "line 3 column 1"],
  [`{"token": "${VALUE}`, "line 1 column 21"],
  ["undefined", "line 1 column 1"],
  ["NaN[1]", "line 1 column 1"],
]) {
  test(`a manifest that is not valid JSON at ${place}`, () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-hub-broken-"));
    try {
      const entry = path.join(root, "mine");
      mkdirSync(entry);
      writeFileSync(path.join(entry, "omega.hub.json"), text);
      const [found] = readManifest(entry).findings;
      assert.equal(found.message, `not valid JSON at ${place}`);
      assert.throws(() => remixFiles(entry, { id: "other" }), {
        message: `${path.join(entry, "omega.hub.json")}: not valid JSON at ${place}`,
      });
      for (let at = 0; at + 4 <= VALUE.length; at += 1)
        assert.ok(!JSON.stringify(found).includes(VALUE.slice(at, at + 4)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
