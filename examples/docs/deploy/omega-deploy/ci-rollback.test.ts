// The CI script of the deployments API page, against the stand-in control plane: it finds the deployment by name,
// rolls back to the revision that served before, fenced by the live revision, with one Idempotency-Key.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { main } from "./ci-rollback.ts";
import { startStubControlPlane, WORKSPACE_TOKEN } from "./stub-control-plane.ts";

test("the page shows the script whole, so every line of it stays at 100 characters or fewer", () => {
  const lines = readFileSync(new URL("./ci-rollback.ts", import.meta.url), "utf8").split("\n");
  assert.deepEqual(lines.filter((line) => line.length > 100), []);
});

test("rolls back to the newest superseded revision, sends the live one as the fence, and is refused when it moved", async (t) => {
  const stub = await startStubControlPlane();
  const id = stub.seed("support-bot", 3);
  const saved = { CONTROL_PLANE: process.env.CONTROL_PLANE, OMEGA_CONTROL_PLANE_TOKEN: process.env.OMEGA_CONTROL_PLANE_TOKEN };
  process.env.CONTROL_PLANE = stub.url;
  process.env.OMEGA_CONTROL_PLANE_TOKEN = WORKSPACE_TOKEN;
  const log = t.mock.method(console, "log", () => {});
  try {
    const after = await main("support-bot");
    assert.deepEqual([after.status, after.liveRevision], ["deploying", 3]);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["support-bot: rolling back from revision 3 to 2 (deploying)"]);
    const posts = stub.exchanges.filter((item) => item.method === "POST");
    assert.deepEqual(posts.map((item) => [item.path, item.body, item.status]), [[`/workspace/deployments/${id}/revisions/2/rollback`, { expectedRevision: 3 }, 202]]);
    assert.match(posts[0]?.idempotencyKey ?? "", /^ci-rollback-[0-9a-f-]{36}$/);
    assert.ok(stub.exchanges.every((item) => item.authorization === `Bearer ${WORKSPACE_TOKEN}` && item.query.token === undefined));
    assert.ok(stub.exchanges.filter((item) => item.method === "GET").every((item) => item.idempotencyKey === null));

    // Another revision went live between the read and the rollback: the fence refuses it.
    stub.refuseNextRollback(4);
    await assert.rejects(main("support-bot"), /HTTP 409 revision_conflict/);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await stub.close();
  }
});
