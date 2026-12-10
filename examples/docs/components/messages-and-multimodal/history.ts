// Carry a conversation into a run with `history`, and add standing guidance with the `developer`
// role. Each message is a role and its content; the new turn goes in `input`.
import { runAgent, type Message } from "@omega/core";

export async function main(model = "openai:gpt-4o-mini") {
  const history: Message[] = [
    { role: "developer", content: "The customer is on the Pro plan." }, // (1)
    { role: "user", content: "My export failed." },
    { role: "assistant", content: "Which format were you exporting to?" } // (2)
  ];
  const result = await runAgent(
    { name: "Support", instructions: "Help with account problems.", model },
    { input: "CSV, about 2 GB.", history } // (3)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
