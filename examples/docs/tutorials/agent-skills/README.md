# Agent skills: the code of the tutorial

The code of [Give an agent skills, and keep only the ones that help](../../../../docs/public-docs/tutorials/agent-skills.md).
Each step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `skills/*/SKILL.md` | Three candidate skills: `sales-analytics`, `sql-style` and a draft, `paid-orders-only` |
| `01-read-the-skill.ts` | Reads a `SKILL.md` and prints what each front matter key became |
| `02-give-it-to-an-agent.ts` | An analyst agent with a read-only `run_sql` tool, which names the skill |
| `03-keep-what-helps.ts` | Measures each candidate on held-out questions, without it and with it, and keeps the ones that help |
| `04-install-behind-gates.ts` | Installs a skill only with evidence for each gate: a version label, the reviewed files, passing checks and a rollback reference |
| `05-sign-for-your-team.ts` | Signs a skill with the tools it may call; a teammate installs it only when it verifies |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is plumbing: `shop.ts` builds the sample SQLite database, `checkpoint.ts` prints each
step's Checkpoint against model replies written for the tutorial, `replies.ts` holds them, and
`checkpoints.test.ts` checks every step. `model.ts` picks the provider when you run a step file
yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/agent-skills     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/agent-skills/checkpoint.ts 3   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx --import ./examples/docs/_shared/workspace-preload.mjs \
  examples/docs/tutorials/agent-skills/03-keep-what-helps.ts
```

A step file run directly calls the vendor and bills your account. Pass another `vendor:model` id
as the first argument, or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI. Step 5
also needs `OMEGA_SKILL_SIGNING_KEY`. Node.js 22.13 or later is needed for `node:sqlite`.

## Use it as a template

To measure your own skills, copy the step files, `shop.ts` and `model.ts` into your project, then:

- Put your candidate skills under `skills/`, one directory with a `SKILL.md` each.
- Replace `shop.ts` and `HELD_OUT` in `03-keep-what-helps.ts` with your data and your questions,
  each with the query or check that says what the right answer is.
- The step files import `@omega/core` and `@omega/sdk`. Neither is published to npm: your project
  needs them from a built checkout of this repository.
- The tests replay the model with `withReplay` and `replyExchange` from `@omega/core/testing` and take the
  model ids from `examples/docs/_shared/models.ts`: replace `MODELS` with your own model ids.
