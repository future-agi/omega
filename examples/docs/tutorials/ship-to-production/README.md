# Ship to production: the tutorial's project

The code of the [Ship to production](../../../../docs/public-docs/tutorials/ship-to-production.md) tutorial: a
support desk taken through evals, a spend cap, tracing, a server, a container and a release gate,
one file per step.

| File | Step |
| --- | --- |
| `desk.ts` | 1. The support desk: three tools, a refund that needs approval, and `createDesk` |
| `model.ts` | How the desk's `vendor:model` id becomes a provider, Gemini on Vertex AI included |
| `desk.eval.json`, `evals.ts` | 2. An eval suite that judges the path to each answer |
| `budget.ts` | 3. A spend cap per conversation, and what the customer hears when it refuses |
| `tracing.ts` | 4. Traces to an OpenTelemetry collector, configured by `OTEL_*` variables |
| `server.ts` | 5. An HTTP server with `/health` and `/chat`, which flushes traces when it stops |
| `Dockerfile` | 6. The container image for the server |
| `release-gate.ts` | 7. The release gate a CI job runs after deploying to staging |
| `challenges/` | The solutions to the tutorial's challenges |
| `checkpoint.ts`, `fakes.ts`, `*.test.ts` | Test support: recorded model replies and a local collector |

## Run the tests

From the repository root, after `pnpm install && pnpm build`:

```bash
node scripts/docs/run-snippets.mjs --only tutorials/ship-to-production
```

The tests need no API key and make no network call beyond 127.0.0.1: the model's replies are
recorded in each vendor's wire format, a throwaway service-account key and a stand-in token endpoint
cover Vertex AI, and the collector and the staging server run on loopback ports.

## Use it as a template

Copy the step files into a folder of your own inside your checkout, for example `my-desk/` at the
repository root. There, `@omega/core` resolves by name, as the
[installation guide](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)
explains; outside the checkout, import `<checkout>/packages/core/dist/index.js` by path instead,
because the packages are not published yet. The step files import `@omega/core`, Node's built-in
modules and each other. Leave out `checkpoint.ts`, `fakes.ts` and the tests: they replay the model
with `@omega/core/testing` and the docs' model ids. If you move the folder, change the `COPY` and `ENTRYPOINT`
paths in the `Dockerfile`.

Run the server with your key, from the repository root:

```bash
OPENAI_API_KEY=... node --import tsx my-desk/server.ts
```

It calls OpenAI's Responses API for each question, which bills your account. `DESK_MODEL` picks
another model by its `vendor:model` id, for example `DESK_MODEL=anthropic:claude-sonnet-4-6` with
`ANTHROPIC_API_KEY`, or `DESK_MODEL=vertex:gemini-3.5-flash` with `OMEGA_VERTEX_CREDS` pointing at a
service-account key file. Put your vendor's real prices in `YOUR_PRICE` in `budget.ts` first; Vertex
AI's `gemini-3.5-flash` needs none, because Omega has a built-in price for it.
