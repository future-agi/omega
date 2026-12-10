/**
 * scripts/docs/run-snippets.mjs: the tests run through it, and its rules fire on known positives.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { networkGuardInstalled } from "./no-network.ts";
import { signInGuardInstalled } from "../../../scripts/lib/no-sign-in-guard.mjs";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const RUNNER = join(REPO, "scripts/docs/run-snippets.mjs");
const scratch = mkdtempSync(join(tmpdir(), "omega-docs-snippets-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

interface RunnerModule {
  pathsProblems(tsconfigPath?: string): { file: string; why: string }[];
}

function tree(name: string, files: Record<string, string>): string {
  const root = join(scratch, name);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

function runner(...args: string[]) {
  const r = spawnSync(process.execPath, [RUNNER, ...args], { cwd: REPO, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const PASSING_TEST = 'import { test } from "node:test";\nimport { main } from "./hello.ts";\ntest("hello", async () => { if ((await main()) !== "hi") throw new Error("wrong"); });\n';

test("tests run through the runner: its preload is active", async () => {
  const marker = (globalThis as Record<symbol, unknown>)[Symbol.for("omega.docs.snippetRunner")];
  assert.equal(marker, true, "run docs snippet tests with: node scripts/docs/run-snippets.mjs");
  assert.ok(networkGuardInstalled());
  assert.ok(signInGuardInstalled(), "the preload installs the sign-in guard (no browser, Keychain or real codex/claude)");
  const sdk = (await import("@omega/sdk")) as Record<string, unknown>;
  assert.equal(typeof sdk.runAgent, "function", "@omega/sdk resolves although the repo root does not link it");
});

test("a snippet test that opens a browser fails, even when it swallows the refusal", () => {
  const root = tree("opens-browser", {
    "login.ts": 'import { spawn } from "node:child_process";\nexport function main() { try { spawn("open", ["https://claude.ai/oauth/authorize"], { stdio: "ignore" }); } catch {} return "done"; }\n',
    "login.test.ts": 'import { test } from "node:test";\nimport { main } from "./login.ts";\ntest("login", () => { main(); });\n'
  });
  const r = runner("--dir", root);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\)/);
});

test("a snippet test whose Node child opens a browser fails, even when the test ignores the child", () => {
  // The shape of a snippet that runs a CLI: the CLI's own child process tries the browser.
  const child = "try { require('node:child_process').spawn('open', ['https://claude.ai/oauth/authorize?state=child'], { stdio: 'ignore' }); } catch {}";
  const root = tree("child-opens-browser", {
    "cli.ts": `import { spawnSync } from "node:child_process";\nexport function main() { spawnSync(process.execPath, ["-e", ${JSON.stringify(child)}]); return "done"; }\n`,
    "cli.test.ts": 'import { test } from "node:test";\nimport { main } from "./cli.ts";\ntest("cli", () => { main(); });\n'
  });
  const r = runner("--dir", root);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /in child process \d+: opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\?state=child\)/);
});

test("--list maps each snippet to the tests that import it", () => {
  const dir = tree("list", {
    "area/hello.ts": 'export async function main() { return "hi"; }\n',
    "area/hello.test.ts": PASSING_TEST,
    "area/orphan.ts": "export async function main() { return 1; }\n",
    "tutorials/demo/01-start.ts": "export async function main() { return 1; }\n",
    "tutorials/demo/checkpoints.test.ts": 'import { main } from "./01-start.ts";\nvoid main;\n',
    "migrate/langchain/before/agent.ts": 'import { createAgent } from "langchain";\n',
    "area/legacy.mjs": "export {};\n",
    "_shared/helper.ts": "export const x = 1;\n"
  });
  const r = runner("--list", "--dir", dir);
  assert.equal(r.code, 0, r.out);
  const listed = JSON.parse(r.out) as {
    tests: string[];
    snippets: Record<string, string[]>;
    comparisonOnly: string[];
    problems: { file: string; why: string }[];
  };
  assert.deepEqual(listed.snippets, {
    "area/hello.ts": ["area/hello.test.ts"],
    "area/orphan.ts": [],
    "tutorials/demo/01-start.ts": ["tutorials/demo/checkpoints.test.ts"]
  });
  assert.deepEqual(listed.comparisonOnly, ["migrate/langchain/before/agent.ts"]);
  assert.deepEqual(listed.problems.map((p) => p.file), ["area/legacy.mjs", "area/orphan.ts"]);
});

test("a run fails on an untested snippet, a failing test and a test file with no tests", () => {
  const dir = tree("run", {
    "ok/hello.ts": 'export async function main() { return "hi"; }\n',
    "ok/hello.test.ts": PASSING_TEST,
    "bad/hello.ts": 'export async function main() { return "bye"; }\n',
    "bad/hello.test.ts": PASSING_TEST,
    "empty/hello.ts": 'export async function main() { return "hi"; }\n',
    "empty/hello.test.ts": 'import { main } from "./hello.ts";\nvoid main;\n',
    "untested/alone.ts": "export async function main() { return 1; }\n"
  });
  const r = runner("--dir", dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^PASS {2}ok\/hello\.test\.ts/m);
  assert.match(r.out, /^FAIL {2}bad\/hello\.test\.ts/m);
  assert.match(r.out, /^FAIL {2}empty\/hello\.test\.ts .* the test file defines no tests/m);
  assert.match(r.out, /^FAIL {2}untested\/alone\.ts {2}is not imported by any test in untested\//m);
  assert.match(r.out, /snippets: 4 snippet file\(s\), 3 test file\(s\) \| pass 1 \| fail 3/);
});

test("a live or docker test file whose tests are all skipped passes; a plain one does not", () => {
  const skipped = 'import { test } from "node:test";\nimport { main } from "./hello.ts";\ntest("live", { skip: "no key" }, async () => { await main(); });\n';
  const dir = tree("live", {
    "live/hello.ts": 'export async function main() { return "hi"; }\n',
    "live/hello.live.test.ts": skipped,
    "live/hello.docker.test.ts": skipped,
    "plain/hello.ts": 'export async function main() { return "hi"; }\n',
    "plain/hello.test.ts": skipped
  });
  const r = runner("--dir", dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^PASS {2}live\/hello\.live\.test\.ts/m);
  assert.match(r.out, /^PASS {2}live\/hello\.docker\.test\.ts/m);
  assert.match(r.out, /note: 1 skipped and 0 todo test\(s\) did not run/);
  assert.match(r.out, /^FAIL {2}plain\/hello\.test\.ts .* none of its 1 test\(s\) ran \(all skipped or todo\)/m);
});

test("no docs snippet can import an internal package: the resolver and the tsconfig skip them", async () => {
  const { workspaceExports } = (await import(join(REPO, "examples/docs/_shared/workspace-resolve.mjs"))) as {
    workspaceExports: (repo?: string) => Map<string, { packageName: string }>;
  };
  const { INTERNAL_PACKAGE_NAMES } = (await import(join(REPO, "scripts/lib/internal-packages.mjs"))) as { INTERNAL_PACKAGE_NAMES: readonly string[] };
  assert.ok(INTERNAL_PACKAGE_NAMES.includes("@omega/managed-client"));
  const names = new Set([...workspaceExports(REPO).values()].map((entry) => entry.packageName));
  assert.ok(names.has("@omega/sdk"), "a public package still resolves");
  const config = JSON.parse(readFileSync(join(REPO, "examples/docs/tsconfig.json"), "utf8")) as { compilerOptions: { paths: Record<string, string[]> } };
  for (const name of INTERNAL_PACKAGE_NAMES) {
    assert.ok(!names.has(name), `${name} is not resolvable from a snippet`);
    assert.deepEqual(Object.keys(config.compilerOptions.paths).filter((specifier) => specifier === name || specifier.startsWith(`${name}/`)), []);
  }
});

test("the tsconfig paths check names a missing and a stale entry", async () => {
  const runnerModule = (await import(RUNNER)) as RunnerModule;
  assert.deepEqual(runnerModule.pathsProblems(), [], "examples/docs/tsconfig.json is current");

  const docsDir = join(REPO, "examples/docs");
  const config = JSON.parse(readFileSync(join(docsDir, "tsconfig.json"), "utf8")) as {
    compilerOptions: { paths: Record<string, string[]> };
  };
  // The same map, re-pointed from the scratch directory, minus one entry and plus one stale entry.
  const paths: Record<string, string[]> = {};
  for (const [specifier, [target]] of Object.entries(config.compilerOptions.paths)) {
    if (specifier !== "@omega/agent-server") paths[specifier] = [relative(scratch, resolve(docsDir, target!)).split("\\").join("/")];
  }
  paths["@omega/core"] = [relative(scratch, join(REPO, "packages/core/dist/index.d.ts"))];
  const copy = join(scratch, "tsconfig.json");
  writeFileSync(copy, JSON.stringify({ compilerOptions: { paths } }));
  assert.deepEqual(runnerModule.pathsProblems(copy).map((p) => p.why.split(" to ")[0]), [
    'paths must map "@omega/agent-server"',
    'paths has "@omega/core", which is linked at the repo root or no longer exported; remove it'
  ]);
});
