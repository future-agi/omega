import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { extractCitations, extractLinks, parseDocFamilies, parseHelpFamilies } from "./check-public-docs.mjs";
import "./docs/merged-docs.test.mjs";

const checkerPath = fileURLToPath(new URL("./check-public-docs.mjs", import.meta.url));

// The docs gates' own tests (scripts/docs/gates/*.test.mjs) run with this file, so `pnpm docs:check`
// runs a gate's tests as soon as the gate is dropped in. The tests below cover the core checks and run
// them with --no-gates, so their fixtures need not satisfy the gates.
for (const name of readdirSync(new URL("./docs/gates/", import.meta.url)).filter((entry) => entry.endsWith(".test.mjs")).sort()) {
  await import(new URL(`./docs/gates/${name}`, import.meta.url).href);
}

const GREET = ["export function greet(name) {", "  const greeting = `hello, ${name}`;", "  console.log(greeting);", "  return greeting;", "}", ""].join("\n");
const DEMO = ['import { greet } from "../../../src/greet.mjs";', "", 'greet("cookbook");', ""].join("\n");

const HELP = [
  "omega",
  "",
  "Commands:",
  "  omega setup                     guided first-run chat setup",
  "  omega update [--check]          update this CLI in place (also: omega upgrade)",
  "  omega run --spec omega.agent.json --input \"...\"",
  "  omega bench run smoke",
  "  omega bench gate",
  "  omega worker --run-store .omega/runs.json",
  ""
].join("\n");

function fence(lang, lines, indent = "") {
  return [`${indent}\`\`\`${lang}`, ...lines.map((line) => (line === "" ? "" : indent + line)), `${indent}\`\`\``].join("\n");
}

const greetLines = GREET.split("\n").slice(0, 5);

/** A tree where every check passes. Tests copy it and break exactly one thing. */
function goodFiles() {
  return {
    "src/greet.mjs": GREET,
    "scripts/run-docs.sh": "#!/bin/sh\necho ok\n",
    "cli/fake.mjs": `process.stdout.write(${JSON.stringify(HELP)});\n`,
    "docs/public-docs/index.md": [
      "# Home",
      "",
      "The whole file:",
      "",
      "<!-- include: src/greet.mjs -->",
      fence("js", greetLines),
      "",
      "Lines 2 to 3, inside a list item:",
      "",
      "- step one",
      "",
      "  <!-- include: src/greet.mjs#L2-L3 -->",
      fence("js", greetLines.slice(1, 3), "  "),
      "",
      "<!-- verified-by: scripts/run-docs.sh -->",
      fence("sh", ["node src/greet.mjs"]),
      "",
      fence("text", ["plain output needs no marker", "missing/file.ts:99 inside a fence is not a citation"]),
      "",
      "See `src/greet.mjs:2-4` and src/greet.mjs:5 for the body.",
      "A URL is not a citation: https://example.com/lib/a.js:12 and <https://example.com/b.ts:3>.",
      "Home dirs are not citations: `~/.omega/config.json:4`.",
      "",
      "Read the [guide](guides/intro.md), the [repo readme](../../README.md), [a section](guides/intro.md#next),",
      "the [source lines](../../src/greet.mjs#L2-L4), [external](https://example.com/x.md), [anchor](#home),",
      "and a [reference link][ref]. `[not a link](nowhere.md)` is code.",
      "",
      "[ref]: ../developer-guide/01-start.md",
      "",
      "<!-- a comment citing gone.ts:5 and linking [x](gone.md) is not rendered -->",
      ""
    ].join("\n"),
    "docs/public-docs/guides/intro.md": "# Intro\n\nBack [home](../index.md).\n\n## Next\n",
    "docs/public-docs/reference/cli.md": [
      "# CLI",
      "",
      "## `omega setup`",
      "",
      fence("sh", ["$ omega run --spec omega.agent.json", "omega update && omega upgrade"]),
      "",
      "| Family | What |",
      "| --- | --- |",
      "| `bench` | benchmarks |",
      "| `worker` | drains runs |",
      "",
      "| Flag | What |",
      "| --- | --- |",
      "| `json` | not a family: this table is not a family table |",
      "",
      "Run `omega help --all` for everything.",
      "",
      "| Command | Aliases | Group |",
      "| --- | --- | --- |",
      "| [`omega bench`](#omega-bench) | `benches`, `omega bn` | Other |",
      "| [`omega update`](#omega-update) |  | Other |",
      "",
      "### `omega setup`",
      "",
      "Aliases: `omega connect`, `omega onboard`.",
      ""
    ].join("\n"),
    "docs/developer-guide/01-start.md": "# Start\n\nSee [the home page](../public-docs/index.md).\n",
    "docs/developer-guide/examples/notes.md": "# Not scanned\n\n[broken](nowhere.md)\n",
    "README.md": "# Repo\n\n[Docs](docs/public-docs/index.md) and [cookbook](examples/cookbook/01-demo/README.md).\n",
    "examples/cookbook/01-demo/README.md": ["# Demo", "", "<!-- include: examples/cookbook/01-demo/index.mjs -->", fence("mjs", DEMO.split("\n").slice(0, 3)), ""].join("\n"),
    "examples/cookbook/01-demo/index.mjs": DEMO,
    "examples/cookbook/01-demo/notes.md": "# Not scanned either\n\n[broken](nowhere.md)\n"
  };
}

