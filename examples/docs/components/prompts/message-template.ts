// A `user` template: pin the version tagged `prod`, render it with the request's values, and send
// the text as the run's input. The agent's instructions stay what they are.
import { agent, InMemoryPromptRegistry, renderPromptVersion, runAgent } from "@omega/core";

export async function main() {
  const prompts = new InMemoryPromptRegistry();
  const ticketMessage = {
    promptId: "ticket-message",
    name: "Ticket message",
    role: "user" as const // (1)
  };
  await prompts.createVersion({
    ...ticketMessage,
    template: "Ticket from a {{plan}} customer:\n{{ticket}}",
    variables: [{ name: "plan", defaultValue: "free" }],
    tags: ["prod"] // (2)
  });
  await prompts.createVersion({ ...ticketMessage, template: "{{ticket}}", tags: ["draft"] });

  const [pinned] = await prompts.listVersions({
    promptId: "ticket-message",
    tag: "prod",
    limit: 1 // (3)
  });
  if (pinned === undefined) throw new Error("No prod version of ticket-message");
  const values = { plan: "team", ticket: "I was charged twice." };
  const message = renderPromptVersion(pinned, { values });

  const triage = agent({
    name: "Triage",
    instructions: "Classify the ticket. Reply with one word: billing, bug or other.",
    model: "openai:gpt-4o-mini"
  });
  const result = await runAgent(triage, message.rendered); // (4)
  return { pinned, message, result };
}

if (process.argv[1] === import.meta.filename) await main();
