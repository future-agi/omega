// Team memory from the command line: the grant on org:acme reaches its child, a later invocation sees
// it, the revoke denies write, and both changes are appended to the grant log in order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./team.ts";

test("add, grant, inherit, revoke and deny, across separate invocations", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, grants } = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 0, 0, 1, 0]);
  assert.equal(runs[3]!.stdout, "triage-bot: read, write (from org:acme)\n");
  assert.match(runs[5]!.stdout, /^denied: /);
  assert.deepEqual(
    grants.trim().split("\n").map((line) => {
      const op = JSON.parse(line) as { op: string; node: string; rights: string[] };
      return [op.op, op.node, op.rights.join(",")];
    }),
    [["grant", "org:acme", "read,write"], ["revoke", "org:acme", "write"]]
  );
});
