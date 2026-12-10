// A two-task crew: a researcher's notes feed a writer through `context`; `{topic}` comes from the
// kickoff inputs. Both tasks run on the caller's app, one after the other.
import { agent, createOmega, createProviderFromModel, defineCrew } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({ id: "researcher", name: "Researcher", instructions: "Find facts.",
        model: "openai:gpt-4o-mini" }),
      agent({ id: "writer", name: "Writer", instructions: "Write plainly.",
        model: "openai:gpt-4o-mini" })
    ]
  });
  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "research",
        agent: "researcher",
        description: "List two facts about {topic}.", // (1)
        expectedOutput: "Two short bullet points."
      },
      {
        id: "summary",
        agent: "writer",
        description: "Write one sentence about {topic} for {audience}.",
        expectedOutput: "One sentence.",
        context: ["research"] // (2)
      }
    ]
  });
  return crew.kickoff({ topic: "tides", audience: "children" }); // (3)
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
