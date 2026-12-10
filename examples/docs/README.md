# Docs snippets

Every TypeScript code block on the docs site is included from a file in this directory, and CI runs
every one of those files with no API key and no network.

```sh
pnpm docs:snippets     # run every *.test.ts here (node scripts/docs/run-snippets.mjs)
pnpm docs:typecheck    # tsc --noEmit, strict, against the built packages; plus the cookbook checkJs count
```

Both read the built packages, so run `pnpm build` first.

## The snippet contract

- A snippet is `examples/docs/<area>/<slug>.ts`. It exports `async function main()`, returns what
  its test checks, and ends with `if (process.argv[1] === import.meta.filename) await main();`.
- A test in the same directory imports it. Usually that is `<slug>.test.ts`; a tutorial has one
  `checkpoints.test.ts` for all its steps. The runner fails any snippet that no test imports.
- The test runs `main()` inside `withReplay(...)` and asserts two things: what the run produced, and
  what the model was shown (`requests[n].view`).
- Test helpers come from the package, as a reader's tests would: `scriptedModel`, `withReplay`,
  `replyExchange` and the rest are in `@omega/core/testing`
  ([Testing API](../../docs/public-docs/reference/core/testing.md)). Do not write a scripted model
  or a replay of your own. `_shared/` holds only the runner's plumbing and docs data.
- The shown code is the code a reader writes: `import { runAgent } from "@omega/sdk"` and
  `model: "openai:gpt-4o-mini"`. Fixtures, stubs and helpers stay in the test.
- Build providers inside `main()`. A provider keeps the `fetch` it was built with, so one built at
  module load bypasses the replay and the network guard rejects it.
- Model ids come from `_shared/models.ts`. Add one there only with the page that needs it.
- Shown lines stay at 100 characters or fewer.

## Layout

| Path | What it holds |
|---|---|
| `_shared/models.ts` | The model ids the docs may show, and the key variable each prefix reads |
| `_shared/replay-fetch.ts` | Re-exports the wire replay from `@omega/core/testing`, installs the network guard, and adds `loadFixture(name)` and fixture names for `withReplay`: import it only to replay a fixture from `_fixtures/` by name |
| `_shared/wire-builders.ts` | Re-exports `replyExchange` and `vendorReply` from `@omega/core/testing`, with `azure:` on the docs' Azure resource: import it only to replay `azure:` |
| `_shared/no-network.ts` | Re-exports the network guard from `@omega/core/testing`; the runner installs it through `preload.ts` |
| `_shared/preload.ts`, `_shared/workspace-resolve.mjs` | Loaded by the runner: resolve `@omega/sdk` and the other unlinked packages, install the guard |
| `_shared/live-model.ts`, `_shared/live-command.ts` | For the key-gated `*.live.test.ts` files only: skip unless `OMEGA_DOCS_LIVE=1`, pick the real model (Vertex AI or a local Ollama), run a page's command from the repository root |
| `_shared/mirror.ts`, `_shared/telegram-relay.mjs` | Live-test plumbing: check that a live test's copy of a page example still matches it, and relay the Telegram live test's Bot API calls |
| `_fixtures/<vendor>/<name>.json` | Recorded exchanges: `openai`, `anthropic` and `google` `tool-call`, `openai/unauthorized` |
| `_fixtures/support.json` | What each model route is tested to do. `integrations/models/im1/support.test.ts` turns every entry into a test, and the provider matrix is generated from it |
| `_templates/<page-type>/` | A tested snippet and test to copy for each page type |
| `migrate/<framework>/before/` | Another framework's code, shown for comparison. Never run or type-checked |
| `get-started/migrate/mg1/shared/` | Ports several migration pages share (streaming, approvals, threads, structured output, tool choice), with their recorded replies |
| `tutorials/<slug>/` | One tutorial's project, a file per step, with tests for its checkpoints. Copy a folder to start a project of that shape |

## Templates

| Page type | Template | What its test shows |
|---|---|---|
| core-component | `core-component/smallest-example.ts` | Output, printed line, and the tool result the model saw |
| how-to | `how-to/steps.ts` | One step checked on its own, then the whole task, with an inline fixture |
| integration | `integration/anthropic.ts` | The vendor's URL and headers, and that the key comes from its variable |
| options (A1) | `options/define-agent-options/tools.ts` | The option's effect on the request, for each value |
| troubleshooting | `troubleshooting/model-provider-401.ts` | The exact error text the page quotes |
| tutorial | `tutorial/01-first-agent.ts`, `02-add-a-tool.ts` | One checkpoint per step |
| migration | `migration/after.ts`, `migration/before/agent.ts` | The Omega version; `before/` is not run |

## Fixtures

A fixture lists exchanges in the order the run makes requests. Each exchange names the method and
URL, what the request must show (`expect`: `model`, `stream`, `tools`, `system`, `userIncludes`,
`toolResultIncludes`, `body`), and the vendor's response as both `json` and `sse`. The replay sends
the stream when the provider asks for one, which the runtime does by default, and the JSON body
otherwise. A test can also build exchanges inline with `replyExchange(MODELS.openai, { text })` from
`@omega/core/testing`.

`withReplay` fails the test when a request does not match its exchange, when the run makes more
requests than the fixture holds, or when an exchange is never used.
