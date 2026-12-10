# Guard a support agent: the code of the tutorial

The code of [Guard a support agent](../../../../docs/public-docs/tutorials/guard-a-support-agent.md).
Each step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `01-refund-agent.ts` | A refund agent with `look_up_order` and an `issue_refund` tool that waits for the `refundPolicy` approval handler |
| `02-redact-personal-data.ts` | An input guardrail that masks card numbers and email addresses before the model reads them |
| `03-block-leaks.ts` | An output guardrail that blocks an answer matching a configured secret detector, with `runAgent` and with `app.runJson` |
| `04-own-policy.ts` | Your own rule with `patternCheck`: a flagged answer is held for review |
| `05-run-middleware.ts` | A `beforeTool` middleware that clamps a refund to what is left of the order total, a policy that refuses a refund of nothing, and call limits |
| `06-reviewer-edits.ts` | A reviewer approves a refund with a lower amount: in the run, and through a durable inbox |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against scripted model
replies, `replies.ts` holds those replies, and `checkpoints.test.ts` checks every step, including the
`omega permissions` commands of step 6. `checkpoint.ts queue` leaves step 6's refund request pending
in `.omega/refund-permissions.json` with no key, for those commands, and `review-from-the-cli.ts`
prints what they show. `model.ts` picks the provider when you run a step file yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/guard-a-support-agent     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/guard-a-support-agent/checkpoint.ts 3   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/guard-a-support-agent/05-run-middleware.ts
```

A step file run directly calls the vendor and bills your account. Pass another `vendor:model` id
as the first argument, or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI. Step 6
run directly keeps its approval inbox in `.omega/refund-permissions.json`, and starts a new
conversation each time: a `session` grant from an earlier run never pays a later run's refund.

## Use it as a template

To guard your own agent, copy the step files and `model.ts` into your project, then:

- Replace `ORDERS` with your order database, `refundsPaid` with your payment provider, and the
  `reviewQueue` of step 4 with your review screen.
- Keep each guardrail's `id` stable: the trace and `result.guardrails` name it.
- The step files import `@omega/core`, which is not published to npm: your project needs it from
  a built checkout of this repository.
- The step files use top-level `await`, so your project must be an ES module: `"type": "module"`
  in its `package.json`. In a CommonJS project, `tsx` stops with `Top-level await is currently not
  supported with the "cjs" output format`.
- The tests replay the model with `withReplay` and `replyExchange` from `@omega/core/testing` and take the
  model ids from `examples/docs/_shared/models.ts`: replace `MODELS` with your own model ids.
