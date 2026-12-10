import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./run-api.ts";

test("the run API answers the statuses, headers and bodies the page shows", { timeout: 115_000 }, async () => {
  const r = await main();
  assert.equal(r.sync.status, 200);
  assert.equal(r.sync.body.status, "succeeded");
  assert.equal(r.sync.body.output, "hello");
  assert.equal(r.sync.body.entryId, "k");
  assert.equal(r.sync.body.threadId, null);
  assert.equal(r.sync.headers.get("location"), `/studio/v1/runs/${r.sync.body.id}`);
  assert.match(r.sync.headers.get("studio-receipt-id") ?? "", /^receipt_/);
  assert.deepEqual(Object.keys(r.sync.body.policy), ["multitaskStrategy", "onDisconnect", "afterSeconds", "durability", "startAfter", "rerunOf"]);
  assert.ok(typeof r.sync.body.lastCheckpointId === "string" && r.sync.body.checkpoints.length === 2);

  assert.equal(r.async.status, 202);
  assert.equal(r.async.body.status, "running");
  assert.equal(r.async.body.endedAt, null);
  assert.equal(r.async.body.steps.length, 0);
  assert.equal("lastCheckpointId" in r.async.body, false);
  assert.equal(r.async.headers.get("location"), `/studio/v1/runs/${r.async.body.id}`);

  const code = (reply: { status: number; body: Record<string, any> }) => [reply.status, reply.body.error.code];
  assert.deepEqual(code(r.errors.noInput), [400, "invalid_run"]);
  assert.deepEqual(code(r.errors.unknownField), [400, "invalid_run"]);
  assert.deepEqual(r.errors.unknownField.body.error.details, { field: "bogus" });
  assert.deepEqual(code(r.errors.notJson), [400, "invalid_request"]);
  assert.deepEqual(code(r.errors.unknownEntry), [404, "entry_not_found"]);
  assert.deepEqual(code(r.errors.noToken), [401, "unauthorized"]);
  assert.equal(r.errors.noToken.headers.get("www-authenticate"), 'Bearer realm="omega-studio"');
  assert.deepEqual(code(r.errors.badOrigin), [403, "origin_forbidden"]);

  for (const entry of ["wait", "helper"]) {
    const reply = r.cancelled[entry]!;
    assert.equal(reply.status, 200);
    assert.equal(reply.body.status, "cancelled");
    assert.equal(reply.body.output, null);
    assert.equal(reply.body.entryId, entry);
    const step = reply.body.steps.at(-1);
    assert.equal(step.status, "failed");
    assert.equal(step.error, "Workflow run was aborted: cancelled on request");
  }
  assert.equal(r.cancelled.wait!.body.steps.at(-1).kind, "tool");
  assert.equal(r.cancelled.helper!.body.steps.at(-1).kind, "agent");
  assert.deepEqual(r.cancelled.helper!.body.model, { effective: "slow", source: "agent" });
  assert.equal(r.again.status, 200);
  assert.equal(r.again.body.status, "cancelled");
  assert.deepEqual(code(r.ended), [409, "run_not_cancellable"]);
  assert.equal(r.ended.body.error.details.status, "succeeded");
  assert.equal(r.ended.body.error.details.refusal.kind, "state");
  assert.equal(r.ended.body.error.details.refusal.code, "RUNCTL_ALREADY_SETTLED");
  assert.deepEqual(code(r.missing), [404, "not_found"]);
  assert.deepEqual(code(r.badAction), [400, "invalid_request"]);
  assert.equal(r.waitFalse.status, 202);
  assert.equal(r.waitFalse.body.status, "running");
  assert.match(r.waitFalse.headers.get("studio-receipt-id") ?? "", /^receipt_/);
  assert.equal(r.rollback.status, 200);
  assert.equal(r.rollback.body.status, "cancelled");
  assert.equal(r.afterRollback.status, 404);

  assert.equal(r.openapi.status, 200);
  assert.equal(r.openapi.body.openapi, "3.1.0");
  assert.equal(r.openapi.body.info.title, "Omega Studio protocol");
  assert.deepEqual(Object.keys(r.openapi.body), ["openapi", "info", "tags", "security", "paths", "components"]);
  assert.deepEqual(r.openapi.body.security, [{ studioToken: [] }]);
  assert.equal(r.openapi.body.paths["/studio/v1/runs"].post.operationId, "createRun");
  assert.equal(r.openapi.body.paths["/studio/v1/runs/{runId}/cancel"].post.operationId, "cancelRun");
  assert.deepEqual(Object.keys(r.openapi.body.paths["/studio/v1/runs"].post.responses), ["200", "202", "400", "401", "403", "404", "409", "422"]);
  assert.deepEqual(Object.keys(r.openapi.body.paths["/studio/v1/runs/{runId}/cancel"].post.responses), ["200", "202", "400", "401", "403", "404", "409", "503"]);
  assert.deepEqual(code(r.openapiBadOrigin), [403, "origin_forbidden"]);
});
