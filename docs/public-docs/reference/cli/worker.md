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

- **Local queue:** Submit a run with [`omega run --durable --queued`](./run.md#durable-runs), then run `omega worker`. Both commands default to `.omega/runs.json`. To use a different store, pass the same `--run-store <path>` to both commands. (`packages/cli/src/cli-main.ts:1605-1619`, `packages/cli/src/cli-main.ts:6123`)
- **Server queue:** Use `omega worker --server <url>` to claim runs from an Omega server. The worker executes them locally and reports their results back to the server. (`packages/cli/src/cli-main.ts:6071-6079`, `packages/cli/src/cli-main.ts:6092-6124`)

Without `--watch`, the worker drains up to `--max-runs` runs (default `1`) and, with no `--idle-timeout-ms`, stops at the first empty poll. With `--watch`, it has no run limit unless you set `--max-runs`, and with no `--idle-timeout-ms` it keeps polling an empty queue. `--concurrency N` dispatches up to N runs at once (default `1`). In either mode, `--idle-timeout-ms N` stops the worker at the first empty poll at least `N` milliseconds after startup. (`packages/cli/src/cli-main.ts:6181-6203`, `packages/cli/src/cli-main.ts:6235-6241`)

- **Swarm hub:** Use `omega worker --swarm <url>` to run members of a society that `omega society run --swarm` sent to a hub. When the worker cannot reach its model (a refused connection or key, no credit, a rate limit or a gateway that is down), it gives its members back to the hub, says so once on stderr and takes no more. It then tries the model with one member after a wait that starts at 1 second and doubles up to 60, and goes on by itself when the model answers. A member given back uses none of its runs, and another worker may take it at once. A member whose request was cut off, or ended in a gateway's timeout (504), fails with that error: the model may have read the request, and another one could be paid twice. When this is the only worker and its model never answers, its members wait until the run's time limit, and `omega society run` names the model's error. A gateway that answers 502 or 503 is taken as down, so it can get the same member's request again until then. A member that keeps getting a rate limit or a gateway error while the model answers others fails with that error; when it is the only member left, after about two minutes, unless another worker can take it. A refused key, no credit or an unknown model does not heal by itself: when no other worker that could run the member is there for 30 seconds, the member fails with the model's error, and `omega society run` shows it.

## Output and exit codes

The worker prints a `Dispatched` count, a `Stopped` reason, and each run's ID and status. With `--json`, read `worker.dispatched` for the count and `exit.code` for the worker's verdict. (`packages/cli/src/cli-main.ts:9029-9103`, `packages/cli/src/cli-main.ts:9195-9205`)

For a completed drain, the worker exits `0` if no run failed, including an empty queue by default. With `--fail-on-idle`, it exits `1` if it dispatched nothing. It exits `2` if any drained run has status `failed`. (`packages/cli/src/worker-exit-code.ts:13-18`, `packages/cli/src/worker-exit-code.ts:45-73`)

## Providers

With `--provider vertex`, `omega worker` reads a service-account key from `--service-account`, then the first non-blank value of `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` and `GOOGLE_APPLICATION_CREDENTIALS`, as the key's JSON or a path to it (a relative path is read from the working directory), the project from `--project`, `GOOGLE_CLOUD_PROJECT` or the key, and defaults to `gemini-3.5-flash` in the `global` location (`--location` picks another). With `--provider chat-completions`, repeat `--base-url` for model replicas or set comma-separated `OMEGA_MODEL_BASE_URLS`; requests use the least-busy healthy endpoint and cool down an endpoint after a failure.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Runtime, execution, or verification failure. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