function writeTree(t, files) {
  const root = mkdtempSync(join(tmpdir(), "omega-public-docs-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relative)), { recursive: true });
    writeFileSync(join(root, relative), content);
  }
  return root;
}

function run(root, args = []) {
  const result = spawnSync(process.execPath, [checkerPath, "--root", root, "--json", "--no-gates", ...args], { encoding: "utf8" });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // leave null; the assertion below prints stdout/stderr
  }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

function codes(result) {
  return result.json.violations.map((violation) => violation.code);
}

function withPage(file, transform) {
  const files = goodFiles();
  files[file] = transform(files[file]);
  return files;
}

const ALL_CHECKS = ["--cli-families", "--cli-bin", "cli/fake.mjs"];

test("a good tree passes every check, including cli-families", (t) => {
  const root = writeTree(t, goodFiles());
  const result = run(root, ALL_CHECKS);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.json.violationCount, 0, JSON.stringify(result.json.violations, null, 2));
  assert.deepEqual(result.json.checks, ["include", "verified-by", "citation", "citation-lock", "link", "cli-families"]);
  assert.equal(result.json.citationLock.skipped, true, "no lockfile yet: the lock check is skipped, not failed");
  assert.match(result.json.citationLock.note, /docs\/citations\.lock\.json does not exist/);
  assert.deepEqual(result.json.checkedFiles, [
    "README.md",
    "docs/developer-guide/01-start.md",
    "docs/public-docs/guides/intro.md",
    "docs/public-docs/index.md",
    "docs/public-docs/reference/cli.md",
    "examples/cookbook/01-demo/README.md"
  ]);
  assert.deepEqual(result.json.cliFamilies.helpFamilies, ["bench", "run", "setup", "update", "worker"]);
  assert.deepEqual(result.json.cliFamilies.missing, []);
  assert.deepEqual(result.json.cliFamilies.extra, []);
  assert.deepEqual(result.json.cliFamilies.pageAliases, ["benches", "bn", "connect", "onboard"]);
  assert.deepEqual(result.json.cliFamilies.documentedFamilies, ["bench", "help", "run", "setup", "update", "upgrade", "worker"]);
});

test("the human report says OK on a good tree and exits 0", (t) => {
  const root = writeTree(t, goodFiles());
  const result = spawnSync(process.execPath, [checkerPath, "--root", root, "--no-gates"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /OK: no violations\./);
});

// (a) include markers ---------------------------------------------------------------------------

test("include: a js/ts fence without a marker fails, and so does an alias tag", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/guides/intro.md", (page) => `${page}\n${fence("ts", ["const x = 1;"])}\n\n${fence("typescript", ["const y = 2;"])}\n`));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result), ["include-missing", "include-missing"]);
  assert.equal(result.json.violations[0].file, "docs/public-docs/guides/intro.md");
  assert.equal(result.json.violations[0].line, 7);
});

test("include: a body that drifted from its file fails and names the first differing line", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/index.md", (page) => page.replace("  console.log(greeting);", "  console.log(greeting.toUpperCase());")));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result), ["include-mismatch"]);
  const [violation] = result.json.violations;
  assert.equal(violation.line, 6);
  assert.equal(violation.detail.ref, "src/greet.mjs");
  assert.equal(violation.detail.pageLine, 9);
  assert.equal(violation.detail.sourceLine, 3);
  assert.equal(violation.detail.expected, "  console.log(greeting);");
  assert.equal(violation.detail.found, "  console.log(greeting.toUpperCase());");
  assert.match(violation.message, /page line 9 \(source line 3\)/);
});

test("include: a body with an extra or a missing line fails", (t) => {
  const extra = writeTree(t, withPage("examples/cookbook/01-demo/README.md", (page) => page.replace('greet("cookbook");', 'greet("cookbook");\ngreet("again");')));
  const extraResult = run(extra);
  assert.deepEqual(codes(extraResult), ["include-mismatch"]);
  assert.match(extraResult.json.violations[0].message, /has 4 lines but .* has 3; extra line/);
  const missing = writeTree(t, withPage("examples/cookbook/01-demo/README.md", (page) => page.replace('\ngreet("cookbook");', "")));
  const missingResult = run(missing);
  assert.deepEqual(codes(missingResult), ["include-mismatch"]);
  assert.match(missingResult.json.violations[0].message, /missing source line 3/);
});

test("include: bad paths, bad ranges, dangling and malformed markers all fail", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/guides/intro.md", (page) => [
    page,
    "<!-- include: src/missing.mjs -->",
    fence("js", ["x"]),
    "",
    "<!-- include: src/greet.mjs#L4-L99 -->",
    fence("js", ["x"]),
    "",
    "<!-- include: src/greet.mjs#L2 -->",
    fence("js", ["x"]),
    "",
    "<!-- include: src/greet.mjs -->",
    "",
    "A paragraph, not a fence.",
    ""
  ].join("\n")));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result).sort(), ["include-dangling", "include-file-missing", "include-malformed", "include-range-invalid"]);
  const range = result.json.violations.find((violation) => violation.code === "include-range-invalid");
  assert.match(range.message, /has 5 lines/);
});

test("include: an unclosed fence fails", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/guides/intro.md", (page) => `${page}\n\`\`\`sh\necho never closed\n`));
  const result = run(root);
  assert.deepEqual(codes(result), ["fence-unclosed"]);
});

