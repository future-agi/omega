# Support desk: the code of the tutorial

The code of [Build a support desk](../../../../docs/public-docs/tutorials/support-desk.md). Each
step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `01-look-up-orders.ts` | A billing agent and a read-only `lookup_order` tool |
| `02-gate-refunds.ts` | An `issue_refund` tool that waits for the `refundPolicy` approval handler |
| `03-triage.ts` | A triage agent that hands off to billing, and holds the security route |
| `04-remember.ts` | The desk: one saved transcript per conversation, sent back as history |
| `05-slack.ts` | The desk behind a signed Slack Events API endpoint |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies, `replies.ts` holds those replies, `slack-fake.ts` stands in for slack.com, and
`checkpoints.test.ts` checks every step. `model.ts` picks the provider when you run a step file
yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/support-desk     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/support-desk/checkpoint.ts 3   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/support-desk/04-remember.ts
```

A step file run directly calls the vendor and bills your account. Pass another `vendor:model` id
as the first argument, or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI.

## Use it as a template

To start your own desk from this one, copy the step files `01-look-up-orders.ts` to
`05-slack.ts` and `model.ts` into your project, then:

- Replace `ORDERS` with your order database, `refundsPaid` with your payment provider, and the
  conversation file of `04-remember.ts` with your database.
- The step files import `@omega/core` and, in step 5, `@omega/gateway`. Neither is published to
  npm: your project needs them from a built checkout of this repository.
- The tests replay the model with `withReplay` and `replyExchange` from `@omega/core/testing` and take the
  model ids from `examples/docs/_shared/models.ts`: replace `MODELS` with your own model ids.
