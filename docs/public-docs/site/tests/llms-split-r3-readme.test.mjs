import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { CAPS, packTarget } from "../emit/_llms.mjs";

const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
const rows = new Map(readme.split("\n").filter((line) => line.startsWith("| ")).map((line) => {
  const [, output, description] = line.split("|");
  return [output.trim(), description.trim()];
}));

const indexCap = CAPS["llms.txt"];
const limits = {
  "`llms.txt`": [indexCap, packTarget(indexCap)],
  "`llms-<tab>.txt`, `llms-full-<tab>.txt`": [indexCap, CAPS.fullSection],
  "`llms-omega.txt`": [CAPS["llms-omega.txt"]],
  "`llms-full.txt`, `llms-small.txt`, `llms-map.txt`": [CAPS.fullSite, CAPS["llms-small.txt"], CAPS["llms-map.txt"]],
  "`OMEGA-RULES.md`": [CAPS["OMEGA-RULES.md"]]
};

test("README byte limits match the llms caps and pack target", () => {
  const actual = Object.fromEntries(Object.keys(limits).map((output) => {
    assert.ok(rows.has(output), `README lists ${output}`);
    const sizes = [...rows.get(output).matchAll(/\b(\d+(?:,\d{3})*) bytes\b/g)];
    return [output, sizes.map(([, bytes]) => Number(bytes.replaceAll(",", "")))];
  }));
  assert.deepEqual(actual, limits);
});

test("README llms sizes use no KB or MB units", () => {
  for (const line of readme.split("\n")) {
    if (/`(?:llms(?:-[^`]+)?\.txt|OMEGA-RULES\.md)`/.test(line)) {
      assert.doesNotMatch(line, /\b\d+(?:\.\d+)?\s*[KM]B\b/i);
    }
  }
});
