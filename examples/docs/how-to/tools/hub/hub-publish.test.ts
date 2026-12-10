// "Use the Omega Hub" and step 7 of "Share your agent, team or skill": publishing an entry with the
// built CLI, the way CI checks it (new, check --record, index, and a remix). Kept apart from
// hub.test.ts so each file stays well inside the snippet runner's per-file time limit.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENTRY, hub } from "./use-the-omega-hub.ts";

const REPO = join(import.meta.dirname, "..", "..", "..", "..", "..");

function project(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-hub-docs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("new, check --record and index: publish an entry the way CI checks it", (t) => {
  const dir = project(t);
  const hubDir = join(dir, "hub");
  const env = { OMEGA_HUB_DIR: hubDir };
  const created = hub(["new", "translation-team", "--kind", "team", "--author", "your-account"], dir, env);
  assert.equal(created.status, 0, created.stdout + created.stderr);
  const remix = hub(["new", "my-cafe", "--from", ENTRY, "--author", "your-account"], dir, env);
  assert.equal(remix.status, 3, "a remix reads from the entries of OMEGA_HUB_DIR");
  const checked = hub(["check", "translation-team", "--record"], dir, env);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /PASS translation-team \(R1-R15\)/);
  assert.ok(existsSync(join(hubDir, "translation-team", "demo.cast")));
  const index = hub(["index", "--out", "catalog.json"], dir, env);
  assert.equal(index.status, 0, index.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir, "catalog.json"), "utf8")).entries[0].id, "translation-team");
  const remixFromRepo = hub(["new", "my-cafe", "--from", ENTRY, "--author", "your-account", "--dir", hubDir], dir);
  assert.equal(remixFromRepo.status, 0, remixFromRepo.stdout);
  assert.equal(JSON.parse(readFileSync(join(hubDir, "my-cafe", "omega.hub.json"), "utf8")).remix_of, ENTRY);
  cpSync(join(REPO, "hub", ENTRY), join(hubDir, ENTRY), { recursive: true }); // remix_of names an entry beside it
  const remixChecked = hub(["check", "my-cafe", "--record"], dir, env);
  assert.equal(remixChecked.status, 0, remixChecked.stdout + remixChecked.stderr);
});
