// The preload form of the sign-in guard fails a node --test file that tries to open a browser, even
// when the file catches the refusal, and leaves a clean file alone. Run: node --test scripts/lib/no-sign-in-preload.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const PRELOAD = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "no-sign-in-preload.mjs")).href;

// Stand-in `open` and `xdg-open` first on PATH for every case below: they trigger an opener on purpose,
// and if the guard ever stopped refusing, a stand-in would run (and say so) instead of a real browser.
const OPENERS = mkdtempSync(path.join(tmpdir(), "omega-sign-in-preload-openers-"));
for (const name of ["open", "xdg-open"]) {
  writeFileSync(path.join(OPENERS, name), '#!/bin/sh\necho "stand-in $(basename "$0") ran" >&2\nexit 3\n');
  chmodSync(path.join(OPENERS, name), 0o755);
}

function childEnv() {
  const env = { ...process.env, PATH: `${OPENERS}${path.delimiter}${process.env.PATH ?? ""}` };
  delete env.NODE_TEST_CONTEXT; // we are inside node --test ourselves; the child must report to us
  return env;
}

function runTestFile(source) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sign-in-preload-"));
  const file = path.join(dir, "case.test.mjs");
  writeFileSync(file, source);
  return spawnSync(process.execPath, ["--import", PRELOAD, "--test", "--test-reporter=spec", file], { encoding: "utf8", env: childEnv() });
}

function runScript(source) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sign-in-preload-"));
  const file = path.join(dir, "script.mjs");
  writeFileSync(file, source);
  return spawnSync(process.execPath, ["--import", PRELOAD, file], { encoding: "utf8", env: childEnv() });
}

const SWALLOWED_OPEN = [
  'import { spawn } from "node:child_process";',
  'import { test } from "node:test";',
  'test("opens a browser but swallows the error, like a best-effort opener", () => {',
  '  try { spawn("open", ["https://claude.ai/oauth/authorize"], { stdio: "ignore" }); } catch {}',
  "});"
].join("\n");

test("a node --test file that opens a browser fails, even though it caught the refusal", () => {
  const run = runTestFile(SWALLOWED_OPEN);
  assert.notEqual(run.status, 0, run.stdout);
  assert.match(run.stdout + run.stderr, /Tests must not reach a real sign-in/);
  assert.match(run.stdout + run.stderr, /opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\)/);
});

test("a clean node --test file passes", () => {
  const run = runTestFile('import { test } from "node:test";\ntest("ok", () => {});\n');
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a plain script that opens a browser exits non-zero and says why", () => {
  const run = runScript('import { spawn } from "node:child_process";\ntry { spawn("xdg-open", ["https://auth.openai.com/"]); } catch {}\nconsole.log("carried on");\n');
  assert.equal(run.stdout.trim(), "carried on");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /opens a browser \(xdg-open https:\/\/auth\.openai\.com\/\)/);
});

test("a process a test starts keeps a clean stdout (the preload adds no test hooks there)", () => {
  // The child inherits NODE_TEST_CONTEXT from the test file; a node:test hook in the preload would make
  // it print reporter data instead of its own output.
  const run = runTestFile([
    'import assert from "node:assert/strict";',
    'import { spawnSync } from "node:child_process";',
    'import { test } from "node:test";',
    `const PRELOAD = ${JSON.stringify(PRELOAD)};`,
    'test("child stdout", () => {',
    '  const child = spawnSync(process.execPath, ["--import", PRELOAD, "-e", "console.log(JSON.stringify({ ok: true }))"], { encoding: "utf8" });',
    '  assert.equal(child.stdout, "{\\"ok\\":true}\\n");',
    "});"
  ].join("\n"));
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("the NODE_OPTIONS entry loads the guard from a checkout path that contains a space", async () => {
  // Node splits NODE_OPTIONS on spaces. The entry is a percent-encoded data: URL, so a space in the
  // checkout path cannot split it. Prove it with a real copy under a directory with spaces.
  const root = path.join(mkdtempSync(path.join(tmpdir(), "omega-sign-in-preload-")), "a checkout with spaces");
  const lib = path.join(root, "scripts", "lib");
  mkdirSync(lib, { recursive: true });
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const file of ["no-sign-in-guard.mjs", "no-sign-in-classify.mjs", "no-sign-in-preload.mjs"]) cpSync(path.join(here, file), path.join(lib, file));
  const { signInGuardNodeOption } = await import(pathToFileURL(path.join(lib, "no-sign-in-guard.mjs")).href);
  const option = signInGuardNodeOption(pathToFileURL(path.join(lib, "no-sign-in-preload.mjs")).href);
  assert.ok(!option.includes(" ") && !option.includes('"'), option);
  const env = { ...childEnv(), NODE_OPTIONS: option };
  const run = spawnSync(process.execPath, ["-e", 'try { require("node:child_process").spawn("open", ["https://claude.ai/"]); } catch {} console.log("carried on");'], { encoding: "utf8", env });
  assert.equal(run.stdout.trim(), "carried on", run.stderr);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /opens a browser \(open https:\/\/claude\.ai\/\)/);
});

// A Node child that swallows a refused `open`; the parent ignores the child's exit status.
const NODE_CHILD_OPENS = [
  'import { spawnSync } from "node:child_process";',
  'const child = spawnSync(process.execPath, ["-e", "try { require(\'node:child_process\').spawn(\'open\', [\'https://claude.ai/oauth/authorize?state=child\']); } catch {} console.log(\'child carried on\')"], { encoding: "utf8" });',
  'console.log(child.stdout.trim());'
].join("\n");

