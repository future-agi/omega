// Tasks marked `asyncExecution` start together. The next task without it waits for both, then reads
// their outputs through `context`; the results keep declaration order.
import { agent, createOmega, defineCrew } from "@omega/core";

export async function main() {
  const app = createOmega({ // the agents name no model, so they use the built-in echo model
    agents: [
      agent({ id: "researcher", name: "Researcher", instructions: "Find facts." }),
      agent({ id: "writer", name: "Writer", instructions: "Write plainly." })
    ]
  });
  const crew = defineCrew({
    app,
    tasks: [
      { id: "tides", agent: "researcher", description: "Find one fact about tides.",
        expectedOutput: "One line.", asyncExecution: true }, // (1)
      { id: "waves", agent: "researcher", description: "Find one fact about waves.",
        expectedOutput: "One line.", asyncExecution: true },
      { id: "summary", agent: "writer", description: "Join the two facts.",
        expectedOutput: "One line.", context: ["tides", "waves"] } // (2)
    ]
  });
  const result = await crew.kickoff();
  return { order: result.tasks.map((task) => task.id), summary: result.output }; // (3)
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
