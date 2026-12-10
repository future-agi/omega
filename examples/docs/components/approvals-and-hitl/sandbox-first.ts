// Ask the sandbox before a person: the handler lets the sandbox refuse what its policy forbids,
// runs what the sandbox could check in full, and asks a person only about what it could not.
import {
  LocalSandbox,
  runAgent,
  tool,
  type ToolApprovalHandler,
  type ToolApprovalRequest
} from "@omega/core";

export const runShell = tool({
  name: "run_shell",
  description: "Run a bash command line in the project directory.",
  inputSchema: { line: "string" },
  annotations: { risk: "high", approval: { mode: "always" } },
  execute: async ({ line }: { line: string }, context) => {
    const { exitCode, stdout } = await context.sandbox.run({ command: "bash", args: ["-c", line] });
    return { exitCode, stdout };
  }
});

export type AskPerson = (request: ToolApprovalRequest, why: string[]) => Promise<boolean>;

export function sandboxFirst(sandbox: LocalSandbox, askPerson: AskPerson): ToolApprovalHandler {
  return async (request) => {
    const line = String(request.arguments.line);
    const inspection = await sandbox.inspectCommand({ command: "bash", args: ["-c", line] }); // (1)
    if (inspection.refusal !== undefined) {
      const metadata = { posture: "sandbox-policy" }; // (2)
      return { approved: false, reason: inspection.refusal, metadata };
    }
    if (inspection.unresolved.length === 0) {
      return { approved: true, reason: "The sandbox checked the whole line." }; // (3)
    }
    const why = inspection.unresolved.map((item) => item.detail);
    const approved = await askPerson(request, why); // (4)
    if (approved) return { approved: true, reviewerId: "operator" };
    const declined = { declineCause: "denied" };
    return { approved: false, reason: "The operator declined.", metadata: declined };
  };
}

export async function main(root: string, askPerson: AskPerson) {
  const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["curl", "wget"] });
  return runAgent(
    {
      name: "Shell helper",
      instructions: "Run the commands you are asked to.",
      model: "openai:gpt-4o-mini",
      tools: [runShell]
    },
    "Say hello, fetch the status page, then run the saved command.",
    { sandboxFactory: () => sandbox, approveTool: sandboxFirst(sandbox, askPerson) } // (5)
  );
}

if (process.argv[1] === import.meta.filename) await main(process.cwd(), async () => false);
