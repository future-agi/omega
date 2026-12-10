// Learning from tool use: turn a failed tool call into an operational lesson that the same agent
// recalls on its next run. Lessons are agent-scoped, expire, and are stored once each.
import { agent, InMemoryMemoryStore, recordOperationalLesson, runAgent, tool } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const deploy = tool({
    name: "deploy",
    description: "Deploy a service to production.",
    inputSchema: { service: "string" },
    execute: () => {
      throw new Error("deploys are frozen on Fridays");
    }
  });
  const deployer = agent({
    id: "deployer",
    name: "Deployer",
    instructions: "Deploy what you are asked to. Follow the lessons in memory.",
    model: "openai:gpt-4o-mini",
    tools: [deploy],
    memory: { enabled: true, scopes: ["agent"] } // (1)
  });

  const first = await runAgent(deployer, "Deploy the billing service.", { memory });
  for (const failed of first.toolResults.filter((result) => !result.ok)) {
    const lesson = await recordOperationalLesson(memory, {
      agentId: "deployer", // (2)
      content: `AVOID: ${failed.name} failed: ${failed.error ?? "unknown error"}`,
      tags: ["deploy"],
      importance: 0.9 // (3)
    });
    const { content, importance } = lesson.record;
    console.log(`${lesson.outcome}: ${content} (importance ${importance})`);
  }
  const second = await runAgent(deployer, "Deploy the billing service.", { memory }); // (4)
  return { first, second, memory };
}

if (process.argv[1] === import.meta.filename) await main();
