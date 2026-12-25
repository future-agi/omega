// The hub refuses what `omega deploy` leaves out of a bundle as a secret: one list, written in both packages.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SECRET_PATTERNS, validateAll } from "../src/index.mjs";
import { SECRET_FILES, SECRET_FOLDERS, SECRET_SHAPES } from "../src/secret-rules.mjs";
import { addEntry, tempRepo } from "./helpers.mjs";

const recorded = JSON.parse(
  readFileSync(
    new URL("../../../sdks/python/omega_client/tests/bundle-vectors.json", import.meta.url),
    "utf8",
  ),
).rules;

test("the rules are the ones the bundlers follow", () => {
  const { os: _system, ...files } = recorded.files;
  assert.deepEqual(
    SECRET_FOLDERS,
    Object.keys(recorded.directories).filter((name) => recorded.directories[name] === "secret"),
  );
  assert.deepEqual(
    {
      ...SECRET_FILES,
      patterns: SECRET_FILES.patterns.map((pattern) => [pattern.source, pattern.flags]),
    },
    files,
  );
  assert.deepEqual(
    SECRET_SHAPES.map(([label, pattern]) => [pattern.source, pattern.flags, label]),
    recorded.content,
  );
});

/** The findings of the good entry with one more file. */
function findingsWith(rel, data) {
  const repo = tempRepo();
  try {
    const dir = addEntry(repo.root);
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), data);
    return validateAll(repo.root, { today: "2026-10-08" }).findings.filter((found) =>
      found.file.startsWith("hub/good/"),
    );
  } finally {
    repo.cleanup();
  }
}

for (const rel of [
  "credentials-prod.json",
  "token.json",
  "config/secrets.yaml",
  "my-service-account.json",
  "Credentials.JSON",
]) {
  test(`${rel} is refused by its name`, () => {
    const found = findingsWith(rel, "{}\n").filter((item) => item.rule === "R3");
    assert.deepEqual(
      found.map((item) => [item.file, item.message]),
      [[`hub/good/${rel}`, `${rel} may hold real values`]],
    );
  });
}

test("a folder for secrets is refused once, by its name", () => {
  const found = findingsWith("config/secrets/a.txt", "x\n").filter((item) => item.rule === "R3");
  assert.deepEqual(
    found.map((item) => item.message),
    ["config/secrets/ may hold real values"],
  );
});

test("a value that looks like a secret is refused, and the finding does not repeat it", () => {
  // In pieces, so that no made-up key stands in this file as one word.
  const values = [
    ["glpat-", "A".repeat(20)],
    ["hf_", "A".repeat(24)],
    ["npm_", "A".repeat(36)],
    ["whsec_", "A".repeat(20)],
    ["github_pat_", "A".repeat(24)],
    ["sk_live_", "A".repeat(20)],
    ["postgres://svc:", "made-up@db.example/app"],
    ["sk-", "A".repeat(30)],
    ["sk-ant-", "A".repeat(20)],
    ["xoxb-", "A".repeat(10)],
  ];
  for (const pieces of values) {
    const found = findingsWith("notes.txt", `value: ${pieces.join("")}\n`);
    assert.deepEqual(
      found.map((item) => [item.rule, item.file]),
      [["R6", "hub/good/notes.txt"]],
      pieces[0],
    );
    assert.ok(!JSON.stringify(found).includes(pieces[1]), pieces[0]);
  }
});

test("text in another encoding is refused, since its values cannot be checked", () => {
  const found = findingsWith("notes.txt", Buffer.from("plain words\n", "utf16le"));
  assert.deepEqual(
    found.map((item) => [item.rule, item.message]),
    [["R6", "is not UTF-8 text, so its values cannot be checked"]],
  );
});

