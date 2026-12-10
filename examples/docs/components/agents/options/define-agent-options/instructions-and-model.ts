// DefineAgentOptions: `instructions` and `model`. The instructions are the system message of every
// model call; the model string picks the provider, and `echo` answers offline when it is omitted.
import { runAgent } from "@omega/core";

export async function main() {
  const question = "Where is order A-1042?";
  const instructions = "Answer order questions in one sentence.";

  const onOpenAI = await runAgent(
    { name: "Support", instructions, model: "openai:gpt-4o-mini" }, // (1)
    question
  );
  const onAnthropic = await runAgent(
    { name: "Support", instructions, model: "anthropic:claude-sonnet-4-6" }, // (2)
    question
  );
  const offline = await runAgent({ name: "Support", instructions }, question); // (3)

  return { onOpenAI, onAnthropic, offline };
}

if (process.argv[1] === import.meta.filename) await main();
