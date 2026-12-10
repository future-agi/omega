// The workflow's trace file holds the hand-off events, and both `omega trace` commands read it:
// the summary lists the peers; a plain hand-off chain reviews as "ready", so --check exits 0.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as cliVersion } from "./cli.ts";
import { main } from "./communication.ts";
import { RECORDED, main as noKey } from "./communication-no-key.ts";

test("the trace file holds leases, messages and tasks for each agent hand-off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-trace-test-"));
  try {
    const file = join(dir, "traces.json");
    const { result } = await withReplay({ exchanges: RECORDED }, () => main(file));
    assert.equal(result.status, "succeeded");
    const kinds = (JSON.parse(readFileSync(file, "utf8")) as { kind: string }[]).map((e) => e.kind);
    assert.ok(kinds.includes("agent.context_lease.created"));
    assert.ok(kinds.includes("agent.message.sent"));
    assert.equal(kinds.filter((kind) => kind === "agent.task.delegated").length, 2, "one per agent step");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the output script prints the summary and the review, and --check exits 0 on ready", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { summary, review } = await noKey();
  assert.equal(summary.status, 0);
  assert.equal(review.status, 0);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "$ omega trace communication-summary --trace-file .omega/traces.json",
    "Communication summary: 8 protocol items\nMessages: 3; tasks: 2; leases: 3; commitments: 0; negotiations: 0\nPeers: Drafter, Reviewer, final, input",
    "$ omega trace communication-review --trace-file .omega/traces.json --check",
    "Communication review: ready score=1\nEvents: 87; protocol items: 8; peers: 4; routes: 3",
    "(exit code 0)"
  ]);
});

test("the CLI helper runs the built CLI", async () => {
  const run = await cliVersion();
  assert.equal(run.status, 0);
});
