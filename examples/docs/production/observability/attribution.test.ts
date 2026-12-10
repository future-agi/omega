// `omega attribute` reads the saved RunOutput and its trace events, and ranks the recalled memory
// as the top cause, with a rollback that restores it. The ids differ on every run.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./attribution.ts";
import { RECORDED, main as noKey, redactIds } from "./attribution-no-key.ts";

test("the saved file is the RunOutput plus the run's trace events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-attribute-test-"));
  try {
    const file = join(dir, "run-output.json");
    const { result } = await withReplay({ exchanges: RECORDED }, () => main(file));
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.traceId, result.traceId);
    assert.equal(saved.content, "You live in Lisbon.");
    assert.ok(saved.traceEvents.some((event: { kind: string }) => event.kind === "memory.recalled"));
    assert.ok(saved.traceEvents.every((event: { traceId: string }) => event.traceId === result.traceId));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omega attribute ranks the recalled memory first, with a restore_memory rollback", async (t) => {
  t.mock.method(console, "log", () => {});
  const { run } = await noKey();
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^attribution {2}run=run_\S+ {2}trace=trace_\S+$/m);
  assert.match(run.stdout, /^summary {6}top cause: memory_block "mem_[0-9a-f-]+" \(score=\d+\.\d{3}\) — 1 candidate\(s\) ranked$/m);
  assert.match(run.stdout, /^candidates {3}1$/m);
  assert.match(run.stdout, /rollback\.opKind=restore_memory {2}rollback\.targetId=mem_[0-9a-f-]+ {2}rollback\.secondaryRef=session/);
});

test("the page's output has no per-run ids left once they are redacted", async (t) => {
  t.mock.method(console, "log", () => {});
  const first = redactIds((await noKey()).run.stdout);
  const second = redactIds((await noKey()).run.stdout);
  assert.equal(first, second);
  assert.doesNotMatch(first, /[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.match(first, /^fingerprint {2}<fingerprint>$/m);
});