test("a source folder is checked in every file, whatever its kind or size", () => {
  const repo = tempRepo();
  try {
    addEntry(repo.root, "good", { manifest: { author: { kind: "maintainer" }, source: "kit" } });
    const value = `key = ${"glpat-"}${"A".repeat(20)}\n`;
    const holding = [
      "Dockerfile",
      "config.toml",
      "run.sh",
      "settings.ini",
      "tool.py",
      "x.template",
    ];
    mkdirSync(path.join(repo.root, "kit"));
    for (const rel of holding) writeFileSync(path.join(repo.root, "kit", rel), value);
    writeFileSync(path.join(repo.root, "kit", "long.txt"), `${"words\n".repeat(60_000)}${value}`);
    writeFileSync(path.join(repo.root, "kit", "clean.toml"), "a = 1\n");
    writeFileSync(path.join(repo.root, "kit", "sound.wav"), Buffer.alloc(64));
    const found = validateAll(repo.root, { today: "2026-10-08" }).findings.filter(
      (item) => item.message.startsWith("holds what looks like") || item.file.includes("sound"),
    );
    assert.deepEqual(
      found.map((item) => [item.rule, item.file]).sort(),
      [...holding, "long.txt"].map((rel) => ["R11", `kit/${rel}`]).sort(),
    );
    assert.ok(!JSON.stringify(found).includes("AAAA"));
  } finally {
    repo.cleanup();
  }
});

test("a source folder is checked in files that are UTF-16, and an entry in its images", () => {
  const value = `key = ${"glpat-"}${"A".repeat(20)}\n`;
  const little = Buffer.from(value, "utf16le");
  const repo = tempRepo();
  try {
    addEntry(repo.root, "good", { manifest: { author: { kind: "maintainer" }, source: "kit" } });
    mkdirSync(path.join(repo.root, "kit"));
    const holding = {
      Dockerfile: Buffer.concat([Buffer.from([0xff, 0xfe]), little]),
      "config.toml": little,
      "run.sh": Buffer.from(little).swap16(),
      "odd.ini": Buffer.concat([little, Buffer.from("x")]),
      "goes-on-in-utf8.ps1": Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from("build log started\r\n", "utf16le"),
        Buffer.from(value),
      ]),
    };
    for (const [rel, data] of Object.entries(holding)) {
      writeFileSync(path.join(repo.root, "kit", rel), data);
    }
    writeFileSync(path.join(repo.root, "kit", "clean.toml"), Buffer.from("a = 1\n", "utf16le"));
    const found = validateAll(repo.root, { today: "2026-10-08" }).findings.filter((item) =>
      item.file.startsWith("kit/"),
    );
    assert.deepEqual(
      found.map((item) => [item.rule, item.file]).sort(),
      Object.keys(holding)
        .map((rel) => ["R11", `kit/${rel}`])
        .sort(),
    );
  } finally {
    repo.cleanup();
  }
  const start = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const image = findingsWith("logo.png", Buffer.concat([start, Buffer.from(value)]));
  assert.deepEqual(
    image.filter((item) => item.rule === "R6").map((item) => item.file),
    ["hub/good/logo.png"],
  );
  assert.deepEqual(
    findingsWith("logo.png", start).filter((item) => item.rule === "R6"),
    [],
  );
});

test("every repeat in a value rule has an upper limit", () => {
  for (const [label, pattern] of [...SECRET_PATTERNS, ...SECRET_SHAPES]) {
    const repeats = pattern.source.replace(/\\./g, "x").replace(/\[[^\]]*\]/g, "x");
    assert.doesNotMatch(repeats, /[*+]|\{\d+,\}/, label);
  }
});

test("a source folder is checked when a file holds a very long run of characters", () => {
  const repo = tempRepo();
  try {
    addEntry(repo.root, "good", { manifest: { author: { kind: "maintainer" }, source: "kit" } });
    mkdirSync(path.join(repo.root, "kit"));
    const run = "A".repeat(12 * 1024 * 1024);
    const starts = {
      "blob.txt": "sk-",
      "claude.txt": "sk-ant-",
      "slack.txt": "xoxb-",
      "gitlab.txt": "glpat-",
      "face.txt": "hf_",
      "plain.txt": "",
      "path.txt": "/home/",
      "label.txt": "-----BEGIN ",
      "address.txt": "postgres://svc:",
    };
    for (const [rel, start] of Object.entries(starts)) {
      writeFileSync(path.join(repo.root, "kit", rel), `${start}${run}\n`);
    }
    const found = validateAll(repo.root, { today: "2026-10-08" }).findings.filter((item) =>
      item.message.startsWith("holds what looks like"),
    );
    assert.deepEqual(
      found.map((item) => item.file).sort(),
      ["blob", "claude", "face", "gitlab", "slack"].map((name) => `kit/${name}.txt`),
    );
  } finally {
    repo.cleanup();
  }
});
