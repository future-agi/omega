import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./access.ts";

test("with no authorize and no gate, every sender is denied", async () => {
  const { closed } = await main();
  assert.deepEqual(closed.map((r) => r.status), ["denied", "denied"]);
});

test("authorize admits by sender, and resolveAccount names the account the brain receives", async () => {
  const { allowlist, accounts } = await main();
  assert.deepEqual(allowlist.map((r) => r.status), ["ok", "denied"]);
  assert.equal(allowlist[1]!.reply, undefined, "an authorize denial carries no reply");
  assert.equal(accounts[0], "acct-u-alice");
});

test("a gate replaces authorize and resolveAccount: its account wins and authorize is never called", async () => {
  const { gated, accounts, authorizeCalls } = await main();
  assert.deepEqual(gated.map((r) => r.status), ["ok", "denied"]);
  assert.equal(gated[1]!.reply, "This bot is private.");
  assert.equal(accounts[1], "acct-7");
  assert.equal(authorizeCalls, 0);
});
