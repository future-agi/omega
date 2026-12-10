// AgentDeploymentHealthCheckOptions against a real reference node started as a process: each option's
// effect on the graded status, plus the targets that are never requested.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkAgentDeploymentTarget } from "@omega/core";
import { main } from "./probe.ts";
import { main as output } from "./probe-output.ts";
import { startNode } from "./start-node.ts";

test("each option changes the grade: ready, degraded on a missed expectation, failed on a timeout", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-health-"));
  const node = await startNode(dir);
  t.after(async () => {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(console, "log", () => {});
  const results = await main(node.url);

  assert.equal(results.anyOk.status, "ready");
  assert.equal(results.anyOk.passed, true);
  assert.equal(results.anyOk.statusCode, 200);
  assert.equal(results.anyOk.metadata?.bodySnippet, undefined, "without expectedBodyContains the body is not read");

  assert.equal(results.thisNode.status, "ready");
  assert.equal(results.thisNode.checkedAt, "2026-09-26T09:00:00.000Z");
  assert.equal(results.thisNode.id, "deployment_health_node-a_2026-09-26t09-00");
  assert.deepEqual(results.thisNode.metadata?.expectedBodyContains, ['"ok":true', '"nodeId":"node-a"']);
  assert.match(String(results.thisNode.metadata?.bodySnippet), /"nodeId":"node-a"/);

  assert.equal(results.otherNode.status, "degraded");
  assert.equal(results.otherNode.passed, false);
  assert.equal(results.otherNode.statusCode, 200, "the node answered; the body missed the expectation");

  assert.equal(results.noContent.status, "degraded");
  assert.equal(results.noContent.statusCode, 200);

  assert.equal(results.slow.status, "failed");
  assert.equal(results.slow.statusCode, undefined);
  assert.match(String(results.slow.error), /abort/i);
});

test("targets that are never requested: no URL is planned; a bad URL or another protocol fails", async () => {
  const base = { id: "node-a", kind: "local_server", status: "planned" } as const;
  let calls = 0;
  const counting = async () => {
    calls += 1;
    return new Response("ok");
  };
  assert.equal((await checkAgentDeploymentTarget(base, { fetch: counting })).status, "planned");
  assert.equal((await checkAgentDeploymentTarget({ ...base, healthUrl: "not a url" }, { fetch: counting })).status, "failed");
  assert.equal((await checkAgentDeploymentTarget({ ...base, healthUrl: "ftp://host/h" }, { fetch: counting })).status, "failed");
  assert.equal(calls, 0);
  const endpointOnly = await checkAgentDeploymentTarget({ ...base, endpoint: "http://127.0.0.1:9/" }, { fetch: counting });
  assert.equal(calls, 1, "with no healthUrl, the endpoint is requested");
  assert.equal(endpointOnly.status, "ready");
});

test("expectedStatus narrows the 2xx codes; a 3xx or 5xx never passes; blank body strings are dropped", async () => {
  const target = { id: "t", kind: "custom", status: "planned", healthUrl: "http://127.0.0.1:9/h" } as const;
  const answer = (status: number, body = "") => async () => new Response(status === 204 ? null : body, { status });
  assert.equal((await checkAgentDeploymentTarget(target, { fetch: answer(204) })).status, "ready");
  assert.equal((await checkAgentDeploymentTarget(target, { fetch: answer(204), expectedStatus: [200, 204] })).status, "ready");
  assert.equal((await checkAgentDeploymentTarget(target, { fetch: answer(302), expectedStatus: 302 })).status, "degraded");
  assert.equal((await checkAgentDeploymentTarget(target, { fetch: answer(503) })).status, "degraded");
  const blank = await checkAgentDeploymentTarget(target, { fetch: answer(200, "up"), expectedBodyContains: ["  ", "up "] });
  assert.equal(blank.status, "ready");
  assert.deepEqual(blank.metadata?.expectedBodyContains, ["up"]);
});

test("timeoutMs 0 sets no timeout: a slow answer still grades", async () => {
  const target = { id: "t", kind: "custom", status: "planned", healthUrl: "http://127.0.0.1:9/h" } as const;
  const slow = async (_url: string | URL, init?: RequestInit) => {
    await new Promise((done) => setTimeout(done, 150));
    return init?.signal?.aborted ? Response.error() : new Response("ok");
  };
  assert.equal((await checkAgentDeploymentTarget(target, { fetch: slow, timeoutMs: 0 })).status, "ready");
  assert.equal((await checkAgentDeploymentTarget(target, { fetch: slow, timeoutMs: 50 })).status, "degraded");
});

test("the output script starts a node, prints one line per check, and stops the node", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "anyOk: ready 200 Deployment target node-a is ready (200).",
    "thisNode: ready 200 Deployment target node-a is ready (200).",
    "otherNode: degraded 200 Deployment target node-a responded but missed health expectations (200).",
    "noContent: degraded 200 Deployment target node-a responded but missed health expectations (200).",
    "slow: failed - The operation was aborted"
  ]);
});
