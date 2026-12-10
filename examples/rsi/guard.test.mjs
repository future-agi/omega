// framework-rsi.mjs and bootstrap.mjs revert (git checkout/clean) and commit in
// the repository they run against, so on a tree with uncommitted work they would
// discard it or sweep it into an RSI commit. Both must refuse a dirty tree before
// doing anything else.
//
// Run: node --test examples/rsi/guard.test.mjs
//
// A `git` shim first on PATH reports a dirty (or clean) status and logs every
// invocation; OMEGA_REPO_ROOT points both scripts at a temporary fixture directory,
// so git mutations target the fixture; script files and built imports remain repository inputs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = fileURLToPath(new URL(".", import.meta.url));
const scripts = {
  framework: join(here, "framework-rsi.mjs"),
  bootstrap: join(here, "bootstrap.mjs")
};

function sandbox(t, { dirty }) {
  const root = mkdtempSync(join(tmpdir(), "omega-rsi-guard-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bin = join(root, "bin");
  const repo = join(root, "repo");
  const home = join(root, "home");
  for (const directory of [bin, repo, home, join(repo, "examples", "rsi")]) mkdirSync(directory, { recursive: true });
  const log = join(root, "git.log");
  writeFileSync(log, "");
  const status = dirty ? "printf ' M packages/core/src/example.ts\\n?? notes.md\\n'" : ":";
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${log}'`,
    'case "$*" in',
    `  *"status --porcelain"*) ${status} ;;`,
    "  *\"rev-parse HEAD\"*) printf '0123456789abcdef0123456789abcdef01234567\\n' ;;",
    "esac",
    "exit 0",
    ""
  ].join("\n"));
  chmodSync(join(bin, "git"), 0o755);
  // No TB run is ever "active" inside the test.
  writeFileSync(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "pgrep"), 0o755);
  // bootstrap.mjs spawns this child; it reports a merged generation so an unguarded
  // bootstrap would go on to `git add` + `git commit`.
  writeFileSync(join(repo, "examples", "rsi", "self-develop.mjs"),
    "import { writeFileSync } from 'node:fs';\n" +
    "writeFileSync(process.env.OMEGA_SELFDEV_RESULT, JSON.stringify({ merged: true, files: ['notes.md'], fitness: 1, reason: 'stub' }));\n");
  const envFile = join(root, "rsi.env");
  writeFileSync(envFile, "OPENAI_API_KEY=sk-test-not-a-real-key\n");
  // Override global fetch in the child; this is not a socket-level egress guard.
  const preload = join(root, "block-net.mjs");
  // Mark the fetch override with the testing symbol used by provider code.
  writeFileSync(preload, "globalThis.fetch = async (input) => { throw new TypeError(`network blocked by guard.test: ${String(input?.url ?? input)}`); };\n" +
    "Object.defineProperty(globalThis.fetch, Symbol.for('omega.testing.fetch'), { value: true });\n");
  return { bin, repo, home, log, envFile, preload };
}

function run(box, script, args, extraEnv = {}) {
  const env = { ...process.env, PATH: `${box.bin}:${process.env.PATH}`, HOME: box.home, OMEGA_REPO_ROOT: box.repo, ...extraEnv };
  delete env.OMEGA_ENV_FILE;
  if (extraEnv.OMEGA_ENV_FILE) env.OMEGA_ENV_FILE = extraEnv.OMEGA_ENV_FILE;
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(box.preload).href, script, ...args], {
    cwd: box.repo, encoding: "utf8", env, timeout: 60_000
  });
  return { ...result, gitCalls: readFileSync(box.log, "utf8").split("\n").filter(Boolean) };
}

const mutating = (calls) => calls.filter((call) => /(^|\s)(checkout|clean|commit|add|reset|restore)(\s|$)/.test(call));

test("framework-rsi.mjs refuses a dirty tree before it touches git state", (t) => {
  const box = sandbox(t, { dirty: true });
  const result = run(box, scripts.framework, ["tighten the verifier", "raman-fitting", "1"], { OMEGA_ENV_FILE: box.envFile });
  assert.equal(result.status, 2, `expected exit 2, got ${result.status}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /refusing to run on a dirty tree/);
  assert.deepEqual(mutating(result.gitCalls), [], `git calls: ${result.gitCalls.join(" | ")}`);
});

test("bootstrap.mjs refuses a dirty tree before it touches git state", (t) => {
  const box = sandbox(t, { dirty: true });
  const result = run(box, scripts.bootstrap, ["tighten the verifier", "core", "1", "1"]);
  assert.equal(result.status, 2, `expected exit 2, got ${result.status}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /refusing to run on a dirty tree/);
  assert.deepEqual(mutating(result.gitCalls), [], `git calls: ${result.gitCalls.join(" | ")}`);
});

test("a clean tree passes the guard and reaches each script's own argument checks", (t) => {
  const framework = run(sandbox(t, { dirty: false }), scripts.framework, ["goal"]);
  assert.equal(framework.status, 1);
  assert.match(framework.stderr, /OMEGA_ENV_FILE is required/);
  assert.doesNotMatch(framework.stderr, /dirty tree/);

  const bootstrap = run(sandbox(t, { dirty: false }), scripts.bootstrap, []);
  assert.equal(bootstrap.status, 2);
  assert.match(bootstrap.stderr, /usage: node bootstrap\.mjs/);
  assert.doesNotMatch(bootstrap.stderr, /dirty tree/);
  assert.deepEqual(mutating(framework.gitCalls.concat(bootstrap.gitCalls)), []);
});
