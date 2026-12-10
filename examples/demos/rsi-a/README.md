# Self-improvement demo, part a: improve from a failed trace

This demo shows Omega's shipped self-improvement loop on one small agent. It adds no product code. It wires shipped `@omega/core` functions and the shipped `omega` CLI together, and prints one line per step.

> [!NOTE]
> **Status: the live run is captured and committed.** `fixtures/live-run.json` and `demo.cast` come from one live run on 2026-11-28 with `deepseek/deepseek-v4.1-flash-1017` on the `chat-completions` route, through a relay that adds the credential. That run passed 7/7 steps in 73 model calls. `--replay` and the replay tests use this capture.

## What it shows

A billing and account support agent answers questions with one tool, `search_kb`. The knowledge base is partly down: every billing article times out. The eval suite has 12 cases: 6 fit cases and 6 held-out cases. Each set has 2 account questions and 4 billing questions. A case passes when the answer contains the article's fact.

| Step | What happens | Shipped API or command |
| --- | --- | --- |
| a | The current spec runs on the 6 held-out cases. The demo prints the pass count. | `runAgent` |
| b | The 6 fit cases run with a trace. `search_kb` fails with the same error in several runs. The trace becomes modification signals, and the signals propose one change to one spec field. The demo prints the field and the before and after values. | `InMemoryTraceSink`, `deriveAgentSpecModificationSignalsFromTrace`, `proposeAgentSpecModification` |
| b | The same failed trace goes through the CLI. It becomes a learning item. A person approves the drafted review work, and the approved work is applied. | `omega learning feedback-from-trace`, `artifact-plan`, `materialize-plan`, `queue-reviews`, `review-approve`, `review-apply` |
| c | The candidate spec runs on the held-out cases. The gate compares baseline and candidate per case. It promotes only with 0 regressions and a net gain of at least 1. | `omega learn gate`, `applyAgentSpecModification` |
| d | Later runs use the promoted spec on the fit cases. The demo prints the new pass count. | `runAgent` |
| e | A deliberately bad candidate adds the instruction "Never call search_kb. Use search_faq_cache only." It breaks the account cases that passed. The same gate rejects it and prints the reason. The spec does not change. | `proposeAgentSpecModification`, `omega learn gate`, `applyAgentSpecModification` |
| f | The promotion is rolled back. The demo prints the spec hashes before and after, and checks that the restored spec matches the prior hash exactly. | `rollbackAgentSpecModification` |

The spec hashes are the SHA-256 fingerprints that Omega stores with each applied change (`rollback.priorSpecFingerprint` and `rollback.resultSpecFingerprint`). The demo prints the first 12 hex characters.

## The model route

The live run uses one of two shipped providers. It reads the route from the environment. Only the provider reads the key, when it sends a request. The demo never prints or stores a key.

| `--provider=` | Environment variables | Model |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_BASE_URL`, and `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` | `claude-sonnet-5-5`, or `--model=<id>` |
| `chat-completions` | `OMEGA_MODEL_BASE_URL` and `OMEGA_MODEL`, plus `OMEGA_MODEL_API_KEY` unless a relay adds the credential (read by the shipped `gatewayModel()`) | `OMEGA_MODEL`, for example `deepseek/deepseek-v4.1-flash-1017`, or `--model=<id>` |

Without `--provider`, the demo uses `chat-completions` when `OMEGA_MODEL_BASE_URL` is set, and `anthropic` otherwise. When a variable is missing, `--live` exits with code 3 and prints `NEEDS-MODEL-ROUTE: set <names>`. `--live --check-route` prints the route it would use and makes no model call.

## Record the live run

One command builds the packages, runs the demo live while asciinema records it, saves the replies to `fixtures/live-run.json`, renders a GIF and an MP4, and runs the replay test. Run it from the repository root, in a shell that already has the route variables:

```bash
sh examples/demos/rsi-a/record.sh <out-dir> [--provider=anthropic|chat-completions] [--model=<id>]
```

It needs Node 22, pnpm, asciinema (`pip install asciinema`), agg, ffmpeg, curl, and unzip or python3. It does not use system fonts. It downloads DejaVu Sans Mono 2.37 once, checks the zip's SHA-256, keeps it in `.omega/demo-tools/` (ignored by git) and passes it to agg. Set `AGG_FONT_DIR` to use another font folder. The cast, GIF and MP4 go to `<out-dir>`. When every step passes, the cast is also copied to `examples/demos/rsi-a/demo.cast`. Commit that file and `fixtures/live-run.json`. When a step fails, the script stops and writes no fixture. The build step builds `"@omega/cli..."` only (the CLI the demo runs and its workspace dependencies) and writes the install and build output to `<out-dir>/build.log`; when the build fails it prints the last 40 lines and `BUILD-FAILED <package>` and stops.

## Other commands

Run these from the repository root after `pnpm install && pnpm build`.

```bash
# Replay the captured live run. No key and no network.
node --import tsx examples/demos/rsi-a/demo.ts --replay

