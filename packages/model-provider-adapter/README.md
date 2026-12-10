# @omega/model-provider-adapter

Wrap any model client as an Omega `ModelProvider`, and prove it works with a conformance kit. You write `generate` (and optionally `stream`) against your service; the adapter adds the descriptor fields (provider kind, model, credential reference, package, adapter family) that conformance evidence and the `omega model` tooling read, and passes through the declarations a spend budget checks (`honorsMaxOutputTokens`, `hardBudget`, `billing`).

It is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package.

## What is in it

- `createOmegaModelProviderAdapter(config)`: the adapter.
- `runOmegaModelProviderConformanceKit(options)` and `createOmegaModelProviderConformanceKitOptions(options)`: the conformance kit, which produces a report, release evidence and a proof receipt.
- The `omega-model-provider-kit` bin: runs the kit that a module you name exports.

Two ready providers are built on it: [`@omega/model-chat-provider`](../model-chat-provider/README.md) (Chat Completions) and [`@omega/model-response-provider`](../model-response-provider/README.md) (Responses).

## Example

From [cookbook 11](../../examples/cookbook/11-byo-provider-adapter/README.md), which runs without an API key against a local stand-in service: an adapter for an in-house `/generate` endpoint. Make the budget declarations only when they are true of your service.

<!-- include: examples/cookbook/11-byo-provider-adapter/index.mjs#L70-L106 -->
```js
// 3. The adapter. `generate` does the HTTP call; the rest describes the provider. `id` is what agents
//    name as their `model`. The descriptor fields (providerKind ... adapterFamily) land in the
//    conformance evidence. honorsMaxOutputTokens, hardBudget and billing are promises a hard spend
//    budget checks before every call: make them only when they are true of your service.
export const WIRE_FRAMING_TOKENS = 256; // the service's own prompt-template overhead, as an upper bound

export function createInHouseProvider({ baseUrl, apiKey, model = "support-7b", fetch: fetchImpl = globalThis.fetch }) {
  if (!baseUrl) throw new Error("createInHouseProvider: pass baseUrl, your service's /v1 URL.");
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/generate`;
  return createOmegaModelProviderAdapter({
    id: `inhouse:${model}`,
    supports: ["text"],
    providerKind: "inhouse-generate",
    providerModel: model,
    credentialRef: "INHOUSE_API_KEY",
    packageId: "@example/omega-inhouse-provider",
    adapterFamily: "inhouse-generate",
    honorsMaxOutputTokens: true, // toWireRequest always sends max_new_tokens, and the service enforces it
    hardBudget: {
      estimateInputTokens: (request) => estimateSerializedInputTokensUpperBound(toWireRequest(request, model), WIRE_FRAMING_TOKENS)
    },
    billing: "paid",
    async generate({ request }) {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(toWireRequest(request, model)),
        signal: request.signal
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(`In-house service returned HTTP ${response.status}: ${body.error?.message ?? "no error message"}`);
      }
      return fromWireResponse(body);
    }
  });
}
```

## Read more

- [Models and providers](../../docs/public-docs/components/models-and-providers.md).
- [CLI reference: `omega model`](../../docs/public-docs/reference/cli.md#omega-model), including `omega model conformance`.
