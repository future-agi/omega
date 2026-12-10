// Every crew failure is a CrewTaskError with a code, the task at fault and the attempt. These fail
// before any model call (attempt 0), except the unknown agent, which fails its first run.
import {
  CrewTaskError, agent, createOmega, defineCrew, type CrewRunOptions, type CrewTask
} from "@omega/core";

export async function main() {
  const writer = agent({ id: "writer", name: "Writer", instructions: "Write." });
  const app = createOmega({ agents: [writer] });
  const draft: CrewTask = {
    id: "draft", agent: "writer",
    description: "Draft a note about {topic}.", expectedOutput: "A note."
  };
  const report = (error: unknown) => error instanceof CrewTaskError
    ? `${error.code} ${error.taskId}#${error.attempt}`
    : String(error);
  const define = (tasks: CrewTask[]) => {
    try {
      defineCrew({ app, tasks });
      return "no error";
    } catch (error) {
      return report(error);
    }
  };
  const kickoff = async (tasks: CrewTask[], inputs: { topic?: string; subject?: string },
    options?: CrewRunOptions) => {
    try {
      await defineCrew({ app, tasks }).kickoff(inputs, options);
      return "no error";
    } catch (error) {
      return report(error);
    }
  };
  return {
    forwardContext: define([{ ...draft, context: ["review"] }, { ...draft, id: "review" }]), // (1)
    tooManyRetries: define([{ ...draft, maxRetries: 4 }]),
    longDescription: define([{ ...draft, description: "x".repeat(8193) }]), // (2)
    unknownPlaceholder: await kickoff([draft], { subject: "tides" }), // (3)
    aborted: await kickoff([draft], { topic: "tides" }, { signal: AbortSignal.abort() }),
    unknownAgent: await kickoff([{ ...draft, agent: "editor" }], { topic: "tides" }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
