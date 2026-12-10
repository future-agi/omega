// The agent the benchmarking page benches: an Omega agent wrapped in the bench contract, a function
// from a task to an evidence-backed result. It reads files in the task's workspace and writes none.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRunner, AgentTaskInput, AgentTaskResult } from "@omega/agent-harness";
import { runAgent, tool } from "@omega/core";

export function createMyAgent(): AgentRunner {
  return async (task: AgentTaskInput): Promise<AgentTaskResult> => {
    const startedAtMs = Date.now();
    const workdir = task.workdir!;
    for (const file of task.seedFiles ?? []) {
      writeFileSync(join(workdir, file.path), file.contents); // (1)
    }
    const readFile = tool({
      name: "read_file",
      description: "Read a text file from the task workspace.",
      inputSchema: { path: "string" },
      annotations: { readOnly: true },
      execute: ({ path }: { path: string }) => ({
        path,
        contents: readFileSync(join(workdir, path), "utf8")
      })
    });
    const base = { taskId: task.taskId, artifacts: [], startedAtMs };
    try {
      const run = await runAgent(
        {
          name: "Bench agent",
          instructions: "Do the task. Read files with read_file. Reply with only the answer.",
          model: "openai:gpt-4o-mini",
          tools: [readFile]
        },
        task.goal,
        task.signal !== undefined ? { run: { signal: task.signal } } : {} // (2)
      );
      const usage = run.usage;
      return {
        ...base,
        status: "completed",
        output: String(run.content),
        turns: run.messages.filter((message) => message.role === "assistant").length,
        toolCalls: run.toolResults.length,
        toolsUsed: [...new Set(run.toolResults.map((call) => call.name))],
        toolFailures: run.toolResults.filter((call) => !call.ok).length,
        ...(usage !== undefined ? { usage: { // (3)
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          totalTokens: usage.totalTokens ?? 0,
          ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {})
        } } : {}),
        endedAtMs: Date.now()
      };
    } catch (error) {
      return { // (4)
        ...base,
        status: "failed",
        output: "",
        turns: 0,
        toolCalls: 0,
        toolsUsed: [],
        toolFailures: 0,
        endedAtMs: Date.now(),
        error: (error as Error).message
      };
    }
  };
}
