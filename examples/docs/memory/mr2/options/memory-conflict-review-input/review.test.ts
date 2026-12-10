import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./review.ts";

test("options narrows the review to one tenant and includeResolved brings settled links back", async (t) => {
  t.mock.method(console, "log", () => {});
  const reviews = await main();
  const everything = reviews.everything;
  const acme = reviews.acme;
  const resolvedToo = reviews["acme, resolved too"];

  // Only contradicts and updates links count; the supports link is ignored.
  assert.equal(everything.stats.total, 4);
  assert.equal(everything.stats.contradictions, 3);
  assert.equal(everything.stats.supersessions, 1);
  assert.equal(everything.stats.resolvedLinks, 1);
  assert.equal(everything.stats.clusters, 2);

  // The deleted record is reported as a missing endpoint, with error severity.
  const missing = everything.conflicts.filter((c) => c.source.kind === "missing" || c.target.kind === "missing");
  assert.equal(missing.length, 1);
  assert.equal(missing[0]!.severity, "error");
  assert.equal(everything.stats.missingEndpoints, 1);

  // Scoped to acme: the globex contradiction is not reported.
  assert.equal(acme.stats.total, 3);
  assert.ok(acme.conflicts.every((c) => !c.message.includes("Ship") && !c.label.includes("Ship")));
  assert.ok(everything.conflicts.some((c) => c.label.includes("Ship on")));

  // includeResolved reviews the settled link too; resolvedLinks counts it either way.
  assert.equal(resolvedToo.stats.total, 4);
  assert.equal(resolvedToo.stats.resolvedLinks, 1);
  assert.notEqual(resolvedToo.fingerprint, acme.fingerprint);

  // A supersession is a warning, a contradiction an error.
  const supersession = acme.conflicts.find((c) => c.kind === "supersession");
  assert.equal(supersession?.severity, "warning");
  assert.deepEqual(supersession?.suggestedActions, ["superseded", "accept_source", "dismiss"]);
});
