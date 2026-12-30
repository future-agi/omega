// Step 2: triage. The assistant reads every email, records one of three decisions with a tool whose
// input schema allows only those three values, and drafts a reply only where one is expected.
import { createProviderFromModel, runAgent, tool, type ModelProvider } from "@future-agi/omega-core";
import { draftTool, readTools } from "./01-read-and-draft.ts";
import { openMailbox, type Decision, type Mailbox } from "./mailbox.ts";

export const DECISIONS: readonly Decision[] = ["ignore", "notify", "respond"];

type Triage = { emailId: string; decision: Decision; reason: string };

export function triageTool(mailbox: Mailbox) {
  return tool({
    name: "triage_email",
    description:
      "Record what to do with an email: ignore it, notify Sam, or respond to the sender.",
    inputSchema: {
      emailId: "string",
      decision: { type: "string", enum: [...DECISIONS] }, // (1)
      reason: "string"
    },
    annotations: { risk: "low" },
    execute: ({ emailId, decision, reason }: Triage) => {
      if (mailbox.read(emailId) === undefined) return { error: "No such email." };
      mailbox.record(emailId, decision, reason);
      return { emailId, decision };
    }
  });
}

export const TRIAGE =
  "You triage Sam's inbox. List it, read every email, and record one decision per email with " +
  "triage_email: ignore newsletters and marketing, notify for news Sam should see that needs no " +
  "answer, respond when the sender expects an answer. Draft a reply with draft_reply for every " +
  "email you mark respond. Sign replies as Sam.";

export function triageTools(mailbox: Mailbox) {
  return [...readTools(mailbox), triageTool(mailbox), draftTool(mailbox)];
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = ".omega/inbox-assistant/mailbox.json"
) {
  const mailbox = openMailbox(file);
  const tools = triageTools(mailbox);
  const triage = { name: "Triage", instructions: TRIAGE, model: provider.id, tools };
  const result = await runAgent(triage, "Triage my inbox.", { providers: [provider] });
  const decisions = mailbox.triage(); // (1)
  for (const email of mailbox.inbox()) {
    const decision = decisions[email.id]?.decision ?? "(none)";
    console.log(`${email.id}  ${decision.padEnd(8)} ${email.from.padEnd(24)} ${email.subject}`);
  }
  for (const draft of mailbox.drafts()) {
    console.log(`draft ${draft.id} to ${draft.to}: ${draft.body}`);
  }
  console.log(`triage: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
