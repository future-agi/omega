// RuntimeContextManagerOptions, working-set group: admitTokenFraction, keepRecent and
// engageMinTokens decide which messages of the transcript one request carries.
import { RuntimeContextManager, type Message } from "@omega/core";
import { readerApp } from "./reader.ts";

const THRESHOLDS = {
  compactAtTokenFraction: 0.7,
  stuckRepeatCount: 3,
  stallTurns: 6,
  maxFreshStarts: 2,
  consolidateAtEpisodicPressure: 1_000_000
};

/** Ten earlier turns of about 55 estimated tokens each. */
export const HISTORY: Message[] = Array.from({ length: 10 }, (_, turn) => ({
  role: turn % 2 === 0 ? "user" : "assistant",
  content: `Earlier turn ${turn}: ${"details ".repeat(24)}`
}));

async function runWith(options: {
  admitTokenFraction?: number;
  keepRecent?: number;
  engageMinTokens?: number;
}) {
  const contextManager = new RuntimeContextManager({
    windowMax: 1_000,
    thresholds: THRESHOLDS,
    ...options
  });
  const { app } = readerApp(contextManager);
  return app.run("Which turn came last?", { history: HISTORY });
}

export async function main() {
  const defaults = await runWith({}); // (1)
  const tight = await runWith({ admitTokenFraction: 0.3, keepRecent: 3 }); // (2)
  const notEngaged = await runWith({
    admitTokenFraction: 0.3,
    keepRecent: 3,
    engageMinTokens: 5_000 // (3)
  });
  return { defaults, tight, notEngaged };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
