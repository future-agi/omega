// Challenge 2 of "Build an inbox assistant that asks before it sends": when an approved email goes
// out, park its thread until the answer arrives, so step 4 picks the answer up.
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { resumeDecided } from "../03-ask-before-sending.ts";
import { waitForReply } from "../04-wait-for-the-reply.ts";
import { type OutgoingEmail } from "../mailbox.ts";

export async function sendThenWait(dir: string, provider: ModelProvider) {
  const parked = [];
  for (const done of await resumeDecided(dir, provider)) {
    if (done.sentEmail === undefined) continue; // (1)
    parked.push(await waitForReply(dir, provider, done.sentEmail)); // (2)
  }
  return parked;
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  dir = ".omega/inbox-assistant"
) {
  for (const record of await sendThenWait(dir, provider)) {
    const { threadId } = record.input.input as OutgoingEmail;
    console.log(`${record.status}: ${threadId}`);
  }
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
