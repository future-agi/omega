// @omega/gateway is an evolving package surface: its entry point is in the evolving tier (not stable, because values that
// follow the platforms change in a minor release), and no page carries the experimental-surface banner for it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function* markdown(dir) {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) yield* markdown(file);
    else if (name.endsWith(".md")) yield file;
  }
}

test("GATEWAY-TIER the gateway entry point is evolving and no longer needs docsAllowed", () => {
  const stability = JSON.parse(readFileSync(path.join(root, "release", "export-stability.json"), "utf8"));
  const entry = stability.packages["@omega/gateway"].entries["."];
  assert.equal(entry.tier, "evolving");
  assert.equal(Object.hasOwn(entry, "docsAllowed"), false);
  assert.doesNotMatch(entry.note, /experimental|First staged release|stable promise/i);
  assert.match(entry.note, /Evolving, not stable/);
});

test("GATEWAY-BANNER no public page marks @omega/gateway experimental", () => {
  const offenders = [];
  for (const file of markdown(path.join(root, "docs", "public-docs"))) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (/^> \*\*Experimental package surfaces?:\*\*/.test(line) && line.includes("`@omega/gateway`")) offenders.push(path.relative(root, file));
    }
  }
  assert.deepEqual(offenders, []);
});
