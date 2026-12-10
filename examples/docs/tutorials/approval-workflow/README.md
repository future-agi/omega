# Approval workflow

The code of the [Build an approval workflow](../../../../docs/public-docs/tutorials/approval-workflow.md) tutorial: a release workflow that drafts its notes with an agent, waits for a release manager's sign-off across processes, survives a crash while it publishes, and starts once a night from cron.

| File | What it is |
| --- | --- |
| `01-draft-and-wait.ts` | The release workflow and its tools; a run stops at the sign-off |
| `02-decide-later.ts` | A run store, the list of pending sign-offs, and a decision made from another process |
| `03-survive-a-crash.ts` | Progress saved at every checkpoint, `recover`, and the release desk commands |
| `04-run-nightly.ts` | The nightly schedule; `tick` is what cron runs |
| `challenges/` | Solutions to the tutorial's challenges |
| `checkpoint.ts` | Runs a step against recorded model replies and prints its Checkpoint (docs plumbing) |
| `*.test.ts` | The tests CI runs with no API key |

Everything a run leaves behind goes in one directory, `.omega/releases/` by default: `runs.json` (the run store), `in-progress/` (the checkpoint of a run being continued), `effects.jsonl` (what the release tools did), `schedule.json` and `changes.json`.

Run every checkpoint from the repository root, with no API key:

```sh
pnpm docs:snippets --only tutorials/approval-workflow
```

Start tonight's release on a real model (this calls the vendor and bills your account), then list what waits and decide:

```sh
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/approval-workflow/04-run-nightly.ts tick
node --import tsx examples/docs/tutorials/approval-workflow/04-run-nightly.ts pending
node --import tsx examples/docs/tutorials/approval-workflow/04-run-nightly.ts approve <runId> Notes match.
```

Only `tick` calls a model. `pending`, `approve`, `reject` and `recover` read and write the files.

## Use it as a template

The Omega packages are not published to npm, so a copy outside this repository links your built checkout, the same way `omega init` does:

1. Build the checkout: `pnpm install && pnpm build` at its root.
2. Copy the four step files into a new directory. Leave out `checkpoint.ts` and the tests: they import the docs test helpers.
3. Add a `package.json` with `"type": "module"`, a dependency `"@omega/core": "file:/path/to/omega/packages/core"`, and the dev dependencies `tsx` and `@types/node`. `@omega/core` depends on `@omega/memory` through the checkout's workspace, so pin that too, as `omega init` does: `"pnpm": { "overrides": { "@omega/memory": "file:/path/to/omega/packages/memory" } }` (with npm, the same map as a top-level `overrides`).
4. Replace the four tools in `releaseTools` with your own: `git tag`, your registry, your chat.

The files import each other with `.ts` extensions, which `tsx` runs as they are. To type-check them with `tsc`, set `allowImportingTsExtensions` and `noEmit` in your `tsconfig.json`.
