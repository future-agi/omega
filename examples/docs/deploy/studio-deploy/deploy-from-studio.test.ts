import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./deploy-from-studio.ts";

test("Deploy is one whole-project action whose token is read only on an explicit request", async () => {
  const result = await main();
  assert.deepEqual(result.deployerArguments, [1], "the deployer is called once, with only its progress callback");
  assert.equal(result.accepted.status, 202);
  assert.equal(result.accepted.body.attempt, 1);
  assert.equal(result.accepted.body.state, "running");
  assert.equal(result.finished.state, "succeeded");
  assert.ok(result.finished.logs.includes("Building image") && result.finished.logs.includes("Checking health"), "bounded phase lines");
  assert.equal(result.finished.url, "https://agent.example/proxy/app", "a safe HTTPS result link with a proxy path is published");
  assert.equal(result.snapshotShowsToken, false, "status snapshots never carry the token");
  assert.equal(result.reveal.status, 200);
  assert.deepEqual(result.reveal.body, { token: result.access });
  assert.equal(result.reveal.cacheControl, "no-store");
  assert.equal(result.reveal.pragma, "no-cache");
  assert.equal(result.withoutIdentityStatus, 403, "a read without the attempt's attemptId is refused");
});

test("a result link with a query is refused, so the attempt finishes without one", async () => {
  const result = await main("https://agent.example/proxy/app?token=synthetic");
  assert.equal(result.finished.state, "succeeded");
  assert.equal(result.finished.url, null);
});
