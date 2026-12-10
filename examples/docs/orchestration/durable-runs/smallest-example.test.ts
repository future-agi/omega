// submit writes a queued record and calls no model; the worker claims it, runs the agent once, and
// stops at its first empty poll. The record in the file ends succeeded, with the worker's id.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { TRIAGE_REPLY, triageExchanges } from "./replies.ts";
import { main } from "./smallest-example.ts";
import { readStoreJsonSync } from "../../../../scripts/lib/store-text.mjs";

test("a submitted run is drained by a worker", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-"));
  try {
    const storePath = join(dir, "runs.json");
    const { result, requests } = await withReplay({ exchanges: triageExchanges }, () => main(storePath));
    assert.equal(result.queued.status, "queued");
    assert.equal(requests.length, 1);
    assert.equal(result.result.dispatched, 1);
    assert.equal(result.result.stoppedReason, "idle");
    const [record] = readStoreJsonSync(storePath) as { status: string; metadata: { assignedWorkerId: string }; output: { content: string } }[];
    assert.equal(record!.status, "succeeded");
    assert.equal(record!.metadata.assignedWorkerId, "worker-1");
    assert.equal(record!.output.content, TRIAGE_REPLY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
