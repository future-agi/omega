// The portable replay spec and the commands the page shows, keyless. The committed
// replay-spec.json must be what replay-spec.ts builds, and `omega portable replay` must pass it and
// fail a copy whose second case answered differently.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./replay-spec.ts";

const CLI = "packages/cli/dist/index.js";
const SPEC = "examples/docs/gaps/gap-os/portable/replay-spec.json";

test("replay-spec.json is exactly what replay-spec.ts builds", async () => {
  const built = await main();
  assert.deepEqual(JSON.parse(readFileSync(SPEC, "utf8")), JSON.parse(JSON.stringify(built)));
});

test("omega portable replay passes the committed spec", () => {
  const out = execFileSync(process.execPath, [CLI, "portable", "replay", "--spec", SPEC, "--check"], {
    encoding: "utf8"
  });
  assert.equal(out, "Portable replay: order-desk-replay (passed)\nCases: 2/2 passed\nEquality receipt: passed\n");
});

test("a case whose answer differs fails the equality receipt and --check exits 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-replay-"));
  try {
    const spec = JSON.parse(readFileSync(SPEC, "utf8"));
    spec.cases[1].trace.events[0].message.content = "Where is order 1842?";
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
    const run = spawnSync(process.execPath, [CLI, "portable", "replay", "--spec", join(dir, "spec.json"), "--check"], {
      encoding: "utf8"
    });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /Equality receipt: failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a spec with a single case fails the equality receipt whatever the flags say", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-replay-one-"));
  try {
    const spec = JSON.parse(readFileSync(SPEC, "utf8"));
    spec.cases = spec.cases.slice(0, 1);
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
    const args = [CLI, "portable", "replay", "--spec", join(dir, "spec.json"), "--allow-single-family", "--check"];
    const run = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /Equality receipt: failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