test("a Node child of a guarded script is guarded through NODE_OPTIONS, and the script fails though it ignored the child", () => {
  const run = runScript(NODE_CHILD_OPENS);
  assert.doesNotMatch(run.stderr, /stand-in .* ran/);
  assert.equal(run.stdout.trim(), "child carried on", run.stderr);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /in child process \d+: opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\?state=child\)/);
});

test("a node --test file whose Node child is refused fails, even though the test ignored the child's exit status", () => {
  const [importLine, spawnLine, printLine] = NODE_CHILD_OPENS.split("\n");
  const run = runTestFile([
    importLine,
    'import { test } from "node:test";',
    'test("starts a CLI that opens a browser in its own child", () => {',
    `  ${spawnLine}`,
    `  ${printLine}`,
    "});"
  ].join("\n"));
  assert.notEqual(run.status, 0, run.stdout);
  assert.doesNotMatch(run.stdout + run.stderr, /stand-in .* ran/);
  assert.match(run.stdout + run.stderr, /Tests must not reach a real sign-in/);
  assert.match(run.stdout + run.stderr, /in child process \d+: opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\?state=child\)/);
});

test("a child under node --permission that cannot read the guard still runs (it cannot spawn either)", () => {
  const run = runScript([
    'import { spawnSync } from "node:child_process";',
    'import { tmpdir } from "node:os";',
    'const child = spawnSync(process.execPath, ["--permission", "--allow-fs-read=" + tmpdir(), "-e", "console.log(\'confined ran\')"], { encoding: "utf8" });',
    'console.log(child.stdout.trim(), child.status, JSON.stringify(child.stderr));'
  ].join("\n"));
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'confined ran 0 ""');
});

test("NODE_OPTIONS keeps other options and one copy of the guard", async () => {
  const { signInGuardNodeOption, withSignInGuardNodeOptions } = await import("./no-sign-in-guard.mjs");
  const option = signInGuardNodeOption();
  assert.equal(withSignInGuardNodeOptions(""), option);
  assert.equal(withSignInGuardNodeOptions("--max-old-space-size=512"), `--max-old-space-size=512 ${option}`);
  assert.equal(withSignInGuardNodeOptions(`--max-old-space-size=512 ${option}`), `--max-old-space-size=512 ${option}`);
});

test("NODE_OPTIONS without the guard drops exactly the guard's entry and keeps every other option", async () => {
  const { signInGuardNodeOption, withSignInGuardNodeOptions, withoutSignInGuardNodeOptions } = await import("./no-sign-in-guard.mjs");
  const option = signInGuardNodeOption();
  assert.equal(withoutSignInGuardNodeOptions(""), "");
  assert.equal(withoutSignInGuardNodeOptions(), "");
  assert.equal(withoutSignInGuardNodeOptions(option), "");
  assert.equal(withoutSignInGuardNodeOptions(`--max-old-space-size=512 ${option}`), "--max-old-space-size=512");
  assert.equal(withoutSignInGuardNodeOptions(`--max-old-space-size=512 ${option} --enable-source-maps`), "--max-old-space-size=512 --enable-source-maps");
  assert.equal(withoutSignInGuardNodeOptions(`${option} --no-warnings ${option}`), "--no-warnings");
  assert.equal(withoutSignInGuardNodeOptions("--max-old-space-size=512"), "--max-old-space-size=512");
  // Any other preload stays: only the guard's own entry is the caller's to remove.
  const other = "--import=data:text/javascript,console.log(1)";
  assert.equal(withoutSignInGuardNodeOptions(`${other} ${option}`), other);
  assert.equal(withoutSignInGuardNodeOptions("--require ./setup.cjs"), "--require ./setup.cjs");
  const elsewhere = signInGuardNodeOption("file:///elsewhere/no-sign-in-preload.mjs");
  assert.equal(withoutSignInGuardNodeOptions(`${elsewhere} ${option}`), elsewhere);
  assert.equal(withoutSignInGuardNodeOptions(`${elsewhere} ${option}`, "file:///elsewhere/no-sign-in-preload.mjs"), option);
  // The inverse of withSignInGuardNodeOptions.
  for (const current of ["", "--max-old-space-size=512", "--max-old-space-size=512 --enable-source-maps"]) {
    assert.equal(withoutSignInGuardNodeOptions(withSignInGuardNodeOptions(current)), current);
  }
});

test("the docs runners CI depends on run their examples under the guard", async () => {
  const { readFileSync } = await import("node:fs");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const scripts = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts;
  // node --test runners: the preload is loaded into every test file's process (the case above shows
  // that such a file fails when it reaches a sign-in, even after catching the refusal).
  for (const name of ["test:sdk-examples", "docs:mcp-test"]) {
    assert.match(scripts[name], /^node --import \.\/scripts\/lib\/no-sign-in-preload\.mjs --test /, `${name}: ${scripts[name]}`);
  }
  // Runners that start each example themselves: their own tests break an example on purpose.
  const runners = {
    "docs/developer-guide/examples/run-all.mjs": "docs/developer-guide/examples/run-all.test.mjs",
    "docs/memory/scripts/check-snippets.mjs": "docs/memory/scripts/check-snippets.test.mjs"
  };
  for (const [runner, testFile] of Object.entries(runners)) {
    assert.match(readFileSync(path.join(root, runner), "utf8"), /withSignInGuardNodeOptions\(/, runner);
    assert.match(readFileSync(path.join(root, testFile), "utf8"), /end to end: .*(?:opens a browser|browser opener)/, testFile);
  }
  assert.match(scripts["check:guide-examples"], /run-all\.mjs/);
  assert.match(scripts["check:memory-snippets"], /check-snippets\.test\.mjs .*node docs\/memory\/scripts\/check-snippets\.mjs/);
});
