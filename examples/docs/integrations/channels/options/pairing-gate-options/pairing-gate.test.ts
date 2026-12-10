import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createGatewayIdentityStore,
  createGatewayRunner,
  createPairingGate,
  createPairingStore,
  defaultChallengeMessage
} from "@omega/gateway";
import { main } from "./pairing-gate.ts";

test("a stranger is challenged with a code and the agent does not run; once linked, turns carry the account", async () => {
  const { first, second, pendingAfterClaim } = await main();
  assert.equal(first.status, "challenge");
  assert.match(first.reply!, /^Ask the desk to approve code [A-HJ-KMNP-Z2-9]{6}\.$/);
  assert.deepEqual(second, { status: "ok", sessionKey: "telegram:dm:5501", reply: "running for acct-ana" });
  assert.equal(pendingAfterClaim, 0, "a claimed code is gone");
});

test("echo pairs like every platform by default; allowPlatforms: [\"echo\"] is the explicit bypass", async () => {
  const { echo } = await main();
  assert.equal(echo.status, "challenge");
  const byDefault = createGatewayRunner({
    brain: { runTurn: async () => "ran" },
    gate: createPairingGate({ identity: createGatewayIdentityStore(), pairing: createPairingStore() })
  });
  assert.equal((await byDefault.handle({ source: { platform: "echo", chatId: "ops", userId: "ops", chatType: "dm" }, text: "ping" })).status, "challenge");
  const open = createGatewayRunner({
    brain: { runTurn: async ({ accountId }) => `account=${String(accountId)}` },
    gate: createPairingGate({ identity: createGatewayIdentityStore(), pairing: createPairingStore(), allowPlatforms: ["echo"] })
  });
  const allowed = await open.handle({ source: { platform: "echo", chatId: "ops", userId: "ops", chatType: "dm" }, text: "ping" });
  assert.deepEqual(allowed, { status: "ok", sessionKey: "echo:dm:ops", reply: "account=undefined" });
});

test("without challengeMessage the code is shown with defaultChallengeMessage", async () => {
  const gate = createPairingGate({
    identity: createGatewayIdentityStore(),
    pairing: createPairingStore({ generate: () => "ABC234" })
  });
  const decision = await gate({ platform: "slack", chatId: "D1", userId: "U1", chatType: "dm" });
  assert.deepEqual(decision, { kind: "challenge", reply: defaultChallengeMessage("ABC234") });
  assert.ok(defaultChallengeMessage("ABC234").includes("ABC234"));
});

test("an unlinked sender gets the same code back, then nothing after maxChallenges", async () => {
  const pairing = createPairingStore();
  const gate = createPairingGate({ identity: createGatewayIdentityStore(), pairing, challengeMessage: (c) => c, maxChallenges: 2 });
  const source = { platform: "slack", chatId: "D1", userId: "U1", chatType: "dm" } as const;
  const one = await gate(source);
  const two = await gate(source);
  assert.equal(pairing.pending().length, 1);
  assert.equal((one as { reply: string }).reply, (two as { reply: string }).reply);
  assert.deepEqual(await gate(source), { kind: "deny" });
  assert.equal(pairing.claim((one as { reply: string }).reply).ok, true);
});
