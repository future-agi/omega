// Challenge 1 of "Build an inbox assistant that asks before it sends": send mail to your own domain
// without asking, and keep asking for everyone else.
import { join } from "node:path";
import { createProviderFromModel, type ModelProvider, type ToolApprovalHandler } from "@future-agi/omega-core";
import { permissionController, queueTheSend, reply } from "../03-ask-before-sending.ts";
import { openMailbox } from "../mailbox.ts";

/** True for one bare address at `domain`. A list of addresses, or a name and an address, is not. */
export function isInternal(to: string, domain: string) {
  const [local = "", host, ...more] = to.toLowerCase().split("@");
  return more.length === 0 && host === domain.toLowerCase() && /^[^\s,;<>"]+$/.test(local);
}

export function askUnlessInternal(dir: string, domain: string): ToolApprovalHandler {
  const queue = queueTheSend(permissionController(dir));
  return (request, context) => {
    const { to } = request.arguments as { to: string };
    if (isInternal(to, domain)) { // (1)
      const reason = `Mail to ${domain} needs no approval.`;
      return { approved: true, reason, reviewerId: "policy" }; // (2)
    }
    return queue(request, context); // (3)
  };
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  dir = ".omega/inbox-assistant"
) {
  openMailbox(join(dir, "mailbox.json")).receive({
    id: "e-5",
    threadId: "t-5",
    from: "lee@sam-co.example",
    subject: "Slides for Friday",
    body: "Can you send me the slides for Friday? Lee"
  });
  const ask = "Reply to email e-5 from Lee: the slides are in the team drive.";
  const outcome = await reply(dir, provider, "t-5", ask, askUnlessInternal(dir, "sam-co.example"));
  console.log(outcome.status === "waiting" ? `waiting: ${outcome.requestId}` : outcome.text);
  return outcome;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
