// PromptVariable and PromptRenderInput: `{{placeholders}}` become variables. Declared ones get a
// type, a default and a description; renderPromptVersion fills and checks them.
import { InMemoryPromptRegistry, renderPromptVersion } from "@omega/core";

function attempt(render: () => unknown): string | undefined {
  try {
    render();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

export async function main() {
  const prompts = new InMemoryPromptRegistry();
  const message = await prompts.createVersion({
    promptId: "ticket-message",
    name: "Ticket message",
    role: "user",
    template: "{{plan}} plan, {{seats}} seats, urgent: {{urgent}}. {{context}}\n{{ticket}}",
    variables: [
      { name: "plan", defaultValue: "free", description: "The customer's billing plan" }, // (1)
      { name: "seats", type: "number" }, // (2)
      { name: "urgent", type: "boolean", required: false }, // (3)
      { name: "context", type: "json", required: false } // (4)
    ]
  });

  const values = {
    seats: "12",
    urgent: "true",
    context: '{"orderId":"A-1042"}',
    ticket: "Where is my invoice?"
  };
  const rendered = renderPromptVersion(message, { values }); // (5)
  const missing = attempt(() => renderPromptVersion(message, { seats: 3 })); // (6)
  const badNumber = attempt(() => renderPromptVersion(message, { seats: "twelve", ticket: "Hi" }));
  return { variables: message.variables, rendered, missing, badNumber };
}

export async function namedValues() {
  const prompts = new InMemoryPromptRegistry();
  const template = "Our values: {{values}}";
  const note = await prompts.createVersion({ name: "Team note", template });
  const lost = attempt(() => renderPromptVersion(note, { values: "speed, care" })); // (1)
  const kept = renderPromptVersion(note, { values: { values: "speed, care" } }); // (2)
  return { lost, kept: kept.rendered };
}

if (process.argv[1] === import.meta.filename) await main();
