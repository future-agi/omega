// maxTurns: how many model turns may call tools. After the last one the runtime asks once more
// with tool calls turned off, retries that once, then throws OmegaFinalResponseRequiredError.
import { runAgent, tool } from "@omega/core";

const ping = tool({
  name: "ping",
  description: "Check the service.",
  inputSchema: {},
  execute: () => ({ up: true })
});

export async function main() {
  try {
    await runAgent(
      {
        name: "Monitor",
        instructions: "Ping until the service answers.",
        model: "openai:gpt-4o-mini",
        tools: [ping]
      },
      "Is the service up?",
      { maxTurns: 1 } // (1)
    );
    return "answered";
  } catch (error) {
    const { name, code } = error as Error & { code?: string }; // (2)
    console.log(`${name} (${code})`);
    return code;
  }
}

if (process.argv[1] === import.meta.filename) await main();
