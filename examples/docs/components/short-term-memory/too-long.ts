// What happens when history outgrows the model's context window: nothing is trimmed, the vendor
// refuses the request, and the run rejects with the provider's error.
import { agent, createOmega, createProviderFromModel, type Message } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({ name: "Helper", instructions: "Answer briefly.", model: "openai:gpt-4o-mini" })
    ]
  });
  const history: Message[] = Array.from({ length: 2000 }, (_, turn) => ({
    role: turn % 2 === 0 ? "user" : "assistant",
    content: `Turn ${turn}: ${"a long message ".repeat(50)}`
  }));

  try {
    await app.session().run("And now?", { history });
    return "answered";
  } catch (error) {
    return (error as Error).message;
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
