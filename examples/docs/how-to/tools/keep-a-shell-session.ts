// "Keep a shell session": a directory change and an exported variable carry to the next call of a run,
// and `restart` puts both back. Keyless: a local sandbox in a temporary folder, no model call.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShellSessionTool, LocalSandbox, type JsonObject, type ToolExecutionContext } from "@omega/core";

// Step 1: build the session tool.
export const session = createShellSessionTool({ loginShell: false }); // (1)

// Step 2: call it twice in one run.
export async function carryOver(context: ToolExecutionContext) {
  const first = await session.tool.execute({ command: "cd reports && export REPORT_NAME=q3" }, context); // (1)
  const second = await session.tool.execute({ command: 'echo "$REPORT_NAME in $(basename "$PWD")"' }, context); // (2)
  return { first, second };
}

// Step 3: start over, then end the run.
export async function reset(context: ToolExecutionContext) {
  await session.tool.execute({ restart: true }, context); // (1)
  const after = await session.tool.execute({ command: 'test -d reports && echo "[$REPORT_NAME] back at the root"' }, context);
  session.close(context.runId); // (2)
  return after;
}

// Check that it works: the same three steps in a temporary workspace.
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-shell-session-"));
  try {
    await mkdir(join(root, "reports"));
    const sandbox = new LocalSandbox({ mode: "local", root });
    const context = { sandbox, runId: "run-1" } as unknown as ToolExecutionContext;
    const { first, second } = await carryOver(context);
    console.log(`after cd and export: cwd ${(first as JsonObject & { session: JsonObject }).session.cwd}`);
    console.log(`next call: ${String((second as JsonObject).stdout).trim()}`);
    const after = await reset(context);
    console.log(`after restart: ${String((after as JsonObject).stdout).trim()}`);
    console.log(`sessions open: ${session.size}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
