# Plan, execute and check: the code of the tutorial

The code of [Plan, execute and check: a task tree that revises itself](../../../../docs/public-docs/tutorials/plan-and-execute.md).
Each step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `01-fixed-plan.ts` | The release's changes, the `list_changes` and `check_notes` tools, and a planner, writer and checker run as a `defineTeam` team |
| `02-check-each-answer.ts` | The writer as the node of a verified task tree, and `certify`: the check that decides whether a draft counts |
| `03-reflect.ts` | A `solve` that tells each retry what the check found |
| `04-split-the-work.ts` | A model that plans sub-steps when drafts keep failing, and the check over the joined sections |
| `05-skeptic.ts` | A second model that reads a draft next to what the writer read, for what code cannot check |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against scripted model
replies in OpenAI's wire format, `replies.ts` holds those replies, and `checkpoints.test.ts`
checks every step. `model.ts` picks the provider when you run a step file yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/plan-and-execute     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/plan-and-execute/checkpoint.ts 4   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/plan-and-execute/04-split-the-work.ts
```

A step file run directly calls the vendor and bills your account. Pass another `vendor:model` id
as the first argument, or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI.

## Use it as a template

To plan, execute and check your own task, copy the step files `01-fixed-plan.ts` to
`05-skeptic.ts` and `model.ts` into your project, then:

- Replace `CHANGES` and the writer with your task and the agent that does it.
- Replace `certify` with a check you can run on the agent's output: a test suite, a query, a
  schema, a count. Put what failed in `evidence`: it is all a retry learns.
- The step files import `@omega/core`, which is not published to npm. Keep your copy in a folder
  inside a built checkout of this repository, where that name resolves. Outside a checkout the
  import fails with `ERR_MODULE_NOT_FOUND`
  ([Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)).
- The tests take their replay and scripted models from `@omega/core/testing`
  (`withRoutedReplay`, `scriptedModel`) and the model ids from `examples/docs/_shared/models.ts`.
  Copy the tests with a model id of your own in place of `MODELS`.
