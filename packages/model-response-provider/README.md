# @omega/model-response-provider

A ready Omega model provider for endpoints that speak an OpenAI-style Responses API: it posts to `<baseUrl>/responses`. It wraps core's `StructuredResponsesProvider` in [`@omega/model-provider-adapter`](../model-provider-adapter/README.md), so the provider carries a descriptor for conformance kits and the `omega model` tooling.

It is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package. No cookbook uses it yet; for a Chat Completions endpoint, use [`@omega/model-chat-provider`](../model-chat-provider/README.md), which [cookbook 04](../../examples/cookbook/04-openai-compatible-endpoint/README.md) covers.

## What is in it

- `createOmegaResponseModelProvider(config)`: `baseUrl`, `model`, `id`, `apiKey` and the Responses options.
- `createOmegaResponseModelProviderFromEnv(options)`: the same, configured from the environment. It reads `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL`, `OMEGA_MODEL_PROVIDER_ID`, `OMEGA_MODEL_REASONING_EFFORT`, `OMEGA_MODEL_MAX_OUTPUT_TOKENS` and the API key in `OMEGA_MODEL_API_KEY` (or the variable named by `apiKeyEnv`). When the Omega variables are unset it also reads a few older variable names. It throws when it ends up with no base URL or no model.
- `runOmegaResponseModelProviderConformanceKit` and `createOmegaResponseModelProviderConformanceKitOptions`: the conformance kit. The module's default export is a kit function that the `omega-model-provider-kit` bin can run; it makes live calls when an API key is present.

## Read more

- [Models and providers](../../docs/public-docs/components/models-and-providers.md).
- [Environment variables: model endpoints](../../docs/public-docs/reference/env.md#model-endpoints).
