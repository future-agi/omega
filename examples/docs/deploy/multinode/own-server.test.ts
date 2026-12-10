// The lease plane inside your own server: one owner per tenant, a refusal that names the owner, and
// a fenced commit that the store refuses after the tenant moved.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agent, TenantLeaseError } from "@omega/core";
import { main as drill } from "./own-server-drill.ts";
import { main, openNode, serveTurn } from "./own-server.ts";

test("check that it works: refused while held, taken after the lease ran out, the late write fenced", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines } = await drill();
  assert.deepEqual(lines, [
    'node-a answered acme: token 1, {"message":"Where is my invoice?","answer":"Echo: Where is my invoice?"}',
    "node-b refused acme: lease_held, owner node-a",
    "node-a stalls; node-b answered acme once the lease ran out: token 2",
    "node-a's late write: fenced_out, owner node-b",
    "acme journal: node-a#1 node-b#2"
  ]);
  assert.equal(log.mock.calls.length, 5);
});

test("a graceful close hands the tenant over at once, with the next token", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-own-server-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, "leases.sqlite");
  const desk = agent({ name: "Desk", instructions: "Answer.", model: "echo" });
  const a = openNode(database, "node-a");
  const b = openNode(database, "node-b");
  t.after(() => b.close());
  assert.equal((await serveTurn(a.admission, desk, "acme", "one")).token, 1);
  await assert.rejects(serveTurn(b.admission, desk, "acme", "two"), (error: TenantLeaseError) =>
    error.code === "lease_held" && error.currentOwnerId === "node-a");
  a.close();
  const entry = await serveTurn(b.admission, desk, "acme", "three");
  assert.equal(entry.token, 2);
  assert.deepEqual(b.admission.serving(), ["acme"]);
});

test("the smallest example answers one turn and commits it under token 1", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const entry = await main();
  assert.equal(entry.token, 1);
  assert.deepEqual(entry.payload, { message: "Where is my invoice?", answer: "Echo: Where is my invoice?" });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'acme, token 1: {"message":"Where is my invoice?","answer":"Echo: Where is my invoice?"}'
  ]);
});
