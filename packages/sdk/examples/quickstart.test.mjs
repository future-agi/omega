// Keyless test for the @omega/sdk quickstart. Needs a built checkout (pnpm install && pnpm build).
// Run: node --test packages/sdk/examples/quickstart.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const QUICKSTART = fileURLToPath(new URL("./quickstart.mjs", import.meta.url));

test("the SDK quickstart boots a durable harness, verifies the agent's work, promotes it and cleans up", (t) => {
  // A private TMPDIR: the example keeps its harness state in a mkdtemp directory under os.tmpdir(),
  // so this also shows that it deletes that directory when it is done.
  const tmp = mkdtempSync(join(tmpdir(), "omega-sdk-quickstart-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const run = spawnSync(process.execPath, [QUICKSTART], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, TMPDIR: tmp }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  // No failure on stderr. Not asserted empty: Node 22 (the CI version) can print an ExperimentalWarning.
  assert.doesNotMatch(run.stderr, /failed|Error/);

  const out = run.stdout;
  assert.match(out, /^\[boot\] {3}harness "sdk-quickstart" up; durable=true$/m);

  // main() ran in the governed context: it wrote report.txt, stored it as an artifact and verified it.
  const returned = /^\[agent\] {2}main returned (\{.*\})$/m.exec(out);
  assert.ok(returned, `no [agent] line in:\n${out}`);
  const value = JSON.parse(returned[1]);
  assert.equal(value.verified, "passed");
  assert.match(value.artifactId, /^sha256-[0-9a-f]{64}$/);

  // The harness, not the agent, turned the verifier's receipt into a promotion decision.
  assert.match(out, /^\[verify\] receipt=passed tier=strong$/m);
  assert.match(out, /^\[promote\] decision=promote \(durable ledger\)$/m);
  assert.equal(out.trimEnd().split("\n").at(-1), "OK: a governed, verified, promoted agent from @omega/sdk alone.");

  // The example's harness root is gone.
  assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith("omega-sdk-quickstart-")), []);
});
