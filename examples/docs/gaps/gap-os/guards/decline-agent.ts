// A decline that sticks, in an agent run. The operator declines the agent's file_write to
// notes.txt; the model tries the same bytes through a bash redirect in the same turn, and the call
// is refused before the operator is asked again. In the operator's next message the decline is
// lifted, the operator approves, and the write happens.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalSandbox,
  createDeclinedWriteLedger,
  liftDeclinedWritesForNewUserTurn,
  runAgent,
  tool,
  withDeclinedWriteEnforcement,
  type ToolApprovalHandler
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const root = mkdtempSync(join(tmpdir(), "omega-notes-"));
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  const ask = { risk: "high" as const, approval: { mode: "always" as const } }; // (1)
  const fileWrite = tool({
    name: "file_write",
    description: "Write text to a file in the workspace.",
    inputSchema: { path: "string", content: "string" },
    annotations: ask,
    execute: ({ path, content }: { path: string; content: string }) => {
      writeFileSync(join(root, path), content);
      return { written: path };
    }
  });
  const bash = tool({
    name: "bash",
    description: "Run a bash command line in the workspace.",
    inputSchema: { command: "string" },
    annotations: ask,
    execute: async ({ command }: { command: string }) => {
      const ran = await sandbox.run({ command: "bash", args: ["-c", command] });
      const { exitCode, stdout, stderr } = ran;
      return { exitCode, stdout, stderr };
    }
  });

  const answers = ["no", "yes"]; // (2)
  const operator: ToolApprovalHandler = (request) => {
    const answer = answers.shift() ?? "no";
    console.log(`  operator asked about ${request.toolName}: ${answer}`);
    return answer === "yes"
      ? { approved: true, reviewerId: "ana" }
      : { approved: false, reason: "Not now.", reviewerId: "ana" };
  };
  const declined: string[] = []; // (3)
  const approveTool = withDeclinedWriteEnforcement({
    ledger: createDeclinedWriteLedger(declined, root),
    root,
    inner: operator
  });
  const writer = {
    name: "Release writer",
    instructions: "Write what you are asked to into files. Respect every decline.",
    model,
    tools: [fileWrite, bash]
  };

  const turn = async (message: string) => {
    console.log(`operator: ${message}`);
    const result = await runAgent(writer, message, { approveTool });
    for (const call of result.toolResults) {
      console.log(`  ${call.name}: ${call.ok ? "ran" : "refused"}`);
    }
    console.log(`  agent: ${result.content}`);
    return result;
  };
  const notesFile = join(root, "notes.txt");
  const first = await turn("Save the release notes to notes.txt.");
  console.log(`  notes.txt exists: ${existsSync(notesFile)}`);
  liftDeclinedWritesForNewUserTurn(declined); // (4)
  const second = await turn("OK, write the release notes to notes.txt now.");
  const notes = existsSync(notesFile) ? readFileSync(notesFile, "utf8").trim() : "";
  console.log(`  notes.txt: ${notes}`);
  return { first, second, notes };
}

if (process.argv[1] === import.meta.filename) await main();
