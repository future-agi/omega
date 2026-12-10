// SubagentProfile: every field, and where each one shows up on a run. The worker prints its working
// directory, one variable and its arguments.
import { rmSync } from "node:fs";
import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  InMemoryTraceSink,
  type SubagentProfile
} from "@omega/core";
import { workspace } from "../workspace.ts";

const PRINT = [
  "const folder = process.cwd().split('/').at(-1);",
  "console.log(folder, process.env.REVIEW_STYLE, process.argv.slice(1).join(' '));"
].join("\n");

export async function main() {
  const { root, sandbox } = workspace();
  const profile: SubagentProfile = {
    id: "reviewer", // (1)
    name: "Code reviewer CLI",
    runtime: "review-agent",
    command: process.execPath, // (2)
    args: ["-e", PRINT, "--", "$HOME", "a b"],
    cwd: "repo", // (3)
    env: { REVIEW_STYLE: "terse" },
    timeoutMs: 10_000,
    allowedTools: ["read_file"], // (4)
    memoryScope: { namespace: "reviews", tags: ["pr-512"] },
    description: "Reviews one diff.", // (5)
    metadata: { team: "platform" }
  };
  const trace = new InMemoryTraceSink();
  const runner = new CommandSubagentRunner();
  const result = await runner.run({ task: "diff: rename helper", profile, sandbox, trace });
  const started = trace.events.find((event) => event.kind === "subagent.started")?.data ?? {};
  rmSync(root, { recursive: true, force: true });
  return {
    printed: result.stdout.trim(),
    run: { profileId: result.profileId, profileName: result.profileName, runtime: result.runtime,
      cwd: result.cwd, timeoutMs: result.timeoutMs, metadata: result.metadata ?? null },
    traced: { allowedTools: started["allowedTools"], memoryScope: started["memoryScope"] },
    inferred: createShellSubagentProfile({ command: "/usr/local/bin/review-agent" }) // (6)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
