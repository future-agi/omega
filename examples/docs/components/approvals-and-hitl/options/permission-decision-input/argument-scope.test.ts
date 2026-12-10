// Which later calls a grant covers, by how the reviewer approved the request: the request's own
// arguments by default, any arguments with argumentScope "any", and the request's arguments run with
// the reviewer's edit with `arguments`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { covers, main } from "./argument-scope.ts";

test("the table the page shows", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "approved with                     deploy 2.4.0                        deploy 9.9.9",
    "approve(id)                       covered                             asks",
    'argumentScope: "any"              covered                             covered',
    'arguments: { version: "2.4.1" }   covered, runs {"version":"2.4.1"}   asks'
  ]);
});

test("a call that is not covered queues its own request", async () => {
  const { other } = await covers({});
  assert.equal(other.approved, false);
  assert.match(other.reason ?? "", /^Permission required; queued request perm_req_/);
});

test("edited arguments cannot be combined with argumentScope any", async () => {
  await assert.rejects(covers({ argumentScope: "any", arguments: { version: "2.4.1" } }), /cannot cover any arguments/);
});
