// Run options reach every task run: `sessionId` saves each task's turn to the session, but no task
// loads the session's history; `traceParent` makes each run part of the caller's trace.
import {
  InMemoryThreadStore, InMemoryTraceSink, agent, createOmega, defineCrew
} from "@omega/core";

export async function main() {
  const trace = new InMemoryTraceSink();
  const threadStore = new InMemoryThreadStore();
  await threadStore.append("support-42", [
    { role: "user", content: "My order is late." },
    { role: "assistant", content: "Sorry to hear that." }
  ]);
  const app = createOmega({ // the writer names no model, so it uses the built-in echo model
    trace, threadStore, agents: [agent({ id: "writer", name: "Writer", instructions: "Write." })]
  });
  const crew = defineCrew({ app, tasks: [
    { id: "ack", agent: "writer", description: "Acknowledge {name}.", expectedOutput: "One line." },
    { id: "plan", agent: "writer", description: "Plan a reply.", expectedOutput: "One line." }
  ] });
  const result = await crew.kickoff({ name: "Ada" }, {
    sessionId: "support-42", // (1)
    userId: "ada", orgId: "acme", workspaceId: "support",
    metadata: { ticket: "T-42" },
    traceParent: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7",
      sampled: true } // (2)
  });
  const started = trace.events.filter((event) => event.kind === "run.started");
  return {
    outputs: result.tasks.map((task) => task.output), // (3)
    sessionMessages: (await threadStore.load("support-42")).length,
    traceIds: started.map((event) => event.traceId)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