test("include: --fix rewrites drifted bodies from their files, keeps indentation, and then passes", (t) => {
  const files = withPage("docs/public-docs/index.md", (page) =>
    page.replace("  console.log(greeting);", "  console.log('stale');").replace("  return greeting;", "").replace("    console.log(greeting);", "    OLD LINE")
  );
  const root = writeTree(t, files);
  const before = run(root, ["--only", "include"]);
  assert.equal(before.status, 1);
  assert.equal(before.json.violationCount, 2);
  const fixed = run(root, ["--fix"]);
  assert.equal(fixed.status, 0, JSON.stringify(fixed.json?.violations));
  assert.deepEqual(fixed.json.fixed, [{ file: "docs/public-docs/index.md", fences: 2 }]);
  assert.equal(readFileSync(join(root, "docs/public-docs/index.md"), "utf8"), goodFiles()["docs/public-docs/index.md"]);
  assert.equal(run(root).status, 0);
});

test("include: --fix lengthens the fence when the included file contains a fence", (t) => {
  const files = goodFiles();
  files["docs/snippet.md"] = "# Snippet\n\n```sh\necho hi\n```\n";
  files["docs/public-docs/guides/intro.md"] += "\n<!-- include: docs/snippet.md -->\n```md\nold\n```\n";
  const root = writeTree(t, files);
  assert.equal(run(root, ["--fix"]).status, 0);
  const page = readFileSync(join(root, "docs/public-docs/guides/intro.md"), "utf8");
  assert.match(page, /````md\n# Snippet\n\n```sh\necho hi\n```\n````\n/);
});

// (b) verified-by ------------------------------------------------------------------------------

test("verified-by: a missing script and a marker with no fence both fail", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/guides/intro.md", (page) =>
    `${page}\n<!-- verified-by: scripts/gone.sh -->\n${fence("sh", ["omega run"])}\n\n<!-- verified-by: scripts/run-docs.sh -->\n\nprose\n`
  ));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result).sort(), ["verified-by-dangling", "verified-by-missing"]);
});

// (c) citations --------------------------------------------------------------------------------

test("citation: missing files, bare names, out-of-range lines and absolute paths fail", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/guides/intro.md", (page) =>
    `${page}\nSee \`src/gone.ts:3\`, \`greet.mjs:2\`, \`src/greet.mjs:6\`, \`src/greet.mjs:4-9\`, and \`/etc/hosts.txt:1\`, and \`src:1\`.\n`
  ));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result), ["citation-line-out-of-range", "citation-line-out-of-range", "citation-missing-file", "citation-missing-file", "citation-not-repo-relative"]);
  const bare = result.json.violations.find((violation) => violation.detail?.citation === "greet.mjs:2");
  assert.deepEqual(bare.detail.suggestions, ["src/greet.mjs"]);
  assert.match(bare.message, /did you mean src\/greet\.mjs\?/);
});

const STORE = [
  "/** Keeps runs in this process. */", // 1
  "export class RunStore {",
  "  readonly size = 0;",
  "",
  "  putRun(", // 5
  "    run: string",
  "  ): string {",
  "    if (run) {",
  "      return run;",
  "    } else {", // 10
  '      return "none";',
  "    }",
  "  }",
  "}",
  "", // 15
  "export function openStore(): RunStore {",
  "  return new RunStore();",
  "}",
  "",
  "export const DEFAULT_LIMIT = 20;", // 20
  ""
].join("\n");

/** The citation violations of one sentence about `src/store.ts` and `src/limits.ts`. */
function citing(t, sentence) {
  const files = withPage("docs/public-docs/guides/intro.md", (page) => `${page}\n${sentence}\n`);
  files["src/store.ts"] = STORE;
  files["src/limits.ts"] = "export const other = 1;\n\nexport interface RunLimits {\n  turns: number;\n}\n\nexport function start() {\n  bootWorker(\n    other\n  );\n}\n";
  return run(writeTree(t, files), ["--only", "citation"]).json.violations;
}

test("citation: lines beside the symbol the page names fail, and the report says where it is declared", (t) => {
  const [violation, ...rest] = citing(t, "- `openStore()` in `src/store.ts:20` opens it.");
  assert.equal(rest.length, 0);
  assert.equal(violation.code, "citation-symbol-elsewhere");
  assert.equal(violation.line, 7);
  assert.deepEqual(violation.detail, { citation: "src/store.ts:20", name: "openStore", declared: ["src/store.ts:16"] });
  assert.match(violation.message, /names `openStore` before `src\/store\.ts:20`, but the cited lines do not show it\. It is declared at `src\/store\.ts:16`/);
  for (const sentence of [
    "`RunStore`: `src/store.ts:20`.",
    "| `DEFAULT_LIMIT` | `src/store.ts:2-4` |",
    "`store.openStore` (`src/store.ts:3`, `src/store.ts:20`)",
    "The store (`RunStore` at src/store.ts:20).",
    "`putRun` at `src/store.ts:20`.", // a method with its signature over several lines
    "`RunStore` keeps the runs. `openStore` at `src/store.ts:20`." // the sentence before names another symbol
  ]) {
    assert.deepEqual(citing(t, sentence).map(({ code }) => code), ["citation-symbol-elsewhere"], sentence);
  }
});

