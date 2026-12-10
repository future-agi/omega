// SubagentRunInput: timeoutMs, signal, onStdoutChunk and onStderrChunk. Stopping a worker, and
// reading what it prints while it runs.
import { rmSync } from "node:fs";
import { CommandSubagentRunner, createShellSubagentProfile } from "@omega/core";
import { node, workspace } from "../workspace.ts";

const HANG = "setInterval(() => {}, 1000)";
const CHATTY = "console.log('step 1'); console.error('warn: slow disk'); console.log('step 2')";

export async function main() {
  const { root, sandbox } = workspace();
  const runner = new CommandSubagentRunner();
  const hang = createShellSubagentProfile({ id: "stuck", ...node(HANG), timeoutMs: 60_000 });

  const wait = { task: "wait", profile: hang, sandbox };
  const timedOut = await runner.run({ ...wait, timeoutMs: 200 }); // (1)

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const cancelled = await runner.run({ ...wait, signal: controller.signal }); // (2)

  const out: string[] = [];
  const err: string[] = [];
  const streamed = await runner.run({
    task: "work",
    profile: createShellSubagentProfile({ id: "chatty", ...node(CHATTY) }),
    sandbox,
    onStdoutChunk: (chunk) => { out.push(chunk.trim()); }, // (3)
    onStderrChunk: (chunk) => { err.push(chunk.trim()); }
  });
  rmSync(root, { recursive: true, force: true });
  return {
    timedOut: { status: timedOut.status, timeoutMs: timedOut.timeoutMs },
    cancelled: cancelled.status,
    streamed: {
      status: streamed.status,
      stdout: out.join(" ").split(/\s*\n\s*/).join(" "),
      stderr: err.join(" ")
    }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
