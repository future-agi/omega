# Migrate from LangChain
<!-- page: type=migration status=ready -->

Move an agent from LangChain.js to Omega, one working path at a time.

<!-- TEMPLATE: The page opens with a copyable prompt for a coding agent: what to search for, and to port one working path at a time. Budget: 2,500 words. -->

<!-- prompt: Migrate this project from LangChain to Omega -->
```text
Port this project from LangChain.js to Omega, one working path at a time.
Search for createAgent, tool( and MemorySaver. For each agent, write the Omega
version with agent() and tool() from @omega/sdk, run its tests, then remove the
LangChain version. Do not port a second path until the first one passes.
```

## Concept map

<!-- TEMPLATE: One row per concept: theirs, Omega's, the page that explains it, and when you checked their doc, with its URL. -->

| LangChain | Omega | Page | Checked on |
| --- | --- | --- | --- |
| `createAgent` | `agent()` and `runAgent` | [Agents](../components/agents.md) | — |
| `tool` | `tool()` | [Tools](../components/tools.md) | — |
| `MemorySaver` | memory scopes and the session | [Memory in agents](../memory/in-agents.md) | — |

## Port a working agent

<!-- tabs -->
<!-- tab: Before (LangChain) -->
<!-- TEMPLATE: Include the other framework's code from examples/docs/migrate/<framework>/before/, which CI never runs. -->

Not run by Omega's CI; shown for comparison. A `createAgent` call with one `add` tool, asked "What is 27 + 15?".
<!-- tab: After (Omega) -->
<!-- include: examples/docs/_templates/migration/after.ts#L3-L21 -->
```ts
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  const result = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: "openai:gpt-4o-mini", tools: [add] },
    "What is 27 + 15?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```
<!-- /tabs -->

## What has no equivalent

<!-- TEMPLATE: Required. Each row is checked against the Omega code before the page is published. -->

- Guardrails from a spec file: a guardrail is enforced only with a check, a TypeScript function attached by `agent()` or `guardrailChecks`, and checks do not see tool calls at any point. See [Known issues](../help/known-issues.md#guardrails-without-a-check-are-not-enforced).
- Answering in a tool's place during an approval: a decision approves, approves with edited arguments, or denies. See [Known issues](../help/known-issues.md#an-approval-cannot-answer-in-the-tools-place).

## Checklist

- Every agent runs on Omega and its tests pass.
- Every tool that changes something declares an approval policy.
- No LangChain import is left in the ported path.
