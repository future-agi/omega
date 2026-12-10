# Inbox assistant: the code of the tutorial

The code of [Build an inbox assistant that asks before it sends](../../../../docs/public-docs/tutorials/inbox-assistant.md).
Each step file is a complete program. Steps 2, 3 and 5 import the tools they reuse from earlier
steps; step 4 needs only `mailbox.ts`. Step 6 of the page connects a real mailbox and has no file:

| File | What it adds |
| --- | --- |
| `mailbox.ts` | A stand-in for your mail provider: one JSON file with the inbox, drafts, sent mail and triage decisions |
| `01-read-and-draft.ts` | Read-only `list_inbox` and `read_email` tools, and a `draft_reply` tool that never sends |
| `02-triage.ts` | A `triage_email` tool whose `decision` is one of `ignore`, `notify` and `respond` |
| `03-ask-before-sending.ts` | A `send_email` tool that stops the run, waits in a permission store, and is resumed after a person decides |
| `04-wait-for-the-reply.ts` | A workflow run that waits in a thread for the other person's answer, then drafts a reply |
| `05-every-night.ts` | A tick that cron runs: it queues the night's triage once and runs it |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies, `replies.ts` holds those replies, and `checkpoints.test.ts` checks every step.
`checkpoint.ts ask` leaves one send waiting in `.omega/inbox-assistant/` with no key, for the
`omega permissions` commands of step 3. `model.ts` picks the provider when you run a step file
yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/inbox-assistant    # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/inbox-assistant/checkpoint.ts 3   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/inbox-assistant/03-ask-before-sending.ts
```

A step file run directly calls the vendor and bills your account, and keeps its files in
`.omega/inbox-assistant/`. Pass another `vendor:model` id as the first argument, or set
`OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI.

## Use it as a template

To start your own assistant from this one, copy the step files, `mailbox.ts` and `model.ts` into
your project, then:

- Replace `mailbox.ts` with your mail provider's API, keeping the tool names and annotations.
- Keep the files of step 3 (`tool-permissions.json`, `paused-sends.json`) in storage that every
  process that asks, approves or resumes can read.
- The step files import `@omega/core`, which is not published to npm. Keep your copy in a folder
  inside a built checkout of this repository, where that name resolves. Outside a checkout the
  import fails with `ERR_MODULE_NOT_FOUND`
  ([Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)).
- The tests replay the model with `withReplay` and `replyExchange` from `@omega/core/testing` and take the
  model ids from `examples/docs/_shared/models.ts`: replace `MODELS` with your own model ids.
