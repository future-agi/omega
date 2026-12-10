# Summarize a week of feedback: the code of the tutorial

The code of [Summarize a week of feedback](../../../../docs/public-docs/tutorials/summarize-feedback.md):
a nightly workflow that summarizes every item in a folder of customer feedback, escalates the urgent
ones to a person, writes a digest that cites its items, and recovers when one item fails. Each step
file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `feedback/` | A week of customer feedback: ten short text files |
| `01-summarize-one.ts` | A workflow that summarizes one item as typed JSON: a Zod schema, `runJson` and its repair turn |
| `02-fan-out.ts` | A map step that runs the step 1 workflow once per item, three at a time |
| `03-reduce.ts` | The weekly digest: an agent writes it from the summaries, and your code checks its citations |
| `04-escalate.ts` | An escalation workflow, run as a step of each urgent item, that waits for the on-call engineer |
| `05-recover.ts` | Checkpoints saved to a file, and a resume that runs only the items that did not finish |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies, `replies.ts` holds those replies (each one is computed from the request it answers,
because three items are summarized at once and their requests arrive in no fixed order), and
`checkpoints.test.ts` checks every step.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/summarize-feedback     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/summarize-feedback/checkpoint.ts 4   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/summarize-feedback/03-reduce.ts
```

A step file run directly calls the vendor and bills your account: one call per item, a repair
turn when a reply breaks the schema, and one call for the digest. `FEEDBACK_MODEL` picks another
`vendor:model` id; set that vendor's key beside it. Step 5 writes `.omega/feedback/checkpoint.json`.

## Use it as a template

The Omega packages are not published to npm, so a copy outside this repository links your built
checkout, the same way `omega init` does:

1. Build the checkout: `pnpm install && pnpm build` at its root.
2. Copy `feedback/` and the five step files into a new directory. Leave out `checkpoint.ts`,
   `replies.ts` and the tests: they import the docs test helpers.
3. Add a `package.json` with `"type": "module"`, a dependency
   `"@omega/core": "file:/path/to/omega/packages/core"`, `zod` (3.25 or 4), and the dev
   dependencies `tsx` and `@types/node`. Pin `@omega/memory` to the same checkout with
   `"pnpm": { "overrides": { "@omega/memory": "file:/path/to/omega/packages/memory" } }`.
4. Point `readFeedback` at your own export, and replace `escalationTools` with your incident
   tracker and pager.

The files import each other with `.ts` extensions, which `tsx` runs as they are. To type-check them
with `tsc`, set `allowImportingTsExtensions` and `noEmit` in your `tsconfig.json`.