test("citation: a symbol that moved to another file of the package fails", (t) => {
  const [violation] = citing(t, "`RunLimits` (`src/store.ts:20`) bounds a run.");
  assert.equal(violation.code, "citation-symbol-elsewhere");
  assert.deepEqual(violation.detail.declared, ["src/limits.ts:3"]);
});

test("citation: lines that show the symbol, document it, or lie inside it pass", (t) => {
  for (const sentence of [
    "`openStore` at `src/store.ts:16`.",
    "`RunStore` at `src/store.ts:1`.", // its doc comment
    "`RunStore` at `src/store.ts:3`.", // a member
    "`putRun` at `src/store.ts:9`.", // its body, under a signature of several lines
    "`putRun` at `src/store.ts:11`.", // its body, after an else
    "`openStore` at `src/store.ts:20`, `src/store.ts:16`." // one of the citations shows it
  ]) {
    assert.deepEqual(citing(t, sentence), [], sentence);
  }
});

test("citation: text that does not name exactly one symbol before the citation is not compared", (t) => {
  for (const sentence of [
    "`openStore` and `RunStore`: `src/store.ts:20`.",
    "`openStore` reads the limit first (`src/store.ts:20`).",
    "| `openStore` | `RunStore` | `src/store.ts:20` |",
    "`stream` at `src/store.ts:20`.",
    "`gone.someName` at `src/store.ts:20`.", // declared nowhere in the package
    "`bootWorker` at `src/store.ts:20`." // only called there, over several lines
  ]) {
    assert.deepEqual(citing(t, sentence), [], sentence);
  }
});

test("citation: a directory cited with a line fails", (t) => {
  const files = goodFiles();
  files["docs/public-docs/guides/intro.md"] += "\nSee `src/lib.ts:1`.\n";
  files["src/lib.ts/keep.txt"] = "x\n";
  const result = run(writeTree(t, files));
  assert.deepEqual(codes(result), ["citation-not-a-file"]);
});

// (c2) citation lock ---------------------------------------------------------------------------

const MATH = ["export function add(a, b) {", "  return a + b;", "}", "", "export function double(x) {", "  return add(x, x);", "}"];
const MATH_PAGE = "docs/public-docs/guides/math.md";
const LOCK = "docs/citations.lock.json";

/** goodFiles plus a file cited three times (one citation twice) that the include fences do not read. */
function lockFiles() {
  const files = goodFiles();
  files["src/math.mjs"] = `${MATH.join("\n")}\n`;
  files[MATH_PAGE] = "# Math\n\n`add` is `src/math.mjs:1-3`; `double` calls it at src/math.mjs:6, and once more: src/math.mjs:6.\n";
  return files;
}

/** The lock's hash, written out independently of the checker. */
function sha(lines) {
  return createHash("sha256").update(lines.map((line) => line.trim()).join("\n")).digest("hex").slice(0, 12);
}

const EXPECTED_LOCK = {
  [MATH_PAGE]: {
    "src/math.mjs:1-3": [{ text: "export function add(a, b) {", sha: sha(MATH.slice(0, 3)) }],
    "src/math.mjs:6": [
      { text: "return add(x, x);", sha: sha([MATH[5]]) },
      { text: "return add(x, x);", sha: sha([MATH[5]]) }
    ]
  },
  "docs/public-docs/index.md": {
    "src/greet.mjs:2-4": [{ text: "const greeting = `hello, ${name}`;", sha: sha(greetLines.slice(1, 4)) }],
    "src/greet.mjs:5": [{ text: "}", sha: sha(["}"]) }]
  }
};

function lockedTree(t, files = lockFiles()) {
  const root = writeTree(t, files);
  const written = run(root, ["--update-lock"]);
  assert.equal(written.status, 0, JSON.stringify(written.json?.violations));
  return root;
}

function editFile(root, relative, transform) {
  writeFileSync(join(root, relative), transform(readFileSync(join(root, relative), "utf8")));
}

test("citation-lock: --update-lock writes the expected entries, round-trips byte for byte, and then passes", (t) => {
  const root = writeTree(t, lockFiles());
  const first = run(root, ["--update-lock"]);
  assert.equal(first.status, 0, JSON.stringify(first.json.violations));
  assert.deepEqual(first.json.citationLock.updated, { file: LOCK, entries: 5, added: 5, removed: 0, rerecorded: [] });
  const text = readFileSync(join(root, LOCK), "utf8");
  const lock = JSON.parse(text);
  assert.equal(lock.version, 1);
  assert.deepEqual(lock.docs, EXPECTED_LOCK);
  assert.equal(first.json.citationLock.matched, 5);

  const second = run(root, ["--update-lock"]);
  assert.deepEqual(second.json.citationLock.updated, { file: LOCK, entries: 5, added: 0, removed: 0, rerecorded: [] });
  assert.equal(readFileSync(join(root, LOCK), "utf8"), text, "a second --update-lock on the same tree changes nothing");
  const checked = run(root);
  assert.equal(checked.status, 0);
  assert.equal(checked.json.citationLock.matched, 5);

  // --paths re-records one page and keeps the others; a full run drops pages it no longer scans.
  editFile(root, LOCK, (content) => content.replace('"docs": {', '"docs": {\n    "docs/public-docs/gone.md": { "src/math.mjs:1": [{ "text": "x", "sha": "000000000000" }] },'));
  assert.match(run(root).stdout, /"stale": 1/);
  run(root, ["--update-lock", "--paths", MATH_PAGE]);
  assert.ok(JSON.parse(readFileSync(join(root, LOCK), "utf8")).docs["docs/public-docs/gone.md"], "--paths keeps other pages' entries");
  run(root, ["--update-lock"]);
  assert.equal(readFileSync(join(root, LOCK), "utf8"), text, "a full --update-lock drops the page that is gone");
});

