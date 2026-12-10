// Subagents: let a model spawn a worker. subagent_spawn runs a profile in the agent's sandbox, and
// it needs an approval: the handler below approves only calls that name a known profile.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShellSubagentProfile, createSubagentSpawnTool, runAgent } from "@omega/core";
import { REVIEWER } from "./reviewer.ts";

export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-spawn-")));
  const reviewer = createShellSubagentProfile({
    id: "reviewer",
    name: "Code reviewer CLI",
    command: process.execPath,
    args: ["-e", REVIEWER]
  });
  const spawn = createSubagentSpawnTool({ profiles: [reviewer] }); // (1)

  const result = await runAgent(
    {
      name: "Lead",
      instructions: "Have the reviewer check each diff, then report its verdict.",
      model: "openai:gpt-4o-mini",
      tools: [spawn],
      sandbox: { mode: "local", root, inheritEnv: false } // (2)
    },
    "Review: diff: rename helper to formatPrice",
    {
      approveTool: (request) => { // (3)
        const known = request.arguments.profileId === "reviewer";
        if (known) return { approved: true };
        return { approved: false, reason: "Only the reviewer profile may run." };
      }
    }
  );
  for (const call of result.toolResults) {
    const content = call.content as { status?: string; approval?: string; reason?: string };
    console.log(`${call.name}: ${content.status ?? `${content.approval}, ${content.reason}`}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
