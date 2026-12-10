# Tools
<!-- page: type=core-component status=ready -->

A tool is a function an agent's model may call: a name, a description, an input schema and the code that runs. Read this after [Agents](../components/agents.md).

<!-- TEMPLATE: The lead is one sentence of definition ("An X is ..."), then "Read this after" when the page has a prerequisite. The glance list below gives the import, the package, the evidence, the smallest command that runs the example, and the error family. -->

<!-- glance -->
- **Import:** `import { tool } from "@omega/sdk"`
- **Package:** `@omega/sdk`, re-exported from `@omega/core`
- **Evidence:** tested in CI against fixture responses
- **Run it:** `pnpm docs:snippets --only _templates/core-component`
- **Errors:** [Model provider errors](../help/troubleshooting/model-provider-errors.md)
<!-- /glance -->

## When to use

<!-- TEMPLATE: 3 to 6 bullets, right after the intro. Each names a concrete situation in bold and links the tested example, how-to or tutorial that shows it. The when-to-use gate checks the count, the links and the place. -->

- **The model needs data it cannot know.** A price, an order, today's weather: [Look up a price with a tool](how-to.md) calls a tool for it.
- **The model should act, not only answer.** A refund or a sent message is a tool; ask a person first with [approvals](../components/approvals-and-hitl.md).
- **Your code needs checked input.** The [smallest working example](#smallest-working-example) shows `inputSchema` checking the model's arguments before your code runs.

## When not to use

<!-- TEMPLATE: 2 to 5 bullets. Each names the situation and the better choice, linked. -->

- **The model only needs fixed text.** Put it in the instructions or the [context](../components/context-engineering.md); a tool call costs a model round trip.
- **You want data back in a fixed shape, not an action.** Use [structured output](../components/structured-output.md).

## Smallest working example

<!-- TEMPLATE: One included, tested file with its imports. Then its output, re-run by CI through an output script (examples/docs/_templates/core-component/output.ts), then 2 to 4 sentences on what happened. -->

<!-- include: examples/docs/_templates/core-component/smallest-example.ts#L5-L26 -->
```ts
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  const math = {
    name: "Math",
    instructions: "Use the add tool.",
    model: "openai:gpt-4o-mini",
    tools: [add]
  };
  const result = await runAgent(math, "What is 27 + 15?");
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/_templates/core-component/output.ts -->
```text
27 + 15 = 42.
```

The model asks for `add` with the two numbers, the runtime runs `execute` and sends the result back, and the model answers from it. `runAgent` builds the OpenAI provider from the `openai:` model id and reads `OPENAI_API_KEY`.

## Options

<!-- TEMPLATE: A real page uses a generated region for the options type and explains every field under it (contributing/writing-docs.md, "Fill an options table"). This template shows the hand-written form. -->

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | The name the model calls the tool by. |
| `description` | `string` | required | What the tool does, sent to the model. |
| `inputSchema` | JSON Schema or its shorthand | required | The arguments the tool takes. The runtime rejects a call that breaks it before `execute` runs. |
| `execute` | `(input) => output` | required | The code that runs, with the validated arguments. |

`name` and `description` are what the model reads when it decides to call the tool, so write the description for the model. `inputSchema` takes the shorthand `{ a: "number" }` or full JSON Schema.

## What the model sees

<!-- TEMPLATE: Required on components/agents, components/tools, components/structured-output, memory/in-agents and memory/context-packs. A model-view script prints the requests the replay recorded (examples/docs/_templates/core-component/model-view.ts). -->

<!-- model-view -->
<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/_templates/core-component/model-view.ts -->
```text
request 1: gpt-4o-mini
system: Use the add tool.
tools: add
user: What is 27 + 15?

request 2: gpt-4o-mini
system: Use the add tool.
tools: add
user: What is 27 + 15?
tool result call_01: {"sum":42}
```

## Offer only the tools an agent needs

<!-- TEMPLATE: One section per capability, each with a short included example and at most 150 words. -->

An agent is offered exactly the tools in its `tools` list, and `tools: []` offers none.

<!-- include: examples/docs/_templates/options/define-agent-options/tools.ts#L14-L24 -->
```ts
  // tools: [add] offers the agent exactly the tools listed.
  const withTools = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: "openai:gpt-4o-mini", tools: [add] },
    "What is 27 + 15?"
  );

  // tools: [] offers the agent no tools at all.
  const withoutTools = await runAgent(
    { name: "Greeter", instructions: "Answer briefly.", model: "openai:gpt-4o-mini", tools: [] },
    "Say hello."
  );
```

## How it behaves under failure

<!-- TEMPLATE: What throws, what becomes a failed tool result the model sees, and what is retried, with links to the error reference. -->

A call whose arguments break `inputSchema` does not run. The model receives a failed tool result that says what was wrong, and can call the tool again.

## Limits

> [!WARNING]
> **Limits.**
> - Input validation checks a subset of JSON Schema. See [Known issues](../help/known-issues.md#schema-validation-checks-a-subset-of-json-schema).

## Related

<!-- cards -->
- [Look up a price with a tool](how-to.md): the how-to template.
- [Cookbook 02](../../../examples/cookbook/02-tool-calling-agent/README.md): a tool-calling agent.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Approvals and human in the loop](../components/approvals-and-hitl.md): ask before a tool runs.
- [Sandbox](../components/sandbox.md): limit what a tool can reach.
<!-- /cards -->
