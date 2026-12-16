// ci.yml's workspace-tests job runs every workspace package's tests, in the shards scripts/workspace-tests.mjs names, as an
// independent blocking job: no `needs`, no `if`, so a red check earlier in verify cannot hide a failing test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SHARDS, testArgs, testedPackages } from "./workspace-tests.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CI = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
const POLICY = JSON.parse(readFileSync(join(ROOT, ".github/workflow-policy.json"), "utf8"));

/** The text of one top-level job: from `  <name>:` to the next two-space-indented key or the end. */
function job(name) {
  const lines = CI.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) return undefined;
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

test("every package with a test script is in exactly one shard", () => {
  const sharded = Object.values(SHARDS).flat();
  assert.deepEqual(
    [...sharded].sort(),
    testedPackages(),
    "the shards list each tested package, and only those",
  );
  assert.equal(new Set(sharded).size, sharded.length, "no package is in two shards");
});

test("the shards pass the same arguments as the root pnpm test", () => {
  const rootTest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.test;
  assert.match(
    rootTest,
    /--filter=!@omega\/cli --filter=!@omega\/hub -r --sort --no-bail test --exclude '\*\*\/\*\.live\.test\.ts'/,
  );
  assert.deepEqual(testArgs("core"), ["--exclude", "**/*.live.test.ts"]);
  assert.deepEqual(testArgs("cli"), []);
  assert.deepEqual(testArgs("hub"), []);
});

test("ci.yml runs each shard in the workspace-tests job, independent of verify and required", () => {
  const source = job("workspace-tests");
  assert.ok(source, "ci.yml has a workspace-tests job");
  assert.doesNotMatch(source, /^ {4}(?:needs|if|continue-on-error):/m);
  assert.match(source, /^ {4}runs-on: ubuntu-24.04$/m);
  assert.match(source, /^ {6}fail-fast: false$/m);
  const matrix = /^ {8}shard: \[(.+)\]$/m.exec(source);
  assert.ok(matrix, "the job has a shard matrix");
  assert.deepEqual(
    matrix[1].split(",").map((name) => name.trim()),
    Object.keys(SHARDS),
  );
  assert.match(source, /^ {8}run: pnpm install --frozen-lockfile$/m);
  assert.match(source, /^ {8}run: pnpm build$/m);
  assert.match(source, /playwright install --with-deps chromium/);
  assert.match(source, /setup-venvs\.sh "\$RUNNER_TEMP\/python-fixtures" asgi asgi-nouvicorn/);
  assert.match(
    source,
    /^ {10}SHARD: \$\{\{ matrix\.shard \}\}\n {8}run: node scripts\/workspace-tests\.mjs --shard "\$SHARD"$/m,
  );
  assert.ok(
    source.indexOf("run: pnpm build") < source.indexOf("run: node scripts/workspace-tests.mjs"),
  );
  assert.ok(
    POLICY.requiredChecks["ci.yml"].includes("workspace-tests"),
    "workspace-tests is a required check",
  );
});

test("pnpm test:quarantined runs the quarantined files", () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
  assert.equal(scripts["test:quarantined"], "node scripts/workspace-tests.mjs --quarantined");
});
