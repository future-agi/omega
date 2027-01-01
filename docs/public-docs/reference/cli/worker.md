# omega worker
<!-- page: type=reference status=ready applies-to=cli -->

`omega worker` claims and runs queued durable runs. See the [CLI synopsis](../cli.md#omega-worker) or, for the SDK, [durable run worker options](../../orchestration/durable-runs-options.md#workers). (`packages/core/src/runs.ts:1230-1252`)


## Synopsis

<!-- verified-by: packages/cli/src/worker-exit-code.test.ts -->
```text
omega worker
  omega worker [--run-store .omega/runs.json|.omega/runs.sqlite | --server http://127.0.0.1:8787] [--server-api-key-env OMEGA_SERVER_API_KEY] [--max-runs 1]
      [--concurrency 1] [--watch] [--idle-timeout-ms 30000] [--poll-ms 1000] [--recover-stale-after-ms <ms>] [--worker-id <id>]
      [--provider echo|chat-completions|anthropic|vertex|openai|gemini|groq|openrouter|xai|deepseek|mistral|together|fireworks|cohere|bedrock|azure]
      [--provider-id <id>] [--base-url <url> ...] [--model <name>] [--api-key-env OMEGA_MODEL_API_KEY] [--service-account <key.json>] [--project <id>]
      [--location global] [--max-turns 200] [--memory-store .omega/memory.json] [--context-store .omega/contexts.json]
      [--context-repair-policy-record-store .omega/context-repair-policy-records.json|--no-context-repair-policy] [--fail-on-idle] [--no-mcp] [--json]
```

See [Full CLI help](../cli.md#omega-worker) for the full help screen.
## Drain a queue

- **Local queue:** Submit a run with [`omega run --durable --queued`](./run.md#durable-runs), then run `omega worker`. Both commands default to `.omega/runs.json`. To use a different store, pass the same `--run-store <path>` to both commands. (`packages/cli/src/cli-main.ts:1885-1905`, `packages/cli/src/cli-main.ts:7553`)
- **Server queue:** Use `omega worker --server <url>` to claim runs from an Omega server. The worker executes them locally and reports their results back to the server. (`packages/cli/src/cli-main.ts:6062-6070`, `packages/cli/src/cli-main.ts:7526-7554`)

Without `--watch`, the worker drains up to `--max-runs` runs (default `1`) and, with no `--idle-timeout-ms`, stops at the first empty poll. With `--watch`, it has no run limit unless you set `--max-runs`, and with no `--idle-timeout-ms` it keeps polling an empty queue. `--concurrency N` dispatches up to N runs at once (default `1`). In either mode, `--idle-timeout-ms N` stops the worker at the first empty poll at least `N` milliseconds after startup. (`packages/cli/src/cli-main.ts:7624-7646`, `packages/cli/src/cli-main.ts:6222-6228`)

## Output and exit codes

The worker prints a `Dispatched` count, a `Stopped` reason, and each run's ID and status. With `--json`, read `worker.dispatched` for the count and `exit.code` for the worker's verdict. (`packages/cli/src/cli-main.ts:8922-8996`, `packages/cli/src/cli-main.ts:11174-11188`)

For a completed drain, the worker exits `0` if no run failed, including an empty queue by default. With `--fail-on-idle`, it exits `1` if it dispatched nothing. It exits `2` if any drained run has status `failed`, or if it left a queued run it would have taken because it has no provider for the run's `model`. (`packages/cli/src/worker-exit-code.ts:13-18`, `packages/cli/src/worker-exit-code.ts:46-77`)

## Providers

The worker has one model provider, and takes only the runs whose `model` it serves: the model it runs (`--model`) or its `--provider-id`. It leaves any other run in the queue, so workers with different providers can share one run store. stderr names each such run once: the first of a model at once, with the `omega worker` command that serves it, and a later one in one line when it has waited a minute; with `--json`, `exit.waitingRunIds` lists the runs. A run waits until such a worker takes it or `omega runs cancel <id>` ends it. With `--server` the server hands out the runs, and the worker sends each to its one provider, whatever its `model`.

With `--provider vertex`, `omega worker` reads a service-account key from `--service-account`, then the first non-blank value of `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` and `GOOGLE_APPLICATION_CREDENTIALS`, as the key's JSON or a path to it (a relative path is read from the working directory), the project from `--project`, `GOOGLE_CLOUD_PROJECT` or the key, and defaults to `gemini-3.5-flash` in the `global` location (`--location` picks another). With `--provider chat-completions`, repeat `--base-url` for model replicas or set comma-separated `OMEGA_MODEL_BASE_URLS`; requests use the least-busy healthy endpoint and cool down an endpoint after a failure.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Runtime, execution, or verification failure. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
