// The stand-in server records what it receives and answers with what `respond` returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startStandIn } from "./stand-in.ts";

test("records method, path, headers and a JSON body, and answers as told", async () => {
  const server = await startStandIn((request) => (request.path === "/missing" ? { status: 404, body: "nope" } : { status: 202, body: { ok: true } }));
  try {
    const accepted = await fetch(`${server.url}/traces?x=1`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer k" },
      body: JSON.stringify({ a: 1 })
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { ok: true });
    const missing = await fetch(`${server.url}/missing`);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "nope");
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0]!.path, "/traces?x=1");
    assert.equal(server.requests[0]!.headers.authorization, "Bearer k");
    assert.deepEqual(server.requests[0]!.body, { a: 1 });
    assert.equal(server.requests[1]!.body, null);
  } finally {
    await server.close();
  }
});
