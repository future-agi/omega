// SubagentSpawnToolOptions: profiles, allowInlineCommands, approval, runner and previewChars. A lead
// agent asks for four spawns; the options decide which run, which are refused, and how much output
// comes back.
import { rmSync } from "node:fs";
import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  createSubagentSpawnTool,
  runAgent,
  type SubagentSpawnToolOptions
} from "@omega/core";
import { scriptedLead } from "../lead.ts";
import { node, workspace } from "../workspace.ts";

const LONG_OUTPUT = "console.log('x'.repeat(40))";
const reviewer = createShellSubagentProfile({ id: "reviewer", ...node(LONG_OUTPUT) });
const CALLS = [
  { name: "subagent_spawn", arguments: { profileId: "reviewer", task: "Review PR 512" } },
  { name: "subagent_spawn", arguments: { profileId: "linter", task: "Lint PR 512" } },
  { name: "subagent_spawn", arguments: { profileId: "reviewer", command: "rm", task: "x" } },
  { name: "subagent_spawn", arguments: { command: "sh", args: ["-c", "echo inline"], task: "y" } }
];

async function lead(options: SubagentSpawnToolOptions) {
  const { root } = workspace();
  const lead = scriptedLead(CALLS);
  const result = await runAgent(
    {
      name: "Lead",
      instructions: "Delegate reviews.",
      model: lead.id,
      tools: [createSubagentSpawnTool(options)],
      sandbox: { mode: "local", root, inheritEnv: false }
    },
    "Review PR 512",
    { providers: [lead] }
  );
  rmSync(root, { recursive: true, force: true });
  return result.toolResults.map((call) => {
    if (!call.ok) return `error: ${call.error}`;
    const content = call.content as { status?: string; evidence?: { stdoutPreview: string } };
    return `${content.status}: ${content.evidence?.stdoutPreview.trim()}`;
  });
}

export async function main() {
  return {
    defaultApproval: await lead({ profiles: [reviewer] }), // (1) default approval, no handler
    noApproval: await lead({ profiles: [reviewer], approval: { mode: "never" } }), // (2)
    shortPreview: await lead({
      profiles: [reviewer],
      approval: { mode: "never" },
      previewChars: 8
    }),
    ownRunner: await lead({ // (3)
      profiles: [reviewer],
      approval: { mode: "never" },
      previewChars: 8,
      runner: new CommandSubagentRunner({ previewChars: 20 })
    }),
    inlineAllowed: await lead({
      profiles: [reviewer],
      approval: { mode: "never" },
      allowInlineCommands: ["sh"] // (4)
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
