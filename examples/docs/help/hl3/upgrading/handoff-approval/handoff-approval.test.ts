// The upgrade pair for the change to handoffs that require approval: app.run no longer routes them.
// before.ts is code written for the old behaviour; after.ts reads handoffBlocked and routes only
// after the approval. The upgrading page shows the diff of the two files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { deskModel, SECURITY_REPLY, TRIAGE_REPLY } from "./desk-model.ts";

test("before.ts: app.run stops at triage, so the old code gets triage's reply", async () => {
  const model = deskModel();
  assert.equal(await before(model), TRIAGE_REPLY);
  assert.deepEqual(model.calls, ["triage"], "security never ran");
});

test("after.ts: approved, the code routes the handoff itself and security answers", async () => {
  const model = deskModel();
  assert.equal(await after(model, async () => true), SECURITY_REPLY);
  assert.deepEqual(model.calls, ["triage", "security"]);
});

test("after.ts: declined, the run ends at triage", async () => {
  const model = deskModel();
  assert.equal(await after(model, async () => false), TRIAGE_REPLY);
  assert.deepEqual(model.calls, ["triage"]);
});