test("citation-lock: a line inserted in the cited file fails, names where the text went, and a repoint passes", (t) => {
  const root = lockedTree(t);
  editFile(root, "src/math.mjs", (content) => `// a new first line\n${content}`);
  const broken = run(root);
  assert.equal(broken.status, 1);
  assert.deepEqual(codes(broken), ["citation-lock-changed", "citation-lock-changed", "citation-lock-changed"]);
  const [range, first, second] = broken.json.violations;
  assert.equal(range.file, MATH_PAGE);
  assert.equal(range.line, 3);
  assert.equal(range.detail.suggestion, "src/math.mjs:2-4");
  assert.match(range.message, /citation `src\/math\.mjs:1-3` no longer shows its locked text "export function add\(a, b\) \{": line 1 now reads "\/\/ a new first line"; the locked text is now at `src\/math\.mjs:2-4`/);
  assert.equal(first.detail.suggestion, "src/math.mjs:7");
  assert.equal(second.detail.occurrence, 1);
  assert.match(second.message, /\(occurrence 2 on this page\)/);

  editFile(root, MATH_PAGE, (page) => page.replace("src/math.mjs:1-3", "src/math.mjs:2-4").replaceAll("src/math.mjs:6", "src/math.mjs:7"));
  const repointed = run(root);
  assert.equal(repointed.status, 0, JSON.stringify(repointed.json.violations));
  assert.equal(repointed.json.citationLock.renumbered.length, 3);
  const human = spawnSync(process.execPath, [checkerPath, "--root", root, "--no-gates"], { encoding: "utf8" });
  assert.match(human.stdout, /3 citation\(s\) show their locked text under new line numbers; --update-lock renames their entries/);

  const renamed = run(root, ["--update-lock"]);
  assert.equal(renamed.json.citationLock.renumbered.length, 0);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, LOCK), "utf8")).docs[MATH_PAGE]), ["src/math.mjs:2-4", "src/math.mjs:7"]);
});

test("citation-lock: a repoint to the wrong lines is not accepted as a rename", (t) => {
  const root = lockedTree(t);
  editFile(root, "src/math.mjs", (content) => `// a new first line\n${content}`);
  editFile(root, MATH_PAGE, (page) => page.replace("src/math.mjs:1-3", "src/math.mjs:3-5").replaceAll("src/math.mjs:6", "src/math.mjs:7"));
  const result = run(root);
  assert.deepEqual(codes(result), ["citation-lock-missing"]);
  assert.equal(result.json.violations[0].detail.citation, "src/math.mjs:3-5");
});

test("citation-lock: adjacent citations shifted by one pass when repointed and both fail when not", (t) => {
  const files = lockFiles();
  files[MATH_PAGE] = "# Math\n\n`double` opens at src/math.mjs:5 and returns at src/math.mjs:6.\n";
  const root = lockedTree(t, files);
  editFile(root, "src/math.mjs", (content) => `// a new first line\n${content}`);
  const unhealed = run(root);
  assert.deepEqual(codes(unhealed), ["citation-lock-changed", "citation-lock-changed"], "the drifted src/math.mjs:6 must not borrow src/math.mjs:5's entry");
  assert.deepEqual(unhealed.json.violations.map((violation) => violation.detail.suggestion), ["src/math.mjs:6", "src/math.mjs:7"]);

  editFile(root, MATH_PAGE, (page) => page.replace("src/math.mjs:6", "src/math.mjs:7").replace("src/math.mjs:5", "src/math.mjs:6"));
  const healed = run(root);
  assert.equal(healed.status, 0, JSON.stringify(healed.json.violations));
  assert.deepEqual(healed.json.citationLock.renumbered, [
    { file: MATH_PAGE, citation: "src/math.mjs:6", lockedAs: "src/math.mjs:5" },
    { file: MATH_PAGE, citation: "src/math.mjs:7", lockedAs: "src/math.mjs:6" }
  ]);
  assert.equal(healed.json.citationLock.stale, 0);
});

test("citation-lock: a new citation has no entry and fails with the --update-lock hint", (t) => {
  const root = lockedTree(t);
  editFile(root, MATH_PAGE, (page) => `${page}\nAlso src/math.mjs:5.\n`);
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result), ["citation-lock-missing"]);
  assert.match(result.json.violations[0].message, /no entry in docs\/citations\.lock\.json; .*--update-lock --paths docs\/public-docs\/guides\/math\.md/);
});

