// ManagedSandboxPolicy: the sandbox kind must match the provider the host bound to the task, and
// the command limits and host variables go to that provider with every command a tool runs.
import { createProviderFromModel, tool } from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedSandboxPolicy,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

type NewContext = (sandboxPolicy: ManagedSandboxPolicy) => Promise<ManagedTaskExecutionContext>;

export async function main(newContext: NewContext) {
  const runTests = tool({
    name: "run_tests",
    description: "Run the test suite in the workspace.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async (_input, context) => {
      const result = await context.sandbox.run({ command: "npm", args: ["test"] }); // (1)
      return { exitCode: result.exitCode, timedOut: result.timedOut };
    }
  });
  const drive = async (sandboxPolicy: ManagedSandboxPolicy) => {
    const executor = createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: () => [runTests]
    });
    try {
      return (await executor.executeTask(await newContext(sandboxPolicy))).kind;
    } catch (error) {
      return `refused: ${(error as { code?: string }).code}`;
    }
  };

  return {
    local: await drive({
      kind: "local", // (2)
      envPassthrough: ["CI"],
      defaultTimeoutMs: 120_000,
      maxOutputBytes: 65_536
    }),
    container: await drive({ kind: "container" }) // (3)
  };
}
