// The Hub runner preload keeps the sign-in guard and the network guard: a hub test that starts the
// real `claude` or `codex` CLI fails under it, and so does one that reaches past loopback.
//
// No real CLI is ever started here, and the test does not depend on one being installed: a harmless
// `claude` and `codex` (each exits 3) sit first on PATH under a `node_modules/.bin` folder, which the
// guard's classifier always treats as the installed, real CLI (scripts/lib/no-sign-in-classify.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PRELOAD = fileURLToPath(new URL("./preload.mjs", import.meta.url));
const LIVE_PRELOAD = fileURLToPath(new URL("./live-preload.mjs", import.meta.url));

/** A folder with harmless `claude` and `codex` the guard classifies as installed CLIs. */
const BIN_ROOT = mkdtempSync(path.join(tmpdir(), "omega-hub-preload-bin-"));
const FAKE_BIN = path.join(BIN_ROOT, "node_modules", ".bin");
mkdirSync(FAKE_BIN, { recursive: true });
for (const name of ["claude", "codex"]) {
  writeFileSync(path.join(FAKE_BIN, name), "#!/bin/sh\nexit 3\n");
  chmodSync(path.join(FAKE_BIN, name), 0o755);
}
process.on("exit", () => rmSync(BIN_ROOT, { recursive: true, force: true }));

function runUnderPreload(body, { asTest = true, preload = PRELOAD } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-hub-preload-"));
  try {
    const file = path.join(dir, asTest ? "probe.test.mjs" : "probe.mjs");
    writeFileSync(file, body);
    const env = { ...process.env, PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH ?? ""}` };
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
    const args = ["--import", preload, ...(asTest ? ["--test"] : []), file];
    return spawnSync(process.execPath, args, { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const binary of ["claude", "codex"]) {
  test(`a hub test that spawns ${binary} fails under the runner preload`, () => {
    const result = runUnderPreload(`
import { spawnSync } from "node:child_process";
import { test } from "node:test";
test("starts ${binary}", () => {
  try { spawnSync("${binary}", ["--version"], { encoding: "utf8" }); } catch {}
});
`);
    assert.notEqual(result.status, 0, `${binary} must not run: ${result.stdout}${result.stderr}`);
    assert.match(`${result.stdout}${result.stderr}`, /Tests must not reach a real sign-in/);
  });
}

test("a keyless run that reaches past loopback is refused", () => {
  const result = runUnderPreload(`
try {
  await fetch("https://api.openai.com/v1/models");
  console.log("reached");
} catch (error) {
  console.log("refused:", error.name);
}
`, { asTest: false });
  assert.match(result.stdout, /refused: NetworkBlockedError/);
  assert.doesNotMatch(result.stdout, /reached/);
});

test("the preload marks the process as the hub runner", () => {
  const result = runUnderPreload(`console.log(String(globalThis[Symbol.for("omega.hub.runner")]));`, { asTest: false });
  assert.equal(result.stdout.trim(), "true");
});

test("the live preload keeps the sign-in guard: a live run that spawns codex fails", () => {
  const result = runUnderPreload(`
import { spawnSync } from "node:child_process";
import { test } from "node:test";
test("starts codex", () => {
  try { spawnSync("codex", ["--version"], { encoding: "utf8" }); } catch {}
});
`, { preload: LIVE_PRELOAD });
  assert.notEqual(result.status, 0, `codex must not run: ${result.stdout}${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, /Tests must not reach a real sign-in/);
});

test("the live preload leaves the network open (a live run calls the vendor); the keyless one does not", () => {
  const probe = `import { networkGuardInstalled } from "@omega/core/testing";\nconsole.log(String(networkGuardInstalled()), String(globalThis[Symbol.for("omega.hub.runner")]));\n`;
  assert.equal(runUnderPreload(probe, { asTest: false, preload: LIVE_PRELOAD }).stdout.trim(), "false live");
  assert.equal(runUnderPreload(probe, { asTest: false }).stdout.trim(), "true true");
});
