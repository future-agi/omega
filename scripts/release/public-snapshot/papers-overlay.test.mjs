import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildMapping, copyOverlay, placeFrozenFiles, readFrozenList, scrubText, sha256, validateRules,
} from "./papers-overlay.mjs";

const RULES = [
  { id: "R1", from: "/Volumes/internal-root", to: "/srv/research", reason: "workstation path" },
  { id: "R2", from: 'CONFIG_NAME="internal-config"', to: 'CONFIG_NAME="lab"', reason: "internal config name" },
];

function scratch() {
  return mkdtempSync(join(tmpdir(), "papers-overlay-"));
}

test("readFrozenList parses shasum output and rejects anything else", () => {
  const hash = "a".repeat(64);
  assert.deepEqual(readFrozenList(`${hash}  runner/a.sh\n${hash} *runner/b.py\n\n`), [
    { sha256: hash, path: "runner/a.sh" }, { sha256: hash, path: "runner/b.py" },
  ]);
  assert.throws(() => readFrozenList("nope  x\n"), /line 1/);
  assert.throws(() => readFrozenList(`${hash}  /abs/path\n`), /not relative/);
  assert.throws(() => readFrozenList(`${hash}  a/../../b\n`), /not relative/);
  assert.throws(() => readFrozenList("\n"), /empty/);
});

test("validateRules requires ids, reasons, and a replacement that cannot reintroduce the identifier", () => {
  assert.equal(validateRules(RULES), RULES);
  assert.throws(() => validateRules([{ id: "a b", from: "xyz", to: "", reason: "r" }]), /id/);
  assert.throws(() => validateRules([{ id: "R", from: "ab", to: "", reason: "r" }]), /at least 3/);
  assert.throws(() => validateRules([{ id: "R", from: "abc", to: "xabcx", reason: "r" }]), /reintroduce/);
  assert.throws(() => validateRules([{ id: "R", from: "abc", to: "", reason: "" }]), /reason/);
  assert.throws(() => validateRules([RULES[0], { ...RULES[1], id: "R1" }]), /duplicate/);
});

test("scrubText counts each replacement and shows the removed identifier only as its rule token", () => {
  const text = 'cd /Volumes/internal-root/work && ls /Volumes/internal-root\nenv CONFIG_NAME="internal-config"\nunchanged\n';
  const result = scrubText(text, RULES);
  assert.equal(result.text, 'cd /srv/research/work && ls /srv/research\nenv CONFIG_NAME="lab"\nunchanged\n');
  assert.deepEqual(result.counts, { R1: 2, R2: 1 });
  assert.equal(result.changes.length, 2);
  assert.equal(result.changes[0].before, "cd ⟨R1⟩/work && ls ⟨R1⟩");
  for (const change of result.changes) assert.ok(!change.before.includes("internal"));
});

test("placeFrozenFiles verifies every hash, scrubs text, keeps the executable bit and maps every file", () => {
  const directory = scratch();
  try {
    const archive = join(directory, "archive");
    const jobs = join(directory, "jobs");
    const tree = join(directory, "tree");
    mkdirSync(join(archive, "runner", "splits"), { recursive: true });
    mkdirSync(jobs, { recursive: true });
    writeFileSync(join(archive, "runner", "start.sh"), "#!/bin/sh\nexec /Volumes/internal-root/run\n");
    chmodSync(join(archive, "runner", "start.sh"), 0o755);
    writeFileSync(join(archive, "runner", "splits", "test.json"), '{"test": ["task-1"]}\n');
    writeFileSync(join(jobs, "jobs-r1.tsv"), "task_index\tarm\n0\tsingle\n");
    const entries = [
      { sha256: sha256(readFileSync(join(archive, "runner", "start.sh"))), path: "runner/start.sh" },
      { sha256: sha256(readFileSync(join(archive, "runner", "splits", "test.json"))), path: "runner/splits/test.json" },
      { sha256: sha256(readFileSync(join(jobs, "jobs-r1.tsv"))), path: "host/frozen/jobs-r1.tsv" },
    ];
    const placements = [
      { frozenPrefix: "runner/", publicPrefix: "runner/", source: "archive" },
      { frozenPrefix: "host/frozen/", publicPrefix: "jobs/", source: "jobs", flatten: true },
    ];
    const { files, totals } = placeFrozenFiles({ entries, placements, roots: { archive, jobs }, treeDirectory: tree, prefix: "experiments/lab", rules: RULES });
    assert.deepEqual(files.map((file) => file.publicPath), [
      "experiments/lab/runner/start.sh", "experiments/lab/runner/splits/test.json", "experiments/lab/jobs/jobs-r1.tsv",
    ]);
    assert.deepEqual(totals, { R1: 1, R2: 0 });
    assert.equal(files[0].unchanged, false);
    assert.equal(files[1].unchanged, true);
    assert.equal(readFileSync(join(tree, files[0].publicPath), "utf8"), "#!/bin/sh\nexec /srv/research/run\n");
    assert.equal(statSync(join(tree, files[0].publicPath)).mode & 0o777, 0o755);
    assert.equal(statSync(join(tree, files[1].publicPath)).mode & 0o777, 0o644);
    assert.equal(files[0].publicSha256, sha256(readFileSync(join(tree, files[0].publicPath))));

    const mapping = buildMapping({ frozen: { omegaCommit: "c" }, rules: RULES, totals, files, added: [] });
    const text = JSON.stringify(mapping);
    assert.ok(!text.includes("internal-root") && !text.includes("internal-config"));
    assert.equal(mapping.scrub[0].fromSha256, sha256(Buffer.from(RULES[0].from)));
    assert.equal(mapping.scrub[0].occurrences, 1);

    const tampered = [{ ...entries[0], sha256: "0".repeat(64) }];
    assert.throws(() => placeFrozenFiles({ entries: tampered, placements, roots: { archive, jobs }, treeDirectory: tree, prefix: "x", rules: RULES }), /does not match its frozen hash/);
    assert.throws(() => placeFrozenFiles({ entries: [{ sha256: "0".repeat(64), path: "other/x" }], placements, roots: { archive }, treeDirectory: tree, prefix: "x", rules: RULES }), /matches 0 placements/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("copyOverlay copies regular files byte for byte and refuses symlinks", () => {
  const directory = scratch();
  try {
    const overlay = join(directory, "overlay");
    mkdirSync(join(overlay, "docs"), { recursive: true });
    writeFileSync(join(overlay, "README.md"), "# Lab\n");
    writeFileSync(join(overlay, "docs", "notes.md"), "notes\n");
    const added = copyOverlay(overlay, join(directory, "tree"), "experiments/lab");
    assert.deepEqual(added.map((file) => file.publicPath), ["experiments/lab/README.md", "experiments/lab/docs/notes.md"]);
    assert.equal(added[0].sha256, sha256(Buffer.from("# Lab\n")));
    symlinkSync(join(overlay, "README.md"), join(overlay, "link.md"));
    assert.throws(() => copyOverlay(overlay, join(directory, "tree2"), "x"), /symlink/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
