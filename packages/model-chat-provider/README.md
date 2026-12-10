# @omega/model-chat-provider

A ready Omega model provider for any OpenAI-compatible Chat Completions endpoint (vLLM, LM Studio, Ollama's `/v1`, a gateway, or a hosted API). It wraps core's `ChatCompletionsCompatibleProvider` (the class behind `chatCompletionsModel`) in [`@omega/model-provider-adapter`](../model-provider-adapter/README.md), so the provider carries a descriptor (provider kind, model, credential reference) for conformance kits and the `omega model` tooling.

It is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package.

## What is in it

- `createOmegaChatModelProvider(config)`: `baseUrl` is the server's OpenAI-style root (it usually ends in `/v1`), plus `model`, `id` and the other Chat Completions options, which all reach the request.
- `createOmegaChatModelProviderFromEnv(options)`: the same, configured from `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL`, `OMEGA_MODEL_PROVIDER_ID` and the API key in `OMEGA_MODEL_API_KEY` (or the variable named by `apiKeyEnv`). When the Omega variables are unset it also reads a few older variable names. It throws when it ends up with no base URL or no model. See [environment variables](../../docs/public-docs/reference/env.md#model-endpoints).
- `runOmegaChatModelProviderConformanceKit` and `createOmegaChatModelProviderConformanceKitOptions`: the conformance kit. The module's default export is a kit function that the `omega-model-provider-kit` bin can run.

## Example

From [cookbook 04](../../examples/cookbook/04-openai-compatible-endpoint/README.md), which runs without an API key against a scripted OpenAI-compatible server on `127.0.0.1`:

<!-- include: examples/cookbook/04-openai-compatible-endpoint/index.mjs#L86-L99 -->
```js
// 6. The same endpoint through the @omega/model-chat-provider package. It wraps the same core provider
//    and adds a descriptor (provider kind, model, credential reference) for conformance kits and
//    `omega model` tooling. Every chatCompletionsModel option reaches the request, including
//    a per-request `token()` for rotating credentials and `streamOptions: null` for strict servers.
export function packagedEndpointModel({ baseUrl, model, token }) {
  return createOmegaChatModelProvider({
    id: "my-endpoint",
    baseUrl,
    model,
    token,
    credentialRef: "MY_ENDPOINT_TOKEN",
    streamOptions: null
  });
}
```

An agent then names the provider by its `id` (`model: "my-endpoint"`).

## Read more

- [Models and providers](../../docs/public-docs/components/models-and-providers.md).
- [Environment variables](../../docs/public-docs/reference/env.md#model-endpoints).
