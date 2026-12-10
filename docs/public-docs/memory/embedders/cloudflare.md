# Cloudflare Workers AI embedder
<!-- page: type=integration status=ready evidence=ci vendor=cloudflare package=@omega/core import=@omega/core -->

`createCloudflareEmbedder` turns text into vectors for a memory store's semantic recall. Read [Embeddings](../embeddings.md) first for the interface it implements.

## At a glance

- **Import:** `import { createCloudflareEmbedder } from "@omega/core"`
- **Package:** `@omega/core`
- **Key:** `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
- **Evidence:** request shape tested in CI against a stand-in `fetch`; the live call is key-pending (not run: no key)
- **Run it:** `node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/embedders/cloudflare.ts`

## When to use

- **Your stack already runs on Cloudflare.** Workers AI bills to the account that owns the token; see [Example](#minimal-example).
- **Open models** such as `@cf/baai/bge-base-en-v1.5` (768 numbers); see [What it sends](#what-it-sends).
- **A choice of vector length.** `bge-small` gives 384 numbers and `bge-large` 1,024; see [Limits](#limits).

## When not to use

- **You need a vendor-documented batch limit.** Cloudflare states none ([Limits](#limits)).
- **Text must stay on your machine.** Use [Ollama](openai-compatible.md).

## Set up

Create an API token with Workers AI access and find your account id, then export them: `export CLOUDFLARE_API_TOKEN="<token>" CLOUDFLARE_ACCOUNT_ID="<account id>"`.

## Minimal example

<!-- include: examples/docs/memory/embedders/cloudflare.ts#L1-L33 -->
```ts
import { createCloudflareEmbedder } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";
import { conceptVector } from "../embeddings/embeddings-stand-in.ts";
import { describeCall, standInFetch } from "./stand-in.ts";

export async function main(live = false) {
  const standIn = standInFetch((url, body) => ({ success: true, errors: [], result: { shape: [1, 768], data: (body.text as string[]).map((text) => conceptVector(text, 768)) } })); // (1)
  const embedder = createCloudflareEmbedder({
    apiToken: live ? (process.env.CLOUDFLARE_API_TOKEN ?? "placeholder-token") : "placeholder-token",
    accountId: live ? (process.env.CLOUDFLARE_ACCOUNT_ID ?? "placeholder-account") : "placeholder-account", // (2)
    ...(live ? {} : { fetch: standIn.fetch }) // (3)
  });
  const store = new InMemoryMemoryStore({ embedder });

  const acme = { scope: "org" as const, orgId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, content: "Quarterly revenue was 2.3M USD, up 15%." });
  await store.put({ ...acme, content: "Customer churn dropped to 4.2% in Q3." });
  await store.put({ ...acme, content: "The office moves to a new floor in May." });

  const results = await store.search({
    text: "How is the business performing?",
    scopes: ["org"],
    orgId: "acme",
    retrieval: { mode: "hybrid" },
    limit: 2
  });
  console.log(embedder.id);
  for (const result of results) console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  for (const call of standIn.calls.slice(0, 2)) console.log(describeCall(call));
  return { embedderId: embedder.id, results, calls: standIn.calls };
}

if (process.argv[1] === import.meta.filename) await main(process.argv.includes("--live"));
```

<!-- annotations -->
1. Stand-in answering like Workers AI: `result.data` holds the vectors.
2. The account id is part of the URL, with the model name after `/ai/run/`.
3. `fetch` is replaced here so no key or network is needed. Drop it (or run with `--live`) to call Cloudflare.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/embedders/cloudflare.ts -->
```text
cloudflare-embedder:@cf/baai/bge-base-en-v1.5@768
121.10  Quarterly revenue was 2.3M USD, up 15%.
121.10  Customer churn dropped to 4.2% in Q3.
POST https://api.cloudflare.com/client/v4/accounts/placeholder-account/ai/run/@cf/baai/bge-base-en-v1.5
  auth Bearer, 1 texts, fields {}
POST https://api.cloudflare.com/client/v4/accounts/placeholder-account/ai/run/@cf/baai/bge-base-en-v1.5
  auth Bearer, 3 texts, fields {}
```

The scores come from the stand-in's vectors, not from the vendor's model; what the run shows is the id the store keys vectors by and the request each side of retrieval sends (the URL and the auth scheme, not the credential). The ranking is asserted, with those requests, by `examples/docs/memory/embedders/embedders.test.ts`.

> [!CAUTION]
> With a real key (`--live`) the example sends your text to the vendor and bills your account.

## What it sends

| | |
| --- | --- |
| URL | `POST https://api.cloudflare.com/client/v4/accounts/<account id>/ai/run/<model>` |
| Auth | `Authorization: Bearer $CLOUDFLARE_API_TOKEN` |
| Body | `{ text: [...] }`; the answer is `result.data`, one vector per text |
| Batching | 50 texts per request by default (`maxBatch`) |
| Length | 768 for `@cf/baai/bge-base-en-v1.5`, 1,024 for `bge-large-en-v1.5`, 384 for `bge-small-en-v1.5` (each from its Cloudflare model page); pass `dimensions` for any other |
| Failure | `success: false` or an HTTP error gives lexical vectors of the same length marked `degraded` |

## Options

Every option, with its default, is a doc comment on the options type in `packages/core/src/cloudflare-embedder.ts`. The ones every HTTP embedder shares (`model`, `baseUrl`, `dimensions`, `maxBatch`, `timeoutMs`, `fetch`, `onFallback`) work as on the other embedders in [Embeddings](../embeddings.md#options).

## Tested how

- **Keyless:** `packages/core/src/cloudflare-embedder.test.ts` runs the embedder against a fake server and checks the URL, the auth header, the body, batching, `dimensions` and the error paths.
- **Live:** `packages/core/src/hosted-embedders.live.test.ts` calls the real service with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` set and `OMEGA_LIVE_HOSTED_EMBEDDINGS=1`. **Key-pending: not run, no key was available.** It skips by name without them.

## Limits

> [!WARNING]
> **Limits.**
> - A failed request does not stop the search: those texts get lexical vectors of the same length, marked `degraded`.
> - An empty text gets the zero vector without being sent.
> - A vector of another length than the embedder's counts as a failed request, so a store does not hold two lengths.
> - The live call to Cloudflare is key-pending: no key was available, so only the request shape is tested, not the vendor's real answers.

<details><summary>Source</summary>

The embedder: `packages/core/src/cloudflare-embedder.ts`. The vendor's documentation the URL, auth and fields were taken from: https://developers.cloudflare.com/api/resources/ai/methods/run/ and https://developers.cloudflare.com/workers-ai/models/bge-base-en-v1.5/.

</details>

## Related

- [Embeddings](../embeddings.md): the interface, batching, degraded vectors.
- [Choose an embedder](../embeddings.md#choose-an-embedder).
- [Memory stores](../stores.md): where the vectors are kept.