test("citation-lock: removed or edited cited text is reported as gone, or as moved with changed lines", (t) => {
  const root = lockedTree(t);
  editFile(root, "src/math.mjs", (content) => content.replace("return add(x, x);", "return 2 * x;").replace("return a + b;", "return b + a;"));
  const result = run(root);
  assert.deepEqual(codes(result), ["citation-lock-changed", "citation-lock-changed", "citation-lock-changed"]);
  const [range, gone] = result.json.violations;
  assert.match(range.message, /the locked first line is now at line 1 of `src\/math\.mjs`, but the lines after it changed/);
  assert.equal(range.detail.suggestion, null);
  assert.match(gone.message, /the locked text is no longer in `src\/math\.mjs`; the code it cited was changed or removed/);

  const shrunk = lockedTree(t);
  editFile(shrunk, "src/math.mjs", () => `${MATH.slice(0, 5).join("\n")}\n`);
  const outOfRange = run(shrunk);
  assert.deepEqual(codes(outOfRange), ["citation-line-out-of-range", "citation-line-out-of-range", "citation-lock-changed", "citation-lock-changed"]);
  assert.match(outOfRange.json.violations.find((violation) => violation.code === "citation-lock-changed").message, /`src\/math\.mjs` has 5 lines/);
});

test("citation-lock: --update-lock re-records changed text and lists every entry it re-recorded", (t) => {
  const root = lockedTree(t);
  editFile(root, "src/math.mjs", (content) => content.replace("return add(x, x);", "return 2 * x;"));
  assert.equal(run(root).status, 1);
  const updated = run(root, ["--update-lock"]);
  assert.equal(updated.status, 0);
  assert.deepEqual(updated.json.citationLock.updated.rerecorded, [
    { file: MATH_PAGE, citation: "src/math.mjs:6", occurrence: 0, was: "return add(x, x);", now: "return 2 * x;" },
    { file: MATH_PAGE, citation: "src/math.mjs:6", occurrence: 1, was: "return add(x, x);", now: "return 2 * x;" }
  ]);
  const human = spawnSync(process.execPath, [checkerPath, "--root", root, "--no-gates", "--update-lock"], { encoding: "utf8" });
  assert.match(human.stdout, /--update-lock: wrote docs\/citations\.lock\.json \(5 entries; 0 added, 0 removed, 0 re-recorded with new text\)/);
});

test("citation-lock: an unreadable lockfile is a violation, not a skip", (t) => {
  for (const content of ["{ not json", JSON.stringify({ version: 2, docs: {} })]) {
    const files = lockFiles();
    files[LOCK] = content;
    const result = run(writeTree(t, files));
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result), ["citation-lock-unreadable"]);
    assert.equal(result.json.violations[0].file, LOCK);
  }
});

// (c3) sharded citation lock (spec 4.4): one file per page under docs/citations.lock/ ---------

const SHARDS = "docs/citations.lock";
const shardOf = (page) => `${SHARDS}/${page}.json`;
const sharder = fileURLToPath(new URL("./docs/gates/_citation-lock-shards.mjs", import.meta.url));

function shardedTree(t) {
  const root = lockedTree(t);
  const migrated = spawnSync(process.execPath, [sharder, "--root", root, "--from", LOCK, "--to", SHARDS, "--remove-source"], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr);
  assert.match(migrated.stdout, /2 shard\(s\), 5 entries; source: 2 page\(s\), 5 entries; equal entry for entry: true; re-serialised byte for byte: true/);
  return root;
}

test("citation-lock (sharded): the shards equal the single-file lock entry for entry, and the checker reads them", (t) => {
  const root = shardedTree(t);
  for (const [page, entries] of Object.entries(EXPECTED_LOCK)) {
    const shard = JSON.parse(readFileSync(join(root, shardOf(page)), "utf8"));
    assert.equal(shard.version, 1);
    assert.deepEqual(shard.docs, { [page]: entries });
  }
  const checked = run(root);
  assert.equal(checked.status, 0, JSON.stringify(checked.json.violations));
  assert.equal(checked.json.citationLock.file, SHARDS);
  assert.equal(checked.json.citationLock.matched, 5);
  editFile(root, "src/math.mjs", (text) => `// a new first line\n${text}`);
  assert.deepEqual(codes(run(root, ["--only", "citation-lock"])), ["citation-lock-changed", "citation-lock-changed", "citation-lock-changed"]);
});

test("citation-lock (sharded): --update-lock --paths rewrites only that page's shard; a page with no citations loses its shard", (t) => {
  const root = shardedTree(t);
  const indexShard = readFileSync(join(root, shardOf("docs/public-docs/index.md")), "utf8");
  editFile(root, MATH_PAGE, (text) => text.replace("src/math.mjs:1-3", "src/math.mjs:1-2"));
  const updated = run(root, ["--update-lock", "--paths", MATH_PAGE]);
  assert.equal(updated.status, 0, JSON.stringify(updated.json.violations));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, shardOf(MATH_PAGE)), "utf8")).docs[MATH_PAGE]).sort(), ["src/math.mjs:1-2", "src/math.mjs:6"]);
  assert.equal(readFileSync(join(root, shardOf("docs/public-docs/index.md")), "utf8"), indexShard, "the other page's shard is untouched");
  editFile(root, MATH_PAGE, () => "# Math\n\nNo citations now.\n");
  run(root, ["--update-lock", "--paths", MATH_PAGE]);
  assert.equal(existsSync(join(root, shardOf(MATH_PAGE))), false);
});

