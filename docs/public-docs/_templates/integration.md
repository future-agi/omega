# Anthropic
<!-- page: type=integration status=ready evidence=ci-replay -->

Run agents on Anthropic's Claude models through the Messages API.

<!-- TEMPLATE: The badge row comes from the metadata: evidence (required on integration pages) and requires=hosted when set. Budget: 1,200 words. A page with evidence=none shows no code at all. -->

## When to use

<!-- TEMPLATE: 3 to 6 bullets, right after the intro. Each names a concrete situation in bold and links the tested example, tutorial or recipe that shows it. The when-to-use gate checks the count, the links and the place. -->

- **Your agent should call your tools on Claude.** The [minimal example](#minimal-example) runs one tool call, tested against recorded Anthropic responses.
- **Your team already has an Anthropic account.** One `ANTHROPIC_API_KEY` serves every agent; [Models and providers](../components/models-and-providers.md) shows how the model id picks the provider.
- **You want to compare Claude with another vendor.** Change only the model id; [Run the cookbook on your provider](../how-to/models/run-the-cookbook-on-your-provider.md) runs the same recipe on each.

## When not to use

<!-- TEMPLATE: 2 to 5 bullets. Each names the situation and the better choice, linked. -->

- **You need to run with no key and no bill.** Run a local model with [Ollama](../integrations/models/ollama.md).
- **Your data must stay in your Google Cloud project.** Use [Vertex AI](../integrations/models/vertex-ai.md).

## At a glance

<!-- TEMPLATE: A matrix cell is "yes" only when a test asserts it. -->

<!-- table: matrix -->
| Capability | Supported |
| --- | --- |
| Tool calls | yes |

- **Model id:** `anthropic:<model>`, for example `anthropic:claude-sonnet-4-6`.
- **Key:** `ANTHROPIC_API_KEY`.

## Set up

<!-- steps -->
### Get a key

Create an API key in the Anthropic console.

### Set the key

<!-- TEMPLATE: A command that needs a vendor key names the key-gated live test that runs it, in verified-by. The untested-code gate fails a command block with no test. -->

<!-- verified-by: examples/docs/_templates/integration/anthropic.live.test.ts -->
```text
export ANTHROPIC_API_KEY="<your Anthropic API key>"
```
<!-- /steps -->

## Minimal example

<!-- include: examples/docs/_templates/integration/anthropic.ts#L4-L27 -->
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
    {
      name: "Math",
      instructions: "Use the add tool.",
      model: "anthropic:claude-sonnet-4-6",
      tools: [add]
    },
    "What is 27 + 15?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

> [!NOTE]
> Tested in CI against fixture responses; CI does not call this vendor.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `model` | `string` | required | `anthropic:` followed by an Anthropic model name. |

`model` picks both the vendor and the model: the `anthropic:` prefix builds the Anthropic provider, which reads `ANTHROPIC_API_KEY`.

## Limits

> [!WARNING]
> **Limits.**
> - Thinking streams as `model.stream.reasoning` events; redacted thinking blocks are not streamed in any mode.

## Related

<!-- cards -->
- [Models and providers](../components/models-and-providers.md): how a model id picks a provider.
- [Model provider errors](../help/troubleshooting/model-provider-errors.md): a rejected key or an unknown model.
<!-- /cards -->
