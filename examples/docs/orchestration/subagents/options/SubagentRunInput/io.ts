// SubagentRunInput: task, profile, sandbox, stdin, cwd, env, metadata, parent and trace. What the
// worker receives, and what the run records about who asked.
import { rmSync } from "node:fs";
import { CommandSubagentRunner, createShellSubagentProfile, InMemoryTraceSink } from "@omega/core";
import { node, workspace } from "../workspace.ts";

const ECHO = [
  "let input = '';",
  "process.stdin.on('data', (chunk) => (input += chunk));",
  "process.stdin.on('end', () => console.log(input.trim(), '|', process.cwd().split('/').at(-1),",
  "  '|', process.env.REVIEW_STYLE, process.env.TICKET));"
].join("\n");

export async function main() {
  const { root, sandbox } = workspace();
  const profile = createShellSubagentProfile({
    id: "reviewer",
    ...node(ECHO),
    env: { REVIEW_STYLE: "terse", TICKET: "none" } // (1)
  });
  const trace = new InMemoryTraceSink();
  const result = await new CommandSubagentRunner().run({
    task: "Review PR 512", // (2)
    profile,
    sandbox,
    stdin: "diff --git a/upload.ts b/upload.ts", // (3)
    cwd: "repo",
    env: { TICKET: "PLAT-9" }, // (4)
    metadata: { pr: 512 },
    parent: { agentId: "lead", traceId: "trace-512", runId: "run-512" }, // (5)
    trace
  });
  rmSync(root, { recursive: true, force: true });
  return {
    printed: result.stdout.trim(),
    taskPreview: result.evidence.taskPreview,
    metadata: result.metadata,
    traceIds: [...new Set(trace.events.map((event) => `${event.traceId}/${event.runId}`))],
    delegatedBy: (trace.events[0]?.data["task"] as { from?: { id?: string } }).from?.id
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
