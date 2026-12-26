// Every validator rule fails its fixture case, and the good fixture passes all of them.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("R3 takes nothing in package.json but Omega's packages, by their published names", () => {
  const repo = tempRepo();
  try {
    const dir = addEntry(repo.root);
    const said = (more) => {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ private: true, type: "module", ...more }));
      return validateEntry(repo.root, dir, { today: TODAY, ids: new Set(["good"]) }).findings.map((item) => `${item.rule} ${item.fix}`);
    };
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      assert.deepEqual(said({ [field]: { "@omega/core": "npm:@future-agi/omega-core@^1" } }), [], field);
      for (const value of ["1", ["x@^1"], null, 1]) {
        assert.deepEqual(said({ [field]: value }), [`R3 write { "<name>": "<version>" }, or remove ${field}`], `${field} ${JSON.stringify(value)}`);
      }
      for (const spec of ["1.0.0", "https://example.com/left-pad.tgz", "npm:is-odd@3.0.1", "file:../left-pad"]) {
        assert.deepEqual(said({ [field]: { "left-pad": spec } }), ['R3 remove "left-pad"'], `${field} ${spec}`);
      }
      for (const spec of ["*", "^1", "npm:@omega/core@^1", "npm:@future-agi/omega-memory@^1"]) {
        assert.deepEqual(said({ [field]: { "@omega/core": spec } }), ['R3 "@omega/core": "npm:@future-agi/omega-core@^1"'], `${field} ${spec}`);
      }
    }
    const { ship } = JSON.parse(readFileSync(new URL("../../../release/distribution.json", import.meta.url), "utf8"));
    for (const name of ship.libraries) {
      assert.deepEqual(said({ dependencies: { [name]: "*" } }), [`R3 "${name}": "npm:${name.replace("@omega/", "@future-agi/omega-")}@^1"`]);
    }
    for (const name of [ship.cli, "@omega/managed-client", "@omega/"]) {
      const spec = `npm:${name.replace("@omega/", "@future-agi/omega-")}@^1`;
      assert.deepEqual(said({ dependencies: { [name]: spec } }), ["R3 remove it: Omega does not publish this package"], name);
    }
    for (const field of ["overrides", "resolutions", "workspaces", "bundleDependencies", "bundledDependencies", "pnpm", "packageManager", "devEngines"]) assert.deepEqual(said({ [field]: [] }), [`R3 remove ${field}`]);
    const another = "R3 remove it, or give it one of these names";
    for (const name of ["preinstall", "install", "postinstall", "prepare", "dependencies", "pretest", "Test", "deploy"]) assert.deepEqual(said({ scripts: { [name]: "node x.mjs", test: "node --test" } }), [another], name);
    assert.deepEqual(said({ scripts: Object.fromEntries(["build", "dev", "format", "lint", "start", "test", "typecheck"].map((name) => [name, "node x.mjs"])) }), []);
    for (const value of [["node x.mjs"], "node x.mjs", null]) assert.deepEqual(said({ scripts: value }), ['R3 write { "test": "node --test" }, or remove scripts'], JSON.stringify(value));
    for (const value of [{ bin: "x.mjs" }, { bin: { playwright: "x.mjs" } }, { directories: { bin: "bin" } }]) assert.deepEqual(said(value), ["R3 remove bin"], JSON.stringify(value));
    // A second package.json in a folder below says it to whoever installs there.
    mkdirSync(path.join(dir, "more"));
    for (const [name, text, fix] of [
      ["package.json", '{ "dependencies": { "left-pad": "1" } }', 'remove "left-pad"'],
      ["Package.json", '{ "scripts": { "postinstall": "x" } }', "remove it, or give it one of these names"],
      ["package.json", "no json", "fix it or delete it"],
      ["package.json", '{ "scripts": { "test": "a" }, "scripts": {} }', "keep one of them"],
      ["package.json", '{ "type": "module", "\\u0074ype": "module" }', "keep one of them"],
      ["package.json", '{ "keywords": [{ "a": 1, "a": 2 }] }', "keep one of them"],
      ["package.json", '{ "__proto__": {} }', "remove __proto__"],
      ["package.json", '{ "a": { "name": 1 }, "name": 2, "b": [{ "name": 1 }, { "name": 1 }] }', null],
      ["package.json", '{ "keywords": ["name", "name"], "name": "name" }', null],
      ["package.json", "[1, 1]", null],
      ["package.json", '{ "name": "more" }', null]
    ]) {
      writeFileSync(path.join(dir, "more", name), text);
      assert.deepEqual(said({}), fix === null ? [] : [`R3 ${fix}`], text);
      rmSync(path.join(dir, "more", name));
    }
    // The entries of older command lines name no dependency at all.
    assert.deepEqual(said({}), []);
    for (const lock of ["package-lock.json", "Package-Lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", ".yarnrc.yml", ".npmrc", ".pnpmfile.mjs", "pnpmfile.js", "package.yaml", "Package.YAML", "package.json5", "pnpm-workspace.yaml"]) {
      writeFileSync(path.join(dir, lock), "{}\n");
      assert.deepEqual(said({}), ["R3 delete it"], lock);
      rmSync(path.join(dir, lock));
    }
  } finally {
    repo.cleanup();
  }
});

test("a finding writes out the signs of a name that a terminal obeys or nobody sees", () => {
  const repo = tempRepo();
  try {
    const dir = addEntry(repo.root);
    const names = { "@omega/\u001b[31mx\u202e": "^1", "left\u200bpad\u009b": "1", "pad\u{e0041}\n": "1" };
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ private: true, type: "module", dependencies: names }));
    writeFileSync(path.join(dir, "a\u001b[2Jb.lock"), "");
    const { findings } = validateEntry(repo.root, dir, { today: TODAY, ids: new Set(["good"]) });
    const text = findings.map((item) => `${item.file} ${item.message} ${item.fix}`).join("\n");
    assert.doesNotMatch(text.replaceAll("\n", ""), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    for (const shown of ['"@omega/\\u001b[31mx\\u202e"', 'remove "left\\u200bpad\\u009b"', '"pad\\udb40\\udc41\\n"', "a\\u001b[2Jb.lock"]) assert.ok(text.includes(shown), `${shown} in ${text}`);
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
