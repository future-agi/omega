# Call tools from code
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht2/call-tools-from-code.ts applies-to=sdk -->

Let a model answer with JavaScript that calls your tools as functions, run in a sandbox, when a task needs many tool calls with logic between them. If an inner tool is unavailable, [inspect the refusal](#if-something-goes-wrong).

## When to use

- **The model would make many small tool calls in a row**, such as loops, filters and sums over results. One piece of code makes them in one turn.
- **You want each inner call checked** like a call from the model: approval, authorizer, input schema and timeout.

`createCodeActTool`, `codeActAgent` and `codeActInstructions` are exported from `@omega/core`.

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root, and `node` on the machine's `PATH`.
- Read [Run commands in a sandbox](run-commands-in-a-sandbox.md): the code runs in a `LocalSandbox` or `DockerSandbox`, and the sandbox must be built with `inheritEnv: false`.

## Steps

<!-- steps -->
### Define the tools

The code calls each tool as `await tools.<name>(args)`. A tool keeps its own approval policy:

<!-- include: examples/docs/how-to/tools/ht2/call-tools-from-code.ts#L6-L13 -->
```ts
// Step 1: define the tools the code can call.
export const addTool: ToolDefinition = {
  name: "add",
  description: "Add two numbers.",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"], additionalProperties: false },
  annotations: { risk: "low", approval: { mode: "never", reason: "Pure arithmetic." } }, // (1)
  execute: (input: JsonObject) => (input.a as number) + (input.b as number)
};
```

<!-- annotations -->
1. This tool does not ask (`mode: "never"`). A tool with `approval: { mode: "always" }` asks the approval handler each time the code calls it.

### Build the sandbox

<!-- include: examples/docs/how-to/tools/ht2/call-tools-from-code.ts#L15-L18 -->
```ts
// Step 2: build the sandbox the code runs in.
export function workspaceSandbox(workspace: string) {
  return new LocalSandbox({ mode: "local", root: workspace, inheritEnv: false, commandAllowlist: ["node"] }); // (1)
}
```

<!-- annotations -->
1. The code runs as `node`, with no environment variables from your process.

### Approve the code tool

The code tool asks for approval on every call:

<!-- include: examples/docs/how-to/tools/ht2/call-tools-from-code.ts#L20-L24 -->
```ts
// Step 3: make the agent and run it.
export const logApproval: ToolApprovalHandler = (request) => {
  console.log(`approve ${request.toolName}`); // (1)
  return { approved: true, reviewerId: "log" };
};
```

<!-- annotations -->
1. The handler sees `code_act` first, then any inner tool whose own policy asks.

### Run the agent

<!-- include: examples/docs/how-to/tools/ht2/call-tools-from-code.ts#L26-L35 -->
```ts
export async function main(workspace: string, providers?: ModelProvider[]) {
  const agent = codeActAgent({ model: "stand-in", tools: [addTool], maxToolCalls: 10 }); // (1)
  const result = await runAgent(agent, "What is 1 + 2, plus 10?", {
    ...(providers === undefined ? {} : { providers }),
    sandboxFactory: () => workspaceSandbox(workspace),
    approveTool: logApproval // (2)
  });
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. The agent's only tool is `code_act`. Its instructions list every tool with its description and input schema.
2. Pass `sandboxFactory` or `sandbox`. With neither, the call fails with `no_sandbox`.
<!-- /steps -->

<details><summary>Source</summary>

The code tool is annotated destructive, high risk and `always` unless `approval` is set (`packages/core/src/code-act.ts:271-279`). Each inner call goes through `runNestedToolCall` (`packages/core/src/code-act.ts:246`), and a sandbox of mode `none` throws `no_sandbox` before anything is written (`packages/core/src/code-act.ts:284`). The code runs as `node --disallow-code-generation-from-strings` (`packages/core/src/code-act.ts:315`).

</details>

## How the code runs

Sandbox commands cannot call back to the host while they run. The code runs in rounds instead: the first call with no recorded answer and any other calls made in the same tick (`Promise.all`) go to the host. The host checks each call and records its outcome, then runs the code again from the top. A recorded call resolves or rejects from the record instead of calling the tool again.

Keep side effects inside tools. CodeAct replay does not re-execute a recorded call, and a refused call does not execute at all. Plain code runs again each round, so printing and computing happen again. A different call order on replay fails with `replay_mismatch`.

<details><summary>Source</summary>

The first unrecorded call schedules one `setImmediate` that prints the batch (`packages/core/src/code-act.ts:202`). The host runs each call in order and appends the outcome (`packages/core/src/code-act.ts:352`).

</details>

## Check that it works

The check replays a model that writes code calling `add` twice, then answers from the result:

<!-- verified-by: examples/docs/how-to/tools/ht2/call-tools-from-code.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/call-tools-from-code-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/call-tools-from-code-output.ts -->
```text
approve code_act
answer: The total is 13.
code printed: sum 3, total 13
tool calls: 2, rounds: 3
```

The handler approved the code tool once. `add` ran twice, in three rounds: one for each call and one to finish.

> [!WARNING]
> **Limits.**
> - The code runs in your sandbox as your user. `inheritEnv: false` keeps your environment out, but a `LocalSandbox` does not confine reads.
> - A run is limited by `maxToolCalls` (25), `timeoutMs` per round (30,000), `maxCodeChars` (20,000) and `maxOutputChars` (8,000, each of stdout and stderr).
> - Code that throws comes back as `{ ok: false, exitCode, stderr }`, not as an error, so the model can fix it.

## If something goes wrong

- `CodeAct: needs a sandbox to run code`: the call has no sandbox, or its mode is `none`. Pass `sandboxFactory` to `runAgent`.
- `CodeAct: the code made more tool calls than maxToolCalls allows`: raise `maxToolCalls` (up to 200) or have the model batch work with `Promise.all`.
- `CodeAct: a re-run made different tool calls`: the code chose a call from a clock, a random number or another source that changes between rounds. Move that choice into a tool.
- `tool failed: tool withdrawn`: the inner JavaScript call rejects with this message. This is a nested tool refusal: the run skipped the inner tool before approval or execution. Use the outer CodeAct call ID to [find the refused nested call](../../help/troubleshooting/tools-and-mcp.md#find-a-refused-nested-call), then check the tool's availability or MCP connection.
- Every call fails with `Tool approval is required, but no approval handler is configured.`: pass `approveTool` ([Require approval](require-approval.md)).

## Related

<!-- cards -->
- [Run commands in a sandbox](run-commands-in-a-sandbox.md): build the sandbox the code runs in.
- [Require approval](require-approval.md): the gate the code tool and each inner tool go through.
- [Run read-only tools in parallel](run-read-only-tools-in-parallel.md): another way to make many calls in one turn.
<!-- /cards -->
