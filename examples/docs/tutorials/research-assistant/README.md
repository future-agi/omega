# Research assistant

The code of the tutorial [Build a research assistant](../../../../docs/public-docs/tutorials/research-assistant.md). Each numbered file is one step, and each is a complete program:

| File | Step |
| --- | --- |
| `01-researcher.ts` | One researcher with `web_search` and `web_fetch` |
| `02-fan-out.ts` | A workflow that researches two parts of the question at the same time |
| `03-verified-claims.ts` | Claims with quotes, checked against their pages; only promoted claims go on |
| `04-review.ts` | A society reviews the verified claims and writes the brief: the whole assistant |
| `challenges/` | Solutions to the tutorial's challenges |

The rest is the no-key test harness: `recorded.ts` holds the recorded model replies, search results and pages, `checkpoint.ts` prints each step's Checkpoint, and the `*.test.ts` files check every step.

## Run it

From the repository root, with no API key:

```bash
pnpm docs:snippets --only tutorials/research-assistant
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/research-assistant/checkpoint.ts 4
```

On a real model (this calls the vendor and bills your account; without a search key, `web_search` uses DuckDuckGo):

```bash
OPENAI_API_KEY=... BRAVE_API_KEY=... node --import tsx examples/docs/tutorials/research-assistant/04-review.ts
```

Pass another `vendor:model` string as the first argument to use another vendor.

## Use it as a template

Copy the four numbered files into a folder of your own. They import only `@omega/core`. Inside this checkout the name resolves as it is; outside it, import `<checkout>/packages/core/dist/index.js` instead, as [Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm) explains. To keep the no-key checks, copy `recorded.ts`, `checkpoint.ts` and the tests with them: they replay the model with `@omega/core/testing`.
