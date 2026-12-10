// The omega-core skill's provider example: the agent is the same code for every vendor; only the
// `vendor:model` string changes. Each vendor reads its key from its own environment variable.
import { runAgent, tool } from "@omega/sdk";

export async function ask(model: string) {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });
  const math = { name: "Math", instructions: "Use the add tool.", model, tools: [add] };
  return runAgent(math, "What is 27 + 15?");
}

export async function main() {
  const onAnthropic = await ask("anthropic:claude-sonnet-4-6"); // reads ANTHROPIC_API_KEY
  const onGemini = await ask("google:gemini-3.5-flash"); // reads GEMINI_API_KEY
  console.log(onAnthropic.content, onGemini.content);
  return { onAnthropic, onGemini };
}

if (process.argv[1] === import.meta.filename) await main();
