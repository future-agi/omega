// The code behind "Pair users with a bot": a Telegram bot that answers a stranger with a one-time
// code instead of running the agent, and serves the stranger once the owner approves the code.
import { agent, runAgent } from "@omega/core";
import {
  createFsIdentityStore,
  createFsPairingStore,
  createGatewayRunner,
  createPairingGate,
  createTelegramPoller,
  type GatewayBrain
} from "@omega/gateway";

// Step 1: the brain runs the agent as the account the user is paired with.
const concierge = agent({
  name: "Concierge",
  instructions: "Answer questions about the user's plan in one sentence.",
  model: "openai:gpt-4o-mini"
});

export const brain: GatewayBrain = {
  async runTurn({ sessionKey, text, accountId = "unpaired" }) {
    const result = await runAgent(concierge, text, {
      run: { sessionId: sessionKey, userId: accountId } // (1)
    });
    return String(result.content);
  }
};

// Step 2: a gate that answers strangers with a one-time code.
export function pairingGate() {
  return createPairingGate({
    identity: createFsIdentityStore(), // (1)
    pairing: createFsPairingStore(),
    allowPlatforms: [], // (2)
    challengeMessage: (code) =>
      `To use this bot, send the owner this code: ${code}. It expires in 15 minutes.` // (3)
  });
}

// Step 3: run the bot with the gate in place of an allowlist.
export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  const runner = createGatewayRunner({ brain, gate: pairingGate() }); // (1)
  const poller = createTelegramPoller({ botToken, runner }); // (2)
  if (!(await poller.start())) throw new Error("Telegram refused the bot token.");
  console.log("The pairing bot is polling Telegram.");
  return poller;
}

// Variation: remove a user's access.
export function unpair(platform: string, platformUserId: string) {
  return createFsIdentityStore().unlink(platform, platformUserId); // (1)
}

if (process.argv[1] === import.meta.filename) await main();
