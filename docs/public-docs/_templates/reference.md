# runAgent
<!-- page: type=reference status=ready -->

Run one agent once on one input and return its output.

<!-- TEMPLATE: SDK and core symbol pages are generated from the TypeScript declarations and their TSDoc; edit the TSDoc, not the page. This template shows the shape a generated symbol page has, for a hand-written reference page. Reference pages have no word budget, and may show path:line citations. -->

## runAgent

Function · SDK surface

Import: `import { runAgent } from "@omega/sdk"`

### Signature

```signature
runAgent(agentLike: OmegaAgent | DefineAgentOptions, input: OmegaRunValue, options?: RunAgentOptions): Promise<RunOutput>
```

### Parameters

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `agentLike` | `OmegaAgent` or `DefineAgentOptions` | required | The agent: a value from `agent()`, or the options to build one. |
| `input` | `OmegaRunValue` | required | What the user says to the agent. |
| `options` | `RunAgentOptions` | `{}` | Options for this run. |

### Returns

`Promise<RunOutput>`: the answer in `content`, with the run's tool results and usage.

### Throws

The provider's error when a model call fails, for example `Model provider openai:gpt-4o-mini failed: 401 …`. See [Model provider errors](../help/troubleshooting/model-provider-errors.md).

### Example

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

Defined in [`packages/core/src/framework.ts`](../../../packages/core/src/framework.ts). Used in [Agents](../components/agents.md).
