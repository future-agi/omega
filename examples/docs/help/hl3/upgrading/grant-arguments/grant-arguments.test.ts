// The upgrade pair for argument-scoped grants: a grant now covers only calls with the arguments it was
// approved for. before.ts is code written for the old behaviour; after.ts asks for the old meaning with
// argumentScope "any". The upgrading page shows the diff of the two files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryPermissionStore, PermissionController, type PermissionGrantRecord } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { context, deployCall } from "./deploy-call.ts";

test("before.ts: a grant for 2.4.0 no longer covers 2.4.1", async () => {
  assert.equal(await before(), false);
});

test("after.ts: argumentScope any covers every version, as grants did before", async () => {
  assert.equal(await after(), true);
});

test("a grant stored before argument scopes has none, and still covers every version", async () => {
  const store = new InMemoryPermissionStore();
  const stored: PermissionGrantRecord = {
    id: "perm_grant_old",
    requestId: "perm_req_old",
    status: "active",
    toolName: "deploy",
    runId: "run-0",
    traceId: "run-0",
    agentId: "release-bot",
    sessionId: "run-0",
    callId: "call-0",
    duration: "until-revoked",
    permissions: deployCall("2.4.0").annotations!.permissions!,
    grantedAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z"
  };
  await store.createGrant(stored);
  const next = await new PermissionController(store).resolveToolApproval(deployCall("9.9.9"), context("run-2"));
  assert.equal(next.approved, true);
});
