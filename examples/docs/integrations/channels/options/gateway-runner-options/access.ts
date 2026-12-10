// GatewayRunnerOptions.authorize, resolveAccount and gate: who may run the agent, and which account
// a turn is for.
import { createGatewayRunner, type GatewayBrain, type MessageEvent } from "@omega/gateway";

export async function main() {
  const accounts: (string | undefined)[] = [];
  const brain: GatewayBrain = {
    async runTurn({ accountId }) {
      accounts.push(accountId);
      return "done";
    }
  };
  const alice: MessageEvent = {
    source: { platform: "slack", chatId: "D1", userId: "U-ALICE", chatType: "dm" },
    text: "hi"
  };
  const bob: MessageEvent = {
    ...alice,
    source: { ...alice.source, chatId: "D2", userId: "U-BOB" }
  };

  const closed = createGatewayRunner({ brain }); // (1)
  const allowlist = createGatewayRunner({
    brain,
    authorize: (source) => source.userId === "U-ALICE", // (2)
    resolveAccount: (event) => `acct-${event.source.userId.toLowerCase()}`
  });
  let authorizeCalls = 0;
  const gated = createGatewayRunner({
    brain,
    authorize: () => { authorizeCalls += 1; return true; }, // (3)
    gate: (source) =>
      source.userId === "U-ALICE"
        ? { kind: "allow", accountId: "acct-7" }
        : { kind: "deny", reply: "This bot is private." }
  });

  return {
    closed: [await closed.handle(alice), await closed.handle(bob)],
    allowlist: [await allowlist.handle(alice), await allowlist.handle(bob)],
    gated: [await gated.handle(alice), await gated.handle(bob)],
    accounts,
    authorizeCalls
  };
}

if (process.argv[1] === import.meta.filename) await main();