test("citation-lock (sharded): a --paths update never rewrites or sweeps another page's shard (parallel packets)", (t) => {
  const root = shardedTree(t);
  // Another packet's shard, written while this run works: no page of this tree cites it, and a
  // stale snapshot of the index page's shard must not be written back either.
  const foreign = shardOf("docs/public-docs/other.md");
  const foreignText = '{\n  "version": 1,\n  "about": "x",\n  "docs": {\n    "docs/public-docs/other.md": {\n      "src/math.mjs:1": [{ "text": "x", "sha": "000000000000" }]\n    }\n  }\n}\n';
  writeFileSync(join(root, foreign), foreignText);
  editFile(root, shardOf("docs/public-docs/index.md"), (text) => text.replace('"about": ', '"about": "edited elsewhere", "was": '));
  const indexText = readFileSync(join(root, shardOf("docs/public-docs/index.md")), "utf8");
  editFile(root, MATH_PAGE, (text) => text.replace("src/math.mjs:1-3", "src/math.mjs:1-2"));
  assert.equal(run(root, ["--update-lock", "--only", "citation-lock", "--paths", MATH_PAGE]).status, 0);
  assert.equal(readFileSync(join(root, foreign), "utf8"), foreignText);
  assert.equal(readFileSync(join(root, shardOf("docs/public-docs/index.md")), "utf8"), indexText);
  run(root, ["--update-lock", "--only", "citation-lock"]);
  assert.equal(existsSync(join(root, foreign)), false, "a full run drops the shard of a page it does not scan");
});

test("citation-lock (sharded): a shard naming another page, or both lock forms at once, is unreadable", (t) => {
  const root = shardedTree(t);
  writeFileSync(join(root, LOCK), readFileSync(join(root, shardOf(MATH_PAGE)), "utf8"));
  assert.match(run(root, ["--only", "citation-lock"]).json.violations[0].message, /both exist/);
  rmSync(join(root, LOCK));
  mkdirSync(join(root, SHARDS, "docs/public-docs/other"), { recursive: true });
  writeFileSync(join(root, SHARDS, "docs/public-docs/other/moved.md.json"), readFileSync(join(root, shardOf(MATH_PAGE)), "utf8"));
  const moved = run(root, ["--only", "citation-lock"]);
  assert.deepEqual(codes(moved), ["citation-lock-unreadable"]);
  assert.match(moved.json.violations[0].message, /must hold exactly the page docs\/public-docs\/other\/moved\.md/);
});

// (d) links ------------------------------------------------------------------------------------

test("link: broken relative links, reference links and src= fail; case must match exactly", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/guides/intro.md", (page) =>
    [page, "[gone](../gone.md) [case](../../../readme.md) [ref][r] <img src=\"../img/logo.png\">", "", "[r]: ./missing.md", ""].join("\n")
  ));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result), ["link-broken", "link-broken", "link-broken", "link-broken"]);
  const caseLink = result.json.violations.find((violation) => violation.detail.target === "../../../readme.md");
  assert.equal(caseLink.detail.resolved, "readme.md");
});

test("link: a #L fragment past the end of a source file fails", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/guides/intro.md", (page) => `${page}\n[lines](../../../src/greet.mjs#L4-L8)\n`));
  const result = run(root);
  assert.deepEqual(codes(result), ["link-line-out-of-range"]);
});

test("link: a link that leaves the repository fails", (t) => {
  const root = writeTree(t, withPage("README.md", (page) => `${page}\n[outside](../elsewhere/README.md)\n`));
  assert.deepEqual(codes(run(root)), ["link-broken"]);
});

// (e) cli families -----------------------------------------------------------------------------

test("cli-families: a missing family and an invented one both fail", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/reference/cli.md", (page) => page.replace("| `worker` | drains runs |\n", "").replace("Run `omega help --all`", "Run `omega frobnicate --now`")));
  const result = run(root, ALL_CHECKS);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result), ["cli-family-missing", "cli-family-extra"]);
  assert.deepEqual(result.json.cliFamilies.missing, ["worker"]);
  assert.deepEqual(result.json.cliFamilies.extra, ["frobnicate"]);
  const extra = result.json.violations.find((violation) => violation.code === "cli-family-extra");
  assert.equal(extra.line, 18);
});

test("cli-families: a name is an alias only where the page declares it; elsewhere it is an extra", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/reference/cli.md", (page) => page.replace("Aliases: `omega connect`, `omega onboard`.", "Use `omega connect` or `omega onboard`.")));
  const result = run(root, ALL_CHECKS);
  assert.equal(result.status, 1);
  assert.deepEqual(result.json.cliFamilies.extra, ["connect", "onboard"]);
  assert.deepEqual(result.json.cliFamilies.pageAliases, ["benches", "bn"]);
});

test("cli-families: a CLI that fails is a violation, not a silent pass", (t) => {
  const files = goodFiles();
  files["cli/fake.mjs"] = "process.stderr.write('boom');\nprocess.exit(3);\n";
  const result = run(writeTree(t, files), ALL_CHECKS);
  assert.equal(result.status, 1);
  assert.deepEqual(codes(result), ["cli-help-unavailable"]);
});

