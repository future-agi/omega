// The runtime awaits your stream callback, and an error it throws fails the run. Catch display
// errors inside the callback when a rendering problem must not stop the agent.
import { runAgent, type ModelStreamEvent } from "@omega/core";

export async function main(render: (event: ModelStreamEvent) => void) {
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    {
      run: {
        onModelStreamEvent: (event) => {
          try {
            render(event); // (1)
          } catch (error) {
            console.error(`render failed: ${(error as Error).message}`); // (2)
          }
        }
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main(() => {});
