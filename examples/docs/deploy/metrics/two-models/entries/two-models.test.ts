// The two-model project's entries (deploy/metrics.md, per-model rows): two workflows, each with one agent on its own
// model, and an app whose two function models report token counts. Serving the project is checked by ../../two-models.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { app, summarize, triage } from "./two-models.ts";

test("the entries are triage on model-a and summarize on model-b, served by one app", () => {
  const [first, second] = [JSON.stringify(triage), JSON.stringify(summarize)];
  assert.ok(first.includes('"triage"') && first.includes('"model-a"') && !first.includes('"model-b"'));
  assert.ok(second.includes('"summarize"') && second.includes('"model-b"') && !second.includes('"model-a"'));
  assert.ok(app);
});
