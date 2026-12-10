// The registry's effect: one record per run, with the rendered memory context; the diff and the
// repair comparison name what changed between the two runs.
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./context-records.ts";

test("each run leaves a record; the second one adds the new memory", async () => {
  const exchanges = [
    replyExchange("openai:gpt-4o-mini", { id: "01", text: "Seat 14A, by the window." }),
    replyExchange("openai:gpt-4o-mini", { id: "02", text: "Seat 2A: near the front, by the window." })
  ];
  const { result } = await withReplay({ exchanges }, main);

  assert.equal(result.before.source, "runtime");
  assert.equal(result.before.userId, "ada");
  assert.equal(result.before.version.refs.length, 1);
  assert.match(result.before.rendered ?? "", /^Memory context \(ctxv_[0-9a-f]{8}, estimated 6 tokens\):\nRelevant memory: facts you already know about this user and their organization, each tagged with its source record\. Answer from them, and do not say you have no information when one of them answers the question\. If records conflict, the one with the newest written= date is current:\n- \[mem:mem_[0-9a-f-]+\] \[user\] score=4\.50 reason=Hybrid retrieval matched 2 keyword tokens with importance and recency reranking\. written=\S+ Ada wants a window seat\.$/);
  assert.equal(result.after.version.refs.length, 2);
  assert.deepEqual(result.diff.stats, { added: 1, removed: 0, changed: 0, unchanged: 1 });
  assert.equal(result.diff.changed, true);
  // Two app.run calls have two session ids (a warning), and the context grew (a warning).
  assert.equal(result.comparison.ready, true);
  assert.equal(result.comparison.direction, "mixed");
  assert.equal(result.comparison.score, 0.875);
  assert.deepEqual(result.comparison.checks.map((check) => `${check.kind}: ${check.status}`), [
    "agent_identity: passed",
    "workspace_identity: passed",
    "session_identity: warning",
    "freshness: passed",
    "token_budget: warning",
    "omitted_context: passed",
    "ref_coverage: passed",
    "context_state_change: passed"
  ]);
  // The registry file holds both records.
  const saved = JSON.parse(await readFile(result.file, "utf8")) as { contextVersions: unknown[] };
  assert.equal(saved.contextVersions.length, 2);
  await rm(dirname(result.file), { recursive: true, force: true });
});
