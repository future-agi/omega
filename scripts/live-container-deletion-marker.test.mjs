import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deletionMarker, WORKSPACE_DELETION_PROTOCOL } from "./live-container-deletion-marker.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(REPO, "scripts", "live-container-deletion-marker.mjs");

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-marker-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the marker names the protocol the container provider checks", () => {
  const source = readFileSync(path.join(REPO, "packages/core/src/harness-os/sandbox-docker/workspace-fs.ts"), "utf8");
  const match = source.match(/const WORKSPACE_DELETION_PROTOCOL = "([^"]+)"/);
  assert.ok(match, "workspace-fs.ts no longer declares WORKSPACE_DELETION_PROTOCOL");
  assert.equal(WORKSPACE_DELETION_PROTOCOL, match[1]);
});

test("the marker carries the uid and the canonical base, even when given a symlinked path", (t) => {
  const dir = tempDir(t);
  const real = path.join(dir, "base");
  mkdirSync(real, { mode: 0o700 });
  const link = path.join(dir, "link");
  symlinkSync(real, link);
  assert.deepEqual(deletionMarker({ baseDir: link, uid: 1001 }), {
    protocol: WORKSPACE_DELETION_PROTOCOL,
    expectedUid: 1001,
    baseDir: realpathSync(real)
  });
});

test("the marker refuses a missing base and a uid that is not positive", (t) => {
  const dir = tempDir(t);
  assert.throws(() => deletionMarker({ baseDir: path.join(dir, "missing"), uid: 1001 }), /ENOENT/);
  assert.throws(() => deletionMarker({ baseDir: dir, uid: 0 }), /positive integer/);
  assert.throws(() => deletionMarker({ baseDir: dir, uid: Number.NaN }), /positive integer/);
});

test("the CLI prints one JSON line that is never empty", (t) => {
  const dir = tempDir(t);
  const out = execFileSync(process.execPath, [SCRIPT, "--base", dir, "--uid", "1001"], { encoding: "utf8" });
  assert.equal(out.endsWith("\n"), true);
  assert.deepEqual(JSON.parse(out), deletionMarker({ baseDir: dir, uid: 1001 }));
});

test("the live-containers CI job writes the marker with this script, not an empty file", () => {
  const ci = readFileSync(path.join(REPO, ".github/workflows/ci.yml"), "utf8");
  const start = ci.indexOf("\n  live-containers:");
  assert.ok(start >= 0, "ci.yml has no live-containers job");
  // The job runs to the next job key, or to the end of the file.
  const rest = ci.slice(start + 1);
  const next = rest.search(/\n {2}[A-Za-z][\w-]*:\n/);
  const job = next < 0 ? rest : rest.slice(0, next);
  // The provider rejects an empty marker (size 0) and one that is not this JSON.
  assert.doesNotMatch(job, /\/dev\/null\s+\/etc\/omega-test-container-deployment/);
  assert.match(job, /node scripts\/live-container-deletion-marker\.mjs --base "\$base" --uid "\$\(id -u\)" \| sudo tee "\$marker"/);
  assert.match(job, /sudo chown root:root "\$marker"/);
  assert.match(job, /sudo chmod 0644 "\$marker"/);
  assert.match(job, /OMEGA_TEST_CONTAINER_DELETION_BASE=\$base/);
  assert.match(job, /OMEGA_TEST_CONTAINER_DELETION_MARKER=\$marker/);
});
