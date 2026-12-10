// Capacity stays identical across the schema, R1, checkout validation and publish preflight.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DISCLOSURE_LENGTHS, REMIX_SUMMARY_PLACEHOLDER, checkShape, disclosureProblems, packEntry, publishFindings, readBundle, remixFiles, validateAll, validateEntry } from "../src/index.mjs";
import { addEntry, tempRepo } from "./helpers.mjs";

const disclosure = {
  summary: "Prints a fixed greeting and exits without calling a model.",
  network: "None.", files: "None.", shell: "None.", background: "None.", credentials: "None."
};
const fixture = JSON.parse(readFileSync(new URL("./fixtures/good/omega.hub.json", import.meta.url), "utf8"));
const schema = JSON.parse(readFileSync(new URL("../schema/omega.hub.schema.json", import.meta.url), "utf8")).properties.disclosure;
const expected = { summary: [20, 200], network: [4, 1200], files: [4, 1200], credentials: [4, 1200], shell: [4, 300], background: [4, 300] };
const manifest = (field, size) => ({ ...fixture, version: "1.0.0", disclosure: { ...disclosure, [field]: "x".repeat(size) } });

for (const field of ["network", "files", "credentials"]) {
  for (const size of [300, 301, 900, 1200]) {
    test(`${field}: ${size} characters pass disclosure, manifest and publish validation`, () => {
      const value = manifest(field, size);
      assert.deepEqual(disclosureProblems(value.disclosure), []);
      assert.deepEqual(checkShape(value, "good/omega.hub.json"), []);
      assert.deepEqual(publishFindings(value, "good/omega.hub.json"), []);
    });
  }
}

for (const [field, [min, max]] of Object.entries(expected)) {
  test(`${field}: schema and runtime have the same ${min}-${max} boundary`, () => {
    assert.deepEqual([schema.properties[field].minLength, schema.properties[field].maxLength], [min, max]);
    assert.deepEqual(DISCLOSURE_LENGTHS[field] ?? DISCLOSURE_LENGTHS.part, [min, max]);
    for (const size of [min, max]) assert.deepEqual(disclosureProblems(manifest(field, size).disclosure), []);
    for (const size of [min - 1, max + 1]) {
      const value = manifest(field, size);
      const message = `\`disclosure.${field}\` must have ${min} to ${max} characters`;
      assert.ok(disclosureProblems(value.disclosure).some((problem) => problem.startsWith(message)));
      assert.ok(checkShape(value, "good/omega.hub.json").some((item) => item.message.startsWith(message)));
      assert.ok(publishFindings(value, "good/omega.hub.json").some((item) => item.message.startsWith(message)));
    }
  });
}

test("expanded disclosure keeps the six required strings and rejects unknown fields", () => {
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...schema.required].sort(), Object.keys(disclosure).sort());
  assert.deepEqual(Object.keys(schema.properties).sort(), Object.keys(disclosure).sort());
  assert.ok(disclosureProblems({ ...disclosure, details: {} }).some((problem) => problem.includes("`disclosure.details` is not a disclosure field")));
  for (const field of Object.keys(disclosure)) {
    for (const invalid of [undefined, null, 1200, {}, "   "]) {
      assert.ok(disclosureProblems({ ...disclosure, [field]: invalid }).some((problem) => problem.includes(`\`disclosure.${field}\``)));
    }
  }
});

for (const size of [900, 1200]) {
  test(`registry remix retains ${size}-character confirmed details through publish preflight and bundle`, () => {
    const repo = tempRepo();
    try {
      const source = addEntry(repo.root, "alpha");
      const confirmed = { ...disclosure, network: "n".repeat(size), files: "f".repeat(size), credentials: "c".repeat(size) };
      const files = remixFiles(source, {
        id: "my-alpha", author: "octocat", added: "2026-10-08", remixOf: "future-agi/alpha@1.0.0",
        fields: { version: "1.0.0", disclosure: { ...confirmed, summary: `Derived from future-agi/alpha. ${REMIX_SUMMARY_PLACEHOLDER}` } }
      });
      const value = JSON.parse(String(files.find((file) => file.rel === "omega.hub.json").content));
      for (const field of ["network", "files", "credentials"]) assert.equal(value.disclosure[field], confirmed[field]);
      const pending = publishFindings(value, "my-alpha/omega.hub.json");
      assert.equal(pending.length, 1);
      assert.ok(pending[0].message.includes("still says"));
      value.disclosure.summary = "Derived from future-agi/alpha. Prints a different greeting without a model.";
      assert.deepEqual(publishFindings(value, "my-alpha/omega.hub.json"), []);
      const dir = addEntry(repo.root, "my-alpha", { manifest: value });
      const roundTrip = JSON.parse(readBundle(packEntry(dir).bundle).entry.get("omega.hub.json").toString("utf8"));
      assert.deepEqual(roundTrip.disclosure, value.disclosure);
    } finally {
      repo.cleanup();
    }
  });
}

test("checkout entry and all-entry validation accept 900 characters and reject 1201", () => {
  const repo = tempRepo();
  try {
    const dir = addEntry(repo.root, "good", { manifest: { version: "1.0.0", disclosure: { ...disclosure, network: "n".repeat(900), files: "f".repeat(900), credentials: "c".repeat(900) } } });
    assert.deepEqual(validateEntry(repo.root, dir, { today: "2026-10-08" }).findings, []);
    assert.deepEqual(validateAll(repo.root, { today: "2026-10-08" }).findings, []);
    const file = path.join(dir, "omega.hub.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    for (const field of ["network", "files", "credentials"]) {
      writeFileSync(file, JSON.stringify({ ...value, disclosure: { ...value.disclosure, [field]: "x".repeat(1201) } }));
      const message = `\`disclosure.${field}\` must have 4 to 1200 characters`;
      assert.ok(validateEntry(repo.root, dir, { today: "2026-10-08" }).findings.some((item) => item.message.startsWith(message)));
      assert.ok(validateAll(repo.root, { today: "2026-10-08" }).findings.some((item) => item.message.startsWith(message)));
    }
  } finally {
    repo.cleanup();
  }
});
