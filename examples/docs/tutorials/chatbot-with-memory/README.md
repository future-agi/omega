# Chatbot with memory: the code of the tutorial

The code of [Build a chatbot that remembers](../../../../docs/public-docs/tutorials/chatbot-with-memory.md).
Each step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `01-remember-the-conversation.ts` | A chatbot whose memory policy stores each turn in a file and recalls matching turns |
| `02-remember-the-user.ts` | A `remember` tool that saves a preference at the `user` scope, owned by the signed-in user |
| `03-keep-secrets-out.ts` | `screenWrites`: every write passes a memory write gate before it reaches the store |
| `04-switch-the-store.ts` | The same memory copied into SQLite + vector, with the same recall |
| `05-erase-a-user.ts` | `eraseUser`: every record a user owns, erased with a receipt |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies (`checkpoint.ts 1 memory` prints the memory block of each system prompt instead, with its
ids masked), `replies.ts` holds those replies, and `checkpoints.test.ts` checks every step, including
the memory block in each system prompt the model was sent. `model.ts` picks the provider when you
run a step file yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/chatbot-with-memory     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/chatbot-with-memory/checkpoint.ts 2   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/chatbot-with-memory/02-remember-the-user.ts
```

A step file run directly calls the vendor and bills your account. Pass another `vendor:model` id
as the first argument, or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI.

## Use it as a template

To start your own chatbot from this one, copy the step files and `model.ts` into your project, then:

- Take `userId` from your sign-in, never from the conversation, and pass it with `sessionId` on
  every turn.
- Replace the memory file with a store from [Memory backends](../../../../docs/public-docs/integrations/memory/index.md).
- The step files import `@omega/core`, which is not published to npm. Keep your copy in a folder
  inside a built checkout of this repository, where that name resolves. Outside a checkout the
  import fails with `ERR_MODULE_NOT_FOUND`
  ([Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)).
- The tests replay the model with `withReplay` and `replyExchange` from `@omega/core/testing` and take the
  model ids from `examples/docs/_shared/models.ts`: replace `MODELS` with your own model ids.
