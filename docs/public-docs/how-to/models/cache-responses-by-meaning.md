# Cache responses by meaning
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm1/cache-responses-by-meaning/semantic-cache.ts evidence=ci-replay applies-to=sdk -->

Answer a reworded question from a stored response, so a model is called once for questions that mean the same.

**Pick a `scope`.** Use `"shared"` only when no answer is personal ([Pick a scope](#pick-a-scope)).

## When to use

- **Users ask the same thing in different words,** such as a support bot ([steps](#steps)).
- **The answer does not change between asks.** A question about today's date or a live balance is not a fit.

## When not to use

- **The question repeats word for word.** `withModelResponseCache` matches the exact request and has no false hits. Use it first, and this cache second.
- **A wrong answer is costly.** A similar question can have a different answer. Set a high threshold, or do not cache that agent.

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- An embedding model for real use. The steps run with a stand-in that needs no key.

## Steps

<!-- steps -->
### Choose how to embed a question

The cache embeds the text of the last user message and compares it by cosine similarity. A real embedder is a `MemoryEmbedder`. This one gives words that mean the same one dimension:

<!-- include: examples/docs/how-to/models/hm1/cache-responses-by-meaning/semantic-cache.ts#L13-L18 -->
```ts
// Step 1: a stand-in for an embedding model. Words that mean the same share one dimension.
const MEANING = ["reset change update", "password passcode", "refund money", "invoice bill"];
export const embedder = {
  embed: (text: string) => MEANING.map((words) => // (1)
    text.toLowerCase().split(/\W+/).filter((word) => words.split(" ").includes(word)).length)
};
```

<!-- annotations -->
1. The cache asks for a `"query"` embedding.

### Wrap the provider

<!-- include: examples/docs/how-to/models/hm1/cache-responses-by-meaning/semantic-cache.ts#L20-L30 -->
```ts
// Step 2: wrap the provider. The first question is answered by the model; a reworded one is not.
// Your server sets the signed-in user for each request it handles: currentUser.run(userId, handler).
export const currentUser = new AsyncLocalStorage<string>();
export function cachedSupport(model: ModelProvider) {
  return withSemanticResponseCache(model, new InMemorySemanticResponseCache({ maxEntries: 500 }), {
    embedder,
    namespace: "tenant-a", // (1)
    scope: () => currentUser.getStore() ?? "", // (3)
    threshold: 0.95 // (2)
  });
}
```

<!-- annotations -->
1. Required. Answers stored under one namespace are not returned for another: use one per tenant.
2. The lowest cosine similarity that counts as the same question. This is the default.
3. Required. Runs on every request and returns the signed-in user, so one user's answers are not returned to another. An empty string (no user) skips the cache.

### Ask in different words

<!-- include: examples/docs/how-to/models/hm1/cache-responses-by-meaning/semantic-cache.ts#L42-L55 -->
```ts
export async function main(model: ModelProvider) {
  const support = cachedSupport(model);
  return currentUser.run("user-1", async () => {
    const first = await support.generate(ask("How do I reset my password?"));
    const reworded = await support.generate(ask("how can i change my passcode"));
    const otherTools = await support.generate(ask("how do i reset my password", [
      { name: "lookup", description: "Look up an account.", inputSchema: { type: "object" } }
    ]));
    console.log(`first: ${first.content}`);
    console.log(`reworded: ${reworded.content}`);
    console.log(`other tools: ${otherTools.content}`);
    return { first, reworded, otherTools };
  });
}
```
<!-- /steps -->

## Check that it works

The script uses a stand-in model that numbers its answers. It prints the first answer, the same answer for the reworded question, a new answer when the tools change, and how many calls reached the model:

<!-- verified-by: examples/docs/how-to/models/hm1/cache-responses-by-meaning/semantic-cache.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/cache-responses-by-meaning/semantic-cache.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm1/cache-responses-by-meaning/semantic-cache.ts -->
```text
first: answer 1 from the model
reworded: answer 1 from the model
other tools: answer 2 from the model
model calls: 2
```

## Pick a scope

`scope` is required: a forgotten scope is a `TypeError`, not a silently shared cache. Pass a function that returns the end user (or conversation) of the request being handled, as in step 2, which reads it from `AsyncLocalStorage`. The function runs on every request: a value captured when the wrapper is built puts every user in one scope. It runs again before a hit is used or a response is stored, and a changed result skips the cache. Without a per-user scope, users who share a system prompt and history can receive each other's answers. A throwing function, or a result that is not a string of 1 to 256 characters, skips the cache.

`scope: "shared"` makes every user of the namespace share one cache, as for a public FAQ.

## Choose a threshold

The cosine similarity threshold (0 to 1) defaults to 0.95; lower values risk false hits across similar phrasing. Inspect scores via `onLookup` (`{ hit, score }`, without prompt text). LangChain's `score_threshold` is a distance (`0.05` here); Upstash's `min_proximity` matches directly. Hits below threshold miss, and non-serializable requests bypass the cache.

## Why a different tool set does not hit

The cache hashes namespace, scope, provider id and the request (omitting `signal` and blanking the last user message text), matching entries only within the same hash. Changing model, system prompt, tools, prior turns or temperature misses. Empty text, prompts above `maxPromptChars` (8000), or `shouldCache` returning false skip caching and embedding.

## Variations

- **Exact first, meaning second.** `withModelResponseCache(withSemanticResponseCache(model, semantic, options), exact)` answers a repeated request without an embedding call.
- **Tool calls.** A response with tool calls, a decline or a handoff is not stored unless `cacheToolCalls: true`.
- **Your own store.** `SemanticResponseCacheStore` has two methods, `search(partition, vector, { k, minScore })` and `add(partition, { id, vector, response })`. Back it with Redis or a vector database, and filter by `partition` on every search. A vector of another length is a non-match.
- **Failures.** If the embedder or the store fails, the provider is called and nothing is stored. `failOpen: false` rejects with `SemanticResponseCacheError` (`embed_failed` or `store_failed`) instead.
- **Privacy.** Stored responses stay in your store. Give each end user their own `scope`.

Two concurrent misses for the same question both call the model; they are not merged.

## If something goes wrong

- **Every question misses.** Print the scores with `onLookup`. A request that differs in its tools, system prompt or earlier turns does not hit, and a vector of another length does not match.
- **A hit gives the wrong answer.** Raise the threshold.
- [Model provider errors](../../help/troubleshooting/model-provider-errors.md): the embedding or chat provider rejects the call.

## Related

<!-- cards -->
- [Cap spend](cap-spend.md): stop a run at a dollar limit.
- [Retry failed model calls](retry-failed-model-calls.md): resend a failed call.
<!-- /cards -->
