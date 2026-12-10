// PairingGateOptions: identity, pairing, challengeMessage and allowPlatforms.
import {
  createGatewayIdentityStore,
  createGatewayRunner,
  createPairingGate,
  createPairingStore,
  type MessageEvent
} from "@omega/gateway";

export async function main() {
  const identity = createGatewayIdentityStore(); // (1)
  const pairing = createPairingStore();
  const gate = createPairingGate({
    identity,
    pairing,
    challengeMessage: (code) => `Ask the desk to approve code ${code}.`, // (2)
    allowPlatforms: [] // (3)
  });
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ accountId }) => `running for ${accountId}` },
    gate
  });
  const ana: MessageEvent = {
    source: { platform: "telegram", chatId: "5501", userId: "42", userName: "ana", chatType: "dm" },
    text: "hello"
  };
  const first = await runner.handle(ana); // (4)
  const code = /code (\w+)\./.exec(first.reply ?? "")![1]!;

  const claim = pairing.claim(code); // (5)
  const pendingAfterClaim = pairing.pending().length;
  if (claim.ok) {
    const { platform, platformUserId } = claim.record;
    identity.link({ platform, platformUserId, accountId: "acct-ana" });
  }
  const second = await runner.handle(ana);
  const echo = await runner.handle({
    source: { platform: "echo", chatId: "ops", userId: "ops", chatType: "dm" },
    text: "ping"
  });
  return { first, second, echo, pendingAfterClaim };
}

if (process.argv[1] === import.meta.filename) await main();
