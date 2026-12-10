# Moderate inputs and outputs
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/moderate-inputs-and-outputs.ts applies-to=sdk -->

Check the user's message, the model's answers and tool results with a moderation model, and replace, refuse or flag what it flags.

## When to use

- **Users type free text** and a flagged message must not reach the model ([steps](#steps)).
- **Answers or tool results can carry harmful text** that you want replaced before the run goes on ([Stages and actions](#stages-and-actions)).
- **The check belongs in the guardrail pipeline** with a refusal as the verdict ([Variations](#variations)).

## When not to use

- **You need to find secrets or personal data.** Use [PII redaction middleware](../../components/middleware-and-wrappers.md) or the built-in guardrail checks.
- **You need to retract text already streamed to a user.** Moderation of a response runs after the model answers; see [Limits](#limits).
- **A person should decide each flagged case** ([Require approval](require-approval.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A key that may call OpenAI's moderation endpoint, or any server that answers `POST /moderations` in the same format. For a deployment with no such endpoint, `modelModerationClient` asks a model to judge each text instead.

## Steps

<!-- steps -->
### Make a moderation client

`openAIModerationClient` posts the texts to `<baseUrl>/moderations` and maps each result by order:

<!-- include: examples/docs/how-to/tools/moderate-inputs-and-outputs.ts#L20-L25 -->
```ts
// Step 1: a moderation client. This one calls OpenAI's moderation endpoint with your key.
export function makeClient(env: Record<string, string | undefined>, fetchImpl?: typeof fetch): ModerationClient {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Set OPENAI_API_KEY (a key that may call the moderation endpoint).");
  return openAIModerationClient({ apiKey, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) }); // (1)
}
```

<!-- annotations -->
1. `fetch` is for tests. The default model is `omni-moderation-latest`, and a call that takes longer than `timeoutMs` (30 seconds) fails with code `timeout`.

### Add the middleware to the run

`moderationMiddleware` checks all three stages unless you turn one off. Pass it as `middleware`:

<!-- include: examples/docs/how-to/tools/moderate-inputs-and-outputs.ts#L27-L47 -->
```ts
// Step 2: the middleware. Flagged text is replaced, and each flag is reported.
export async function main(env: Record<string, string | undefined> = process.env, fetchImpl?: typeof fetch, question = "Where is order 7?") {
  const flagged: string[] = [];
  const moderation = moderationMiddleware({
    client: makeClient(env, fetchImpl),
    onFlagged: (event) => flagged.push(`${event.stage}: ${event.categories.join(", ")}`) // (1)
  });
  const result = await runAgent(
    {
      name: "Support",
      instructions: "Answer questions about orders in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    question,
    { middleware: [moderation] } // (2)
  );
  for (const line of flagged) console.log(`flagged ${line}`);
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. `onFlagged` receives the stage, the categories and the action, once per stage for each flagged text in a run.
2. A runtime option, so one list covers every agent the runtime runs.
<!-- /steps -->

## Stages and actions

| Stage | Hook | What is checked | `replace` (default) |
| --- | --- | --- | --- |
| `input` | `beforeModel` | the text of each user message in the request, earlier turns from the history included | Each flagged message in that request becomes the violation message, so a text flagged in an earlier run is replaced again when it comes back as history. The transcript keeps the original. |
| `output` | `afterModel` | the text of each model response | The content becomes the violation message and the response's tool calls are dropped, so the turn ends. |
| `toolResult` | `afterTool` | a string result as is, other JSON as its canonical JSON text | The result's content becomes the violation message. |

`action: "error"` rejects the run with a `ModerationError` whose `code` is `flagged`, and `action: "flag"` leaves the content alone and only calls `onFlagged`. `violationMessage` sets the replacement; `{categories}` is filled with the category names. `categories` limits which categories count, and a flag that names no category reads `unspecified`. Media in tool results is not checked.

A text is moderated once per run. A text longer than `maxTextChars` (32,000 by default) is split into chunks that go to the client in one call, and a text that needs more than `maxChunks` (16) fails with `too_large`, an old message in the history included.

## Check that it works

The example test replays the model's turns and serves the moderation endpoint from a stand-in `fetch`. A flagged message reaches the model as `Content flagged by moderation: violence.`, and a clean run moderates the input, the tool result and the answer once each:

<!-- verified-by: examples/docs/how-to/tools/moderate-inputs-and-outputs.test.ts -->
```bash
node scripts/docs/run-snippets.mjs --only how-to/tools/moderate-inputs-and-outputs
```

## Variations

<!-- tabs -->
<!-- tab: Refuse instead of replace -->
`moderationGuardrailCheck` uses the same client as a guardrail check. A flagged input returns a `block` verdict, which refuses the run when the guardrail's severity is `block`. With `verdict: "redact"` it returns the violation message as the replacement text:

<!-- include: examples/docs/how-to/tools/moderate-inputs-and-outputs.ts#L49-L50 -->
```ts
// Variation: use the same client as a guardrail check that refuses a flagged input.
export const refuseFlaggedInput = (client: ModerationClient) => moderationGuardrailCheck({ client });
```
<!-- tab: Fail the run -->
Pass `action: "error"` to reject the run with a `ModerationError` instead of replacing text. The error holds the stage and the categories, and no text.
<!-- tab: No moderation endpoint -->
`modelModerationClient({ model })` asks a model to judge each text with one `generate` call and expects a JSON object `{"flagged": boolean, "categories": string[]}` of at most 8,000 characters. Each call asks for at most 512 output tokens and fails with `timeout` after `timeoutMs` (30 seconds by default). Categories outside the allowed list are dropped.
<!-- /tabs -->

## Limits

> [!WARNING]
> **Limits.**
> - A model response that was already streamed to a live consumer cannot be retracted. `afterModel` changes what the run keeps and acts on, not the deltas already delivered.
> - `failClosed` defaults to `true`: when the moderation call fails, the run rejects with a `ModerationError`. Set `false` to pass the content through untouched, which also lets unmoderated text through while the service is down. An aborted signal and a text over `maxChunks` fail the run whatever `failClosed` says.
> - Only text is checked. Images and other media in tool results are not.
> - Moderation reduces harm; it does not guarantee that no harmful text gets through.

## If something goes wrong

- **The run rejects with code `moderation_failed`, `timeout` or `invalid_response`.** The moderation service did not answer in the expected shape. Errors carry only a fixed message per code; the text, response body, URL and key are left out.
- **A clean message is replaced.** Limit the categories that count with `categories`, or use `action: "flag"` to watch before you replace.

## Related

<!-- cards -->
- [Middleware and wrappers](../../components/middleware-and-wrappers.md): where `moderationMiddleware` sits among the other hooks.
- [Require approval](require-approval.md): send a flagged case to a person.
- [Deny tools by default](deny-tools-by-default.md): refuse tools you did not list.
<!-- /cards -->