# The test: runs --replay end to end and checks every step.
pnpm test:demo-rsi-a

# A live run without recording. It overwrites fixtures/live-run.json when every step passes.
node --import tsx examples/demos/rsi-a/demo.ts --live
```

`--fixture=<path>` reads or writes the captured replies at another path. `--pace=<ms>` holds each printed line on screen for that long; `record.sh` uses `--pace=4000` with an idle limit of 5 seconds, so the video runs about 65 to 85 seconds at normal speed.

The test skips the replay checks while `fixtures/live-run.json` is missing. `OMEGA_DEMO_RSI_A_REQUIRE_FIXTURE=1` turns a missing fixture into a failure (`record.sh` sets it), and `OMEGA_DEMO_RSI_A_FIXTURE=<path>` replays a fixture at another path. One more test needs no key and no network: it runs the demo live against a local scripted stub (`stub-model.ts`, not a model) that closes 2 reused kept-alive connections before replying, then replays that capture and checks that both runs make the same model calls and print the same lines.

## How live and replay differ

- `--live` sends each request to a real model through the shipped provider. Each reply is saved in the provider's own wire format, under the step and case it belongs to. Request headers are never saved.
- Only what a replay needs is saved: the message content, tool calls, finish reason and token counts. Reasoning text, provider metadata, response ids and costs are dropped. The live provider gets the same stripped reply, so a live run and its replay send the same requests.
- `--replay` builds the same provider class with a placeholder base URL and key. It serves the saved reply bodies, in order, for each case. The provider parses them with the same code as a live run. The Anthropic provider is set up so that it sends the same request in both modes.
- Each saved call also records `requestDigest`, the `sha256:<hex>` of the request's system prompt, messages and tools. A saved reply is served only to a request with the same digest, in the order the live run sent that request. If a replayed request has no saved call left with its digest, the replay stops with an error, and so does a replay that ends with a saved call unused. So a change to the instructions, the articles or the tool errors needs a new live capture.
- A refused or overloaded call (for example HTTP 429) is sent again by the shipped retry wrapper, `createRetryingModelProvider`. Each attempt is saved, so a replay retries the same way.
- Every call is saved, including one that failed before any reply. Each call takes its place in the fixture when its request is sent. A failed call has status 0 and no body, only how it failed: `{ "closed": true }` when the connection was closed before a response byte, or `{ "error": "<code>" }`. Nothing from the error message or headers is kept. A kept-alive connection that the server closed while idle fails this way, and `@omega/core`'s retry wrapper sends the call again. The replay throws the same transport error for that call, so the retry runs again and the live run and its replay make the same number of model calls. A closed call that the retry wrapper did not send again (for example after a redirect, an abort or a timeout) is saved as `{ "error": "closed_not_resent" }`, so the replay does not send it again either.
- When the retry wrapper sent calls again after a closed connection, the run prints one line after step b, for example `network: 2 calls retried after a closed connection so far (core retry)`. It counts the closed calls of steps a and b that the next call of the same case sent again.
- The tools, the grading, the gate, the CLI and the rollback run for real in both modes. Only the model replies are replayed.
- The demo stops after 300 model calls and prints the call count at the end.

## Limits

- **A person still gates the review work.** In this demo the script plays that person: it runs `review-approve` for every queued review. In a real deployment a person reads each draft and decides.
- **The demo picks the criteria.** It sets the failure threshold (2) and names the fallback tool (`search_faq_cache`). Omega does not choose these for you.
- **The bad candidate is written by hand.** `deriveAgentSpecModificationSignalsFromTrace` returns only tool failures and tool calls per turn. The demo counts the timeouts in the trace itself and passes them as an error-class signal, so that the shipped proposal function produces the bad instruction.
- **The candidate is measured from a preview.** Omega builds the changed spec only after the gate promotes. The demo applies the proposed edit itself to measure the candidate first, as cookbook 58 does.
- **The gate compares pass or fail per case.** It does not check that the held-out cases are representative. Six cases are a small sample.
- **Grading is a text match.** A case passes when the answer contains the article's fact, ignoring case, spaces and punctuation. An answer that spells a number as words fails.
- **A live model can vary.** Another live run can give different pass counts. The replay and its test use the replies of one captured run.
- **Not shown:** automatic proposals without a person, changes to fields other than `tools` and `instructions`, the eval-run path (`feedback-from-eval`), and memory or skills used by later sessions.
- **This is not a benchmark.** The numbers describe this demo's 12 cases and nothing else.

## Related

- [Self-improvement in production](../../../docs/public-docs/production/self-improvement.md)
- [Self-improvement concepts](../../../docs/public-docs/concepts/self-improvement.md)
- [Cookbook 58: gated change proposals](../../cookbook/58-governed-self-improvement/README.md)
