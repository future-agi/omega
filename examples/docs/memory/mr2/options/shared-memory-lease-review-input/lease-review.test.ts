import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lease-review.ts";

test("each input field decides one check of the lease review", async (t) => {
  t.mock.method(console, "log", () => {});
  const reviews = await main();
  const failed = (label: string) =>
    reviews[label]!.checks.filter((check) => check.status === "failed").map((check) => check.id);

  const ok = reviews["the holder reads"]!;
  assert.equal(ok.status, "passed");
  assert.equal(ok.passed, true);
  assert.equal(ok.score, 1);
  assert.equal(ok.actorAgentId, "analyst"); // defaults to the holder's agent id
  // Only the two memory refs are reviewed; the artifact ref is not.
  assert.deepEqual(ok.refs.map((ref) => ref.kind), ["record", "block"]);

  assert.deepEqual(failed("after expiry"), ["active"]);
  assert.match(reviews["after expiry"]!.issues[0]!, /^lease expired at 2026-10-01/);

  assert.deepEqual(failed("another agent uses it"), ["holder", "refs"]);
  assert.ok(reviews["another agent uses it"]!.issues.some((issue) => /not attached to agent intern/.test(issue)));

  assert.deepEqual(failed("write_back"), ["permissions"]);
  assert.deepEqual(reviews["write_back"]!.issues, ["missing permission write_back"]);

  assert.deepEqual(failed("no records or blocks"), ["refs"]);
  assert.ok(reviews["no records or blocks"]!.refs.every((ref) => ref.kind === "unknown"));
  // Four checks; a failed review scores below 1.
  assert.equal(reviews["write_back"]!.score, 0.75);
});
