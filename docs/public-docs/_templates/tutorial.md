# Build a calculator agent
<!-- page: type=tutorial status=ready -->

Build an agent that answers a question, then give it a tool so it computes instead of guessing.

## What you'll build

<!-- TEMPLATE: One paragraph, the final output, then the time (measured, not guessed), the level, and the pages it uses. Budget: 3,500 words. -->

<!-- learn -->
- How to run an agent with `runAgent`.
- How to give an agent a tool, and how the model uses it.
- How to check each step with no API key.
<!-- /learn -->

An agent that answers "What is 27 + 15?" by calling an `add` tool. At the end it prints:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/_templates/tutorial/checkpoint.ts 2 -->
```text
27 + 15 = 42.
```

Level: beginner. Uses: [Agents](../components/agents.md), [Tools](../components/tools.md).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.

Run it from your checkout: the steps live in `examples/docs/_templates/tutorial/`, and this command runs every checkpoint with no API key:

<!-- verified-by: examples/docs/_templates/tutorial/checkpoints.test.ts -->
```bash
pnpm docs:snippets --only _templates/tutorial
```

<!-- TEMPLATE: The tutorial's directory is also a template: its README says how to copy it out of the repository. -->

## 1. Ask the agent a question

An agent is instructions, a model and its tools. At this step it has no tools.

<!-- include: examples/docs/_templates/tutorial/01-first-agent.ts#L4-L18 -->
```ts
import { runAgent } from "@omega/sdk";

export async function main() {
  const helper = {
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  };
  const result = await runAgent(helper, "What is Omega?");
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

**Checkpoint.** The agent answers in one sentence:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/_templates/tutorial/checkpoint.ts 1 -->
```text
Omega is an open agent runtime.
```

## 2. Give the agent a tool

Add an `add` tool and list it in the agent's `tools`. With the tool in place, the model calls it instead of doing the sum itself.

<!-- include: examples/docs/_templates/tutorial/02-add-a-tool.ts#L4-L18 -->
```ts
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
```

**Checkpoint.** The answer comes from the tool's result:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/_templates/tutorial/checkpoint.ts 2 -->
```text
27 + 15 = 42.
```

## Run it on a real model

<!-- TEMPLATE: Tabs change the command and the key variable, never the agent code. A command that calls a paid vendor goes in a text fence after a caution, and names its key-gated live test (*.live.test.ts) in verified-by: the untested-code gate fails a command with no test. The loader resolves @omega/sdk, which the repository root does not link. -->

> [!CAUTION]
> These commands call the vendor's API and bill your account.

<!-- tabs sync=provider -->
<!-- tab: OpenAI -->
<!-- verified-by: examples/docs/_templates/tutorial/02-add-a-tool.live.test.ts -->
```text
OPENAI_API_KEY=... node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/_templates/tutorial/02-add-a-tool.ts
```
<!-- /tabs -->

## Challenges

<!-- TEMPLATE: Two or three challenges. Each solution is included from a tested file under examples/docs/tutorials/<slug>/challenges/. -->

1. Change the tool to subtract, and ask "What is 27 - 15?".

<details><summary>Solution</summary>

<!-- include: examples/docs/_templates/tutorial/challenges/01-subtract.ts#L4-L27 -->
```ts
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const subtract = tool({
    name: "subtract",
    description: "Subtract b from a.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ difference: a - b })
  });

  const result = await runAgent(
    {
      name: "Math",
      instructions: "Use the subtract tool.",
      model: "openai:gpt-4o-mini",
      tools: [subtract]
    },
    "What is 27 - 15?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

</details>

## What you learned

- `runAgent` runs one agent once and returns its answer in `result.content`.
- A tool's description and input schema tell the model when and how to call it.

## Next steps

<!-- cards -->
- [Tools](../components/tools.md): every option of a tool.
- [Approvals and human in the loop](../components/approvals-and-hitl.md): ask before a tool runs.
<!-- /cards -->
