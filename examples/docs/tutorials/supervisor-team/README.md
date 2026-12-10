# Supervisor team: the code of the tutorial

The code of [Build a supervisor with specialist agents](../../../../docs/public-docs/tutorials/supervisor-team.md).
Each step file is a complete program; later steps import the ones before them:

| File | What it adds |
| --- | --- |
| `01-route-to-a-specialist.ts` | A lead that hands each question to a pricing or a shipping specialist |
| `02-delegate-to-a-society.ts` | A `delegate_to_society` tool: the model plans the lanes, members run them, the lead answers |
| `03-admit-the-lanes.ts` | Fan-out admission: the model names the lanes, and the tool admits or refuses them |
| `04-one-budget.ts` | One spend ledger for the lead, the planner and every member |
| `05-teams-of-teams.ts` | A society tree with a team per supplier, a check on every node, and a helper team |
| `06-supervisor-round-trip.ts` | The `createSupervisor` shape: the lead's routes bring each specialist's answer back |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies, `replies.ts` holds those replies, and `checkpoints.test.ts` checks every step. `model.ts`
picks the provider when you run a step file yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/supervisor-team     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/supervisor-team/checkpoint.ts 2   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/supervisor-team/02-delegate-to-a-society.ts
```

A step file run directly calls the vendor and bills your account. Pass another `vendor:model` id
as the first argument, or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI.

## Use it as a template

To start your own team from this one, copy the step files and `model.ts` into your project, then:

- Replace `QUOTES` and the two tools with your own data, and the goal in `GOAL` with your task.
- Replace `verifyNode` in step 5 with a check of your own that re-derives the answer.
- The step files import `@omega/core`, which is not published to npm. Keep your copy in a folder
  inside a built checkout of this repository, where that name resolves. Outside a checkout the
  import fails with `ERR_MODULE_NOT_FOUND`
  ([Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)).
- The tests replay the model with `withReplay`, `replyExchange` and `withRoutedReplay` from
  `@omega/core/testing` and take the model ids from `examples/docs/_shared/models.ts`: replace
  `MODELS` with your own model ids.
