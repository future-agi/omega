// Step 1 of "Build an inbox assistant that asks before it sends": tools that read the inbox and
// save a draft, and an assistant that drafts a reply. Nothing leaves the mailbox yet.
import { createProviderFromModel, runAgent, tool, type ModelProvider } from "@future-agi/omega-core";
import { openMailbox, type Mailbox } from "./mailbox.ts";

export function readTools(mailbox: Mailbox) {
  const listInbox = tool({
    name: "list_inbox",
    description: "List the emails in the inbox: id, sender and subject.",
    inputSchema: {},
    annotations: { readOnly: true, risk: "low" }, // (1)
    execute: () => mailbox.inbox().map(({ id, from, subject }) => ({ id, from, subject }))
  });
  const readEmail = tool({
    name: "read_email",
    description: "Read one email by its id.",
    inputSchema: { emailId: "string" },
    annotations: { readOnly: true, risk: "low" },
    execute: ({ emailId }: { emailId: string }) =>
      mailbox.read(emailId) ?? { error: "No such email." }
  });
  return [listInbox, readEmail];
}

export function draftTool(mailbox: Mailbox) {
  return tool({
    name: "draft_reply",
    description: "Save a reply to an email as a draft. A draft is not sent.",
    inputSchema: { emailId: "string", body: "string" },
    annotations: { risk: "low" }, // (2)
    execute: ({ emailId, body }: { emailId: string; body: string }) => {
      const email = mailbox.read(emailId);
      if (email === undefined) return { error: "No such email." };
      const to = email.from;
      const subject = `Re: ${email.subject}`;
      const draft = mailbox.saveDraft({ threadId: email.threadId, to, subject, body });
      return { draftId: draft.id, to, subject };
    }
  });
}

export const ASSISTANT =
  "You are Sam's email assistant. Find the email with list_inbox, read it with read_email, " +
  "then save a short reply with draft_reply. Sign replies as Sam.";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = ".omega/inbox-assistant/mailbox.json"
) {
  const mailbox = openMailbox(file);
  const assistant = {
    name: "Inbox assistant",
    instructions: ASSISTANT,
    model: provider.id,
    tools: [...readTools(mailbox), draftTool(mailbox)] // (1)
  };
  const ask = "Draft a reply to Ana: Thursday at 10:00 or 15:00 works for me.";
  const result = await runAgent(assistant, ask, { providers: [provider] });
  for (const call of result.toolResults) console.log(`tool ${call.name} ok=${call.ok}`);
  for (const draft of mailbox.drafts()) {
    console.log(`draft ${draft.id} to ${draft.to}: ${draft.body}`);
  }
  console.log(`sent: ${mailbox.sent().length}`); // (2)
  console.log(`assistant: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
