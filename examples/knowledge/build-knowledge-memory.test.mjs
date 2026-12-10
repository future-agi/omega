// The knowledge example ingests every docs page through the store's write screen. A page that
// teaches the screen (keep-secrets-out-of-memory.md carries AWS's canonical example key) is
// refused; the example must skip it, say so without the value, and still exit 0.
//
// Run: node --test examples/knowledge/build-knowledge-memory.test.mjs   (after `pnpm build`)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./build-knowledge-memory.mjs", import.meta.url));

test("build-knowledge-memory skips pages the write screen refuses and exits 0", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-knowledge-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const store = join(dir, "knowledge-memory.json");
  const run = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, OMEGA_KNOWLEDGE_STORE: store },
    maxBuffer: 16 * 1024 * 1024
  });
  const output = `${run.stdout}\n${run.stderr}`;
  assert.equal(run.status, 0, output.slice(0, 2000));
  const ingested = /\[knowledge\] ingested (\d+) docs/.exec(run.stdout);
  assert.ok(ingested, "missing the ingested line");
  assert.ok(Number(ingested[1]) >= 1);
  const skipped = run.stdout.split("\n").filter((line) => line.includes("[knowledge] skipped"));
  assert.ok(skipped.length >= 1, "missing the skipped line");
  assert.ok(skipped.join("\n").includes("keep-secrets-out-of-memory.md"));
  assert.ok(!output.includes("AKIA"), "the output must never hold the credential-shaped value");
  assert.ok(existsSync(store), "the store file must exist");
});
