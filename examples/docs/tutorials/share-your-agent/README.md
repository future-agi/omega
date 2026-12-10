# Share your agent, team or skill: the code of the tutorial

The code of [Share your agent, team or skill](../../../../docs/public-docs/tutorials/share-your-agent.md).
It is a translation team packaged for other people: one translator per language, run in parallel,
and a check that refuses a translation that drops a `{placeholder}`.

| File | What it adds |
| --- | --- |
| `01-team.ts` | The team in one file: the strings, the check, the split by language and `main` |
| `02-no-key.ts` | A scripted model, so the team runs with no API key and no network |
| `skills/placeholders/SKILL.md`, `03-skill.ts` | The placeholder rule as a skill the team loads |
| `agent/` | The translator as files for the `omega` CLI: the spec, and the skill it names |
| `06-record.ts`, `record.tape` | A recorder that draws the run as it happens, and a VHS tape that films it |
| `hub-entry/` | The team's Omega Hub manifest and README; step 7 adds the team's files and checks it with `omega hub check` |
| `challenges/` | The solutions of the page's two Challenges, Spanish as a third language and a check that refuses English, with their tests |

The rest is test plumbing: `04-agent-files.ts`, `05-plugin.ts` and `07-hub-entry.ts` run the
CLI the way the page describes, `checkpoint.ts` prints each step's Checkpoint,
and `checkpoints.test.ts` checks every step. `model.ts` picks the provider when you run a step file
yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/share-your-agent        # every Checkpoint, with no API key
node --import tsx examples/docs/tutorials/share-your-agent/02-no-key.ts     # the team, no key
node --import tsx examples/docs/tutorials/share-your-agent/06-record.ts     # the recorder, no key
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/share-your-agent/01-team.ts
```

A step file run with a model id calls the vendor and bills your account. Pass another
`vendor:model` id as the first argument, or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for
Vertex AI.

## Use it as a template

To share a team of your own in this shape, copy `01-team.ts`, `02-no-key.ts`, `06-record.ts`,
`record.tape`, `model.ts`, `skills/` and `agent/` into your repository, then:

- Replace the strings, the languages and the check with your team's work and your team's check.
- Replace the replies in `02-no-key.ts` with the answers you want a reader to see, including one
  your check refuses.
- Copy the two tests at the top of `checkpoints.test.ts` into a `team.test.ts` of your own. The
  rest of the test file replays the model with `withRoutedReplay` from `@omega/core/testing`.
- The files import `@omega/core`, which is not published to npm. Keep your copy in a folder
  inside a built checkout of this repository, where that name resolves. Outside a checkout the
  import fails with `ERR_MODULE_NOT_FOUND`
  ([Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)).
