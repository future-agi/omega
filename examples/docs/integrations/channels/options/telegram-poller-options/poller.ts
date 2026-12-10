// TelegramPollerOptions: botToken, runner, fetch, timeoutSec, errorBackoffMs and sleep.
import { createGatewayRunner, createTelegramPoller } from "@omega/gateway";

export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  let polls = 0;
  const waits: number[] = [];
  let replied!: () => void;
  const firstReply = new Promise<void>((resolve) => { replied = resolve; });
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ text }) => `You said: ${text}` },
    authorize: () => true,
    onEvent: (event) => { if (event.kind === "replied") replied(); }
  });
  const poller = createTelegramPoller({
    botToken,
    runner,
    fetch: async (url, init) => { // (1)
      if (String(url).includes("/getUpdates")) polls += 1;
      return fetch(url, init);
    },
    timeoutSec: 50, // (2)
    errorBackoffMs: 5_000, // (3)
    sleep: async (ms) => { waits.push(ms); } // (4)
  });
  await poller.start();
  await firstReply;
  poller.stop();
  return { polls, waits };
}

if (process.argv[1] === import.meta.filename) await main();
