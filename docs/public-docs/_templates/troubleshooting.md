# Model provider errors
<!-- page: type=troubleshooting status=ready -->

Errors a model provider returns, keyed by the exact message you see.

<!-- TEMPLATE: One ## per error, whose heading is the exact error text (its anchor is what an error links to). Each entry has What you see (the real message, re-run by CI), Why (at most three sentences), Fix (included code or a command) and Related. At most 150 words per entry. -->

## No API key for openai

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/_templates/troubleshooting/what-you-see.ts -->
```text
No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.
```

**Why.** OpenAI rejected the API key: it is missing, mistyped or revoked.

**Fix.** Set `OPENAI_API_KEY` to a current key. To recognise the error in code, check its `status`:

<!-- include: examples/docs/_templates/troubleshooting/model-provider-401.ts#L6-L19 -->
```ts
export async function main() {
  try {
    const result = await runAgent(
      { name: "Echo", instructions: "Reply briefly.", model: "openai:gpt-4o-mini", tools: [] },
      "Hello"
    );
    return result.content;
  } catch (error) {
    if ((error as { status?: number }).status === 401) {
      console.error("OpenAI rejected the API key. Check that OPENAI_API_KEY is set and current.");
    }
    throw error;
  }
}
```

**Related:** [Models and providers](../components/models-and-providers.md).
