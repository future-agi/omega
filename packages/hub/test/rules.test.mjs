// Every validator rule fails its fixture case, and the good fixture passes all of them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { RULES, validateAll, validateEntry } from "../src/index.mjs";
import { FIXTURES, addEntry, tempRepo } from "./helpers.mjs";

const TODAY = "2026-10-08";
const { cases } = JSON.parse(readFileSync(path.join(FIXTURES, "rules.json"), "utf8"));

test("the good fixture passes R1-R13", () => {
  const repo = tempRepo();
  try {
    const dir = addEntry(repo.root);
    const result = validateEntry(repo.root, dir, { today: TODAY, ids: new Set(["good"]) });
    assert.deepEqual(result.findings, []);
    assert.equal(result.manifest?.id, "good");
  } finally {
    repo.cleanup();
  }
});

test("every static rule R1-R13 has at least one failing case", () => {
  const covered = new Set(cases.map((item) => item.rule));
  for (const rule of Object.keys(RULES).filter((id) => /^R(?:[1-9]|1[0-3])$/.test(id))) assert.ok(covered.has(rule), `${rule} has a case`);
});

for (const item of cases) {
  test(`${item.rule} ${RULES[item.rule]}: ${item.name}`, () => {
    const repo = tempRepo();
    try {
      addEntry(repo.root, "good", item);
      const { findings } = validateAll(repo.root, { today: TODAY });
      const rules = [...new Set(findings.map((found) => found.rule))];
      assert.ok(rules.includes(item.rule), `expected ${item.rule}, got ${JSON.stringify(findings, null, 1)}`);
      for (const found of findings) {
        assert.ok(found.file.startsWith("hub/good") || found.file.startsWith("skills"), found.file);
        assert.ok(found.message.length > 0 && typeof found.fix === "string");
      }
    } finally {
      repo.cleanup();
    }
  });
}

test("a remix cycle is reported on both entries", () => {
  const repo = tempRepo();
  try {
    addEntry(repo.root, "alpha", { manifest: { remix_of: "bravo" } });
    addEntry(repo.root, "bravo", { manifest: { remix_of: "alpha" } });
    const { entries } = validateAll(repo.root, { today: TODAY });
    for (const entry of entries) assert.ok(entry.findings.some((found) => found.rule === "R10" && /cycle/.test(found.message)), entry.id);
  } finally {
    repo.cleanup();
  }
});

test("R10 takes a registry remix as publisher/name@version, with a strict version, and leaves its approval to the registry", () => {
  const repo = tempRepo();
  try {
    const r10 = (remixOf) => {
      const dir = addEntry(repo.root, "good", { manifest: { remix_of: remixOf } });
      return validateEntry(repo.root, dir, { today: TODAY, ids: new Set(["good"]) }).findings.filter((found) => found.rule === "R10").map((found) => found.message);
    };
    assert.deepEqual(r10("future-agi/first-agent@1.0.0"), []);
    assert.deepEqual(r10("c-test/csv-answers@10.20.30"), []);
    for (const bad of ["future-agi/first-agent", "future-agi/first-agent@1.0.03", "future-agi/first-agent@01.0.0", "future-agi/first-agent@1.0.0-beta.1", "Future-AGI/first-agent@1.0.0"]) {
      assert.match(r10(bad)[0] ?? "", /is not publisher\/name@version/, bad);
    }
    assert.match(r10("no-such-entry")[0] ?? "", /which is not a hub entry/);
  } finally {
    repo.cleanup();
  }
});

test("validateAll reports an id with no folder", () => {
  const repo = tempRepo();
  try {
    const { findings } = validateAll(repo.root, { today: TODAY, ids: ["missing-one"] });
    assert.equal(findings[0]?.rule, "R2");
  } finally {
    repo.cleanup();
  }
});