test("cli-families: skipped with a note when reference/cli.md does not exist; --cli-help-file works", (t) => {
  const files = goodFiles();
  delete files["docs/public-docs/reference/cli.md"];
  const skipped = run(writeTree(t, files), ALL_CHECKS);
  assert.equal(skipped.status, 0);
  assert.equal(skipped.json.cliFamilies.skipped, true);
  const withFile = goodFiles();
  withFile["help.txt"] = HELP.replace("  omega worker --run-store .omega/runs.json\n", "  omega worker\n  omega gateway --platform telegram\n");
  const root = writeTree(t, withFile);
  const result = run(root, ["--only", "cli-families", "--cli-help-file", join(root, "help.txt")]);
  assert.equal(result.status, 1);
  assert.deepEqual(result.json.cliFamilies.missing, ["gateway"]);
});

test("cli-families: a family main() dispatches but help --all leaves out may be documented; an undispatched one may not", (t) => {
  const files = withPage("docs/public-docs/reference/cli.md", (page) => `${page}\n## \`omega serve\`\n\nRequires a hosted server. Also \`omega frobnicate\`.\n`);
  const withoutDispatch = run(writeTree(t, files), ALL_CHECKS);
  assert.equal(withoutDispatch.status, 1);
  assert.deepEqual(withoutDispatch.json.cliFamilies.extra, ["frobnicate", "serve"]);
  assert.match(withoutDispatch.json.cliFamilies.note, /cli\/cli-main\.js does not exist/);

  files["cli/cli-main.js"] = [
    "export async function main(argv) {",
    "  const command = argv[0];",
    '  if (command === "setup" || command === "connect") return 0;',
    '  if (command === "serve") return 0;',
    '  if (command === "run") return 0;',
    "  throw new Error(`Unknown command: ${command}`);",
    "}",
    ""
  ].join("\n");
  const withDispatch = run(writeTree(t, files), ALL_CHECKS);
  assert.equal(withDispatch.status, 1);
  assert.deepEqual(withDispatch.json.cliFamilies.extra, ["frobnicate"]);
  assert.deepEqual(withDispatch.json.cliFamilies.hiddenFromHelp, ["serve"]);
  assert.equal(withDispatch.json.cliFamilies.dispatchSource, "cli/cli-main.js");

  files["docs/public-docs/reference/cli.md"] = files["docs/public-docs/reference/cli.md"].replace(" Also \`omega frobnicate\`.", "");
  const human = spawnSync(process.execPath, [checkerPath, "--root", writeTree(t, files), "--no-gates", ...ALL_CHECKS], { encoding: "utf8" });
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /not in help --all \(allowed\): serve/);
});

test("--paths that selects no page exits 2 instead of passing on zero files", (t) => {
  const root = writeTree(t, goodFiles());
  for (const paths of ["examples/cookbok", "docs/public-docs/nope.md", "src", "README.md,examples/cookbok"]) {
    const result = spawnSync(process.execPath, [checkerPath, "--root", root, "--paths", paths], { encoding: "utf8" });
    assert.equal(result.status, 2, `${paths}: ${result.stdout}`);
    assert.match(result.stderr, /matched no page this gate checks/);
  }
  assert.equal(run(root, ["--paths", "examples/cookbook"]).status, 0);
});

// Scope and arguments --------------------------------------------------------------------------

test("--paths limits the files checked and --only limits the checks", (t) => {
  const root = writeTree(t, withPage("docs/public-docs/guides/intro.md", (page) => `${page}\n[gone](../gone.md) \`src/gone.ts:1\`\n`));
  const all = run(root);
  assert.deepEqual(codes(all), ["citation-missing-file", "link-broken"]);
  const limited = run(root, ["--paths", "README.md,docs/developer-guide"]);
  assert.equal(limited.status, 0);
  assert.deepEqual(limited.json.checkedFiles, ["README.md", "docs/developer-guide/01-start.md"]);
  const onlyLinks = run(root, ["--only", "link"]);
  assert.deepEqual(codes(onlyLinks), ["link-broken"]);
});

test("unknown arguments exit 2", (t) => {
  const root = writeTree(t, goodFiles());
  const result = spawnSync(process.execPath, [checkerPath, "--root", root, "--frobnicate"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown argument/);
  const badCheck = spawnSync(process.execPath, [checkerPath, "--root", root, "--only", "spelling"], { encoding: "utf8" });
  assert.equal(badCheck.status, 2);
});

// Parsers --------------------------------------------------------------------------------------

test("parsers: citations skip URLs and link targets; links skip code spans and schemes", () => {
  assert.deepEqual(
    extractCitations("see `packages/core/src/a.ts:12-20`, [b.ts:3](x/b.ts#L3) and http://h/c.ts:4 or localhost:8787").map((c) => c.raw),
    ["packages/core/src/a.ts:12-20", "b.ts:3"]
  );
  assert.deepEqual(extractLinks("[a](a.md) `[b](b.md)` [c](<c d.md>) [e](mailto:x@y) ![i](img/i.png \"t\")"), ["a.md", "c d.md", "mailto:x@y", "img/i.png"]);
  const help = parseHelpFamilies(HELP);
  assert.deepEqual([...help.families.keys()], ["setup", "update", "run", "bench", "worker"]);
  assert.deepEqual([...help.aliases], ["upgrade"]);
  const page = parseDocFamilies(goodFiles()["docs/public-docs/reference/cli.md"]);
  assert.deepEqual([...page.families.keys()].sort(), ["bench", "help", "run", "setup", "update", "upgrade", "worker"]);
  assert.deepEqual([...page.aliases].sort(), ["benches", "bn", "connect", "onboard"]);
});
