// The page's check, run as real processes: two reference nodes on one SQLite lease store and a
// router in front, then a graceful stop that hands the tenant over without waiting for the TTL.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO, main, nodeEnv } from "./cluster.ts";

test("check that it works: one owner per tenant, the router follows the refusal, SIGTERM hands over", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines } = await main();
  assert.deepEqual(lines, [
    "node-a, work for acme: 200 token 1",
    "node-b, work for acme: 409 lease_held, owner node-a",
    "router, work for acme: 200 token 1, answered by node-a in 2 hop(s)",
    "node-a owns: acme",
    "node-a stopped with SIGTERM: exit 0, released its leases: true",
    "node-b, work for acme: 200 token 2",
    "acme journal: node-a#1 node-a#1 node-b#2"
  ]);
  assert.equal(log.mock.calls.length, lines.length);
});

test("each node is configured through the variables the page's steps set", () => {
  const page = readFileSync(join(REPO, "docs/public-docs/deploy/multinode.md"), "utf8");
  for (const name of Object.keys(nodeEnv("node-a", "/tmp/leases.sqlite", "/tmp/node-a"))) {
    assert.ok(page.includes(`\`${name}\``), `${name} is explained on the page`);
  }
  for (const name of ["OMEGA_ROUTER_NODES", "OMEGA_ROUTER_PORT"]) assert.ok(page.includes(name), name);
});
