# Work with message lists
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/message-lists.ts evidence=ci-replay applies-to=sdk -->

Filter, merge, convert and count a message list before you send it to a model.

## When to use

- **A history holds tool exchanges or turns you do not want to send.** Filter them out ([steps](#steps)).
- **You call a vendor API yourself and need its request body.** Build the OpenAI or Anthropic body from the same list ([steps](#steps)).
- **You need a token count without a tokenizer.** Count approximately ([Check that it works](#check-that-it-works)).

## When not to use

- **The history is too long for the model.** Cut it to a budget with [`trimMessages`](../../components/messages-and-multimodal.md), which keeps tool calls and results together.
  - `endOn` keeps the window ending on a role or a list of roles: `trimMessages(messages, { maxTokens: 2000, endOn: ["user", "tool"] })`. A tool exchange ends on its last result.
  - `allowPartial: true` keeps the tail of the one message that does not fit, or its head with `strategy: "first"`: `trimMessages(messages, { maxTokens: 2000, allowPartial: true })`. Text is cut after each newline unless you pass `textSplitter`, a function from text to an array of strings that are joined with no separator. A tool exchange is not cut.
- **You want the runtime's own estimate of the context.** Use `estimateContextTokens`; the count here adds a fixed cost per image or file instead of counting its base64.
- **You need the exact bytes a built-in provider sends.** The converters here send portable parts only, with no tool-name rewriting and no thinking replay ([Messages and multimodal input](../../components/messages-and-multimodal.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- A list of `Message` values. Every message needs its own `role` and `content`.
- The functions are pure: they do no I/O, change nothing in their input and need no approval. Import them from `@omega/core`.

## Steps

<!-- steps -->
### Filter and merge

`filterMessages` drops the tool exchange, and `mergeMessageRuns` joins consecutive messages of one author.

<!-- include: examples/docs/how-to/models/message-lists.ts#L33-L36 -->
```ts
export function tidy(messages: readonly Message[]): Message[] {
  const withoutTools = filterMessages(messages, { excludeToolCalls: true }); // (1)
  return mergeMessageRuns(withoutTools); // (2)
}
```

<!-- annotations -->
1. `excludeToolCalls: true` removes `tool` messages and strips `toolCalls`. A list of call ids removes only those calls and their results. Other options keep or drop messages by role, name or id.
2. Messages merge when their role and `name` match; `tool` messages do not merge. The default separator is a newline.

### Build the request bodies and count

The same list becomes a Chat Completions body and an Anthropic Messages body.

<!-- include: examples/docs/how-to/models/message-lists.ts#L38-L49 -->
```ts
export function main(client = recorder()) {
  const messages = tidy(conversation);
  client.post("openai", { model: "gpt-4o-mini", messages: toOpenAIMessages(messages) }); // (1)
  const { system, messages: turns } = toAnthropicMessages(messages);
  client.post("anthropic", { model: "claude-sonnet-4-6", max_tokens: 256, system, messages: turns }); // (2)
  console.log(`kept ${messages.length} of ${conversation.length} messages, about ${countTokensApproximately(messages)} tokens`); // (3)
  for (const request of client.requests) {
    const body = request.body as { messages: Array<{ role: string }> };
    console.log(`${request.vendor}: ${body.messages.map((message) => message.role).join(", ")}`);
  }
  return client;
}
```

<!-- annotations -->
1. `toOpenAIMessages` returns the `messages` array: a `developer` message is sent as `system`, tool calls become `tool_calls`, and a tool result carries its call id.
2. `toAnthropicMessages` lifts system text into `system` and puts parallel tool results in one user turn. Audio and video parts throw `MessageUtilityError` with code `unsupported_part` and the message and part indexes.
3. `countTokensApproximately` counts each message's characters divided by four, plus 3 per message and 85 per image or file part, whatever its size. Pass it to `trimMessages` as `tokenCounter`.
<!-- /steps -->

## Check that it works

The script tidies a six-message conversation and records the two bodies on a stand-in client, with no network and no key:

<!-- verified-by: examples/docs/how-to/models/message-lists.test.ts -->
```bash
node --import tsx examples/docs/how-to/models/message-lists.ts
```

<!-- output-of: node --import tsx examples/docs/how-to/models/message-lists.ts -->
```text
kept 3 of 6 messages, about 30 tokens
openai: system, user, assistant
anthropic: user, assistant
```

## Limits

> [!WARNING]
> **Limits.**
> - At most 10000 messages, 1000 parts per message and 1000 entries per option list; more throws `too_large`.
> - A bad option throws `invalid_option` and a bad message `invalid_message`. Errors hold a code and indexes, not message text.
> - `metadata`, `createdAt` and `providerMetadata` are not sent. The count is an estimate; the vendor's own count differs.

## If something goes wrong

- **`unsupported_part`.** The list holds audio, video or a file the target body cannot carry, or a media part in a tool result or system message, which take text only. Remove it, or transcribe it first.
- **`invalid_message`.** A message lacks its own `role` or `content`, or a tool message has neither `toolCallId` nor `name`.
- [Model provider errors](../../help/troubleshooting/model-provider-errors.md): the vendor rejects the request.

## Related

<!-- cards -->
- [Messages and multimodal input](../../components/messages-and-multimodal.md): every part and how each vendor receives it.
- [Send images and files](send-images-and-files.md): put an image or a PDF in a message.
- [Fall back between models](fall-back-between-models.md): route a request to a model that takes it.
<!-- /cards -->
