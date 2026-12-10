// RunInput: `input` and `history`. `history` holds earlier turns; they go to the model after the
// system message and before the new input.
import { runAgent, type Message } from "@omega/core";

export async function main() {
  const history: Message[] = [
    { role: "user", content: "My order number is A-1042." }, // (1)
    { role: "assistant", content: "Thanks, I have noted order A-1042." }
  ];
  return runAgent(
    { name: "Support", instructions: "Answer briefly.", model: "openai:gpt-4o-mini" },
    { input: "Which order did I mention?", history } // (2)
  );
}

if (process.argv[1] === import.meta.filename) await main();
