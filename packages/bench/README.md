# @omega/bench

Benchmark scoring, gates and harness tooling for Omega agents. Most people use it through the CLI's `omega bench` commands and through [`@omega/agent-harness`](../agent-harness/README.md), not directly.

It is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package.

## What is in it

- Gates that turn benchmark evidence into a pass or fail, for example `createSelfImprovementBenchmarkGateResult` (behind `omega bench self-improvement-gate`), `createSiaReferenceGateResult` and `createTauBenchReferenceGateResult`. These gates exit 1 when they fail; see [exit codes](../../docs/public-docs/reference/exit-codes.md#other-gates). For the self-improvement gate, pass `--metric` with `--min-score` or `--max-score`: without it the score bounds are ignored.
- Scorecards and the run records that `agent-harness bench` writes.
- Terminal-Bench tooling: task bindings, the official-run adapter and bridge, campaign planning and receipts.
- Four bins:
  - `omega-orchestration-overhead` measures local, stub-model orchestration overhead (see below).
  - `omega-memory-eval` runs the memory evaluation harness. It needs the benchmark datasets on disk (`--dataset-root`).
  - `omega-terminal-bench-official-campaign` drives the Terminal-Bench official campaign, which needs Docker and the Terminal-Bench harness. `omega-tui-corpus` runs the terminal-UI task corpus. Both are internal benchmarking tools.

Many `OMEGA_TB_*` environment variables configure the Terminal-Bench tooling; they are listed on the [environment variables](../../docs/public-docs/reference/env.md) page and are not needed to build or run agents.

## Orchestration overhead v2 (stub model, no network)

After a full workspace build, run on a dedicated CI/cloud worker from the repository root. These are **two separate experiments**, never one pooled overhead score:

```sh
node packages/bench/bin/orchestration-overhead.mjs --suite agentrearrange --fresh-process --out .omega/bench/agentrearrange.json
node packages/bench/bin/orchestration-overhead.mjs --suite flat --fresh-process --out .omega/bench/flat.json
# Short correctness smoke, not the published latency regime:
node packages/bench/bin/orchestration-overhead.mjs --quick --delay-ms 5 --out .omega/bench/overhead-quick.json
```

The package script is `pnpm --filter @omega/bench orchestration-overhead --out /absolute/path/report.json`.
No model keys, live API calls or provider downloads are needed. The stub returns literal **`done`**, ignoring its input, after an asynchronous timer. Each call records its agent id, input, monotonic start/end times and measured duration. Agents have no tools, memory, learning or sandbox access. Environment-configured tracing is disabled; the native bounded in-memory trace sink and workflow checkpoints remain enabled.

### A. AgentRearrange paper suite

`--suite agentrearrange` is the default. Default sizes are **8,32,128,512**, delay **10 ms**, and **five timed runs per cell**. Optional N=1000 is an extension, not a published four-shape paper point. All agents are named `a0` through `a(N-1)` in declaration order.

| Shape | Exact agent layers | Depth |
| --- | --- | --- |
| chain | `[[a0],[a1],…,[a(N-1)]]` | N |
| fanout | `[[a0,…,a(N-1)]]` | 1 |
| diamond | `[[a0],[a1,…,a(N-2)],[a(N-1)]]` | 3 |
| layered | Consecutive blocks of 8; retain a final partial block | ceil(N/8) |

For N=8, layered and fanout are structurally identical. N=20 layered has widths 8,8,4. Every adjacent pair of layers has full barrier/join semantics. Both labelled arms run every selected shape:

- **`agent-flow`** builds the shape's flow string and calls the public `createAgentFlow({ app, flow })`, then `flow.run()`. This is the real flow compiler and native workflow engine, including its non-agent input/join/output nodes, not a handwritten scheduler.
- **`raw-engine`** constructs and validates a native graph, then calls `app.runWorkflow()`. It uses complete bipartite dependency edges between adjacent layers and one non-agent final-output collector. Synthetic nodes never call the stub. JSON records the actual node/edge counts, which need not be the same as the flow compiler's linear join representation.

Each cell performs, in order: **one four-agent diamond warm-up**; a separate construction-plus-one-run memory observation; **one separately timed construction**; at least three timed executions on that newly constructed app/graph; and four individual rearrangement measurements. Call/history state resets for every execution, while the measured app, agents, graph and native trace sink are reused. Warm-up and memory-run observations are correctness checked but excluded from timing summaries. There is no concurrency cap; `maxSupersteps=2*N+4` admits the compiler's synthetic nodes even for large chains.

For each successful timed run, the paper's baseline is computed exactly as its runner does:

1. Sort stub calls by **start time**.
2. Partition by the declared layer widths.
3. Sum the **minimum measured stub duration** in each layer.
4. Set `overheadMs = wallMs - measuredBaselineMs`.

The reported median is **median of the per-run differences**, not a difference of independently calculated medians. `configuredDelayResidualMs = wallMs - delayMs * depth` is a separate diagnostic, not the paper metric. `overheadPerHopMs` divides the paper overhead by depth. Negative residuals are retained. Timing excludes construction, process launch/imports, baseline calculation and correctness checks; native execution, semantic adaptation, output collection and the active sampler are inside wall time.

**Rearrangement:** retain the app and agents; target fanout for a chain, otherwise chain. Alternate `[other, original, other, original]` on the already-built object. The `agent-flow` arm times only each `flow.rearrange(newFlowString)` call. The raw arm times replacement graph construction plus validation. Strings are prepared before the timer. JSON records all four individual timings and their median/p90, never a summed round trip; exceptions give `rearrange: null` plus an error. No model execution is timed as rearrangement, and this is not in-flight state migration.

### Semantic modes

- **`--semantic-mode all-history`** (paper default): every member sees the original task plus all earlier layers' final answers, labelled and ordered by declaration. Parallel siblings cannot see each other's answers. The native flow API passes only the prior step, so this mode is explicitly labelled **`provider-history-adapter`**: a benchmark adapter renders `{task, answers}` at the model boundary from actual completed responses. Rendering is inside wall time and outside the measured stub duration. It does not change scheduling or pretend the core flow API natively accumulates history.
- **`--semantic-mode previous-step`**: use native previous-step dataflow with no history adapter. Initial agents see the task; later agents see the preceding singleton's answer or the ordered labelled preceding parallel results. JSON labels it **`native-previous-step`**. This is a separate semantic arm, not the same work as Swarms' full history.

Both modes validate the actual input recorded at every stub call. All-history matches answer visibility and ordering, **not Swarms' byte-for-byte conversation formatting, private neighbor-awareness messages, or runtime internals**. The adapter operates after Omega's native context assembly; its added history is not native checkpoint/context-accounting state. Report that distinction rather than claiming identical implementations.

### B. Flat ConcurrentWorkflow suite

`--suite flat` measures **N independent `app.run()` calls launched together**, labelled `app-promise-all`. `Promise.allSettled` drains failures and preserves declaration-order results; it does not impose a concurrency cap. Defaults: sizes **10,50,100,250,500,1000**, stub **200 ms**, five repetitions, previous-step mode (there are no earlier steps). A four-agent independent warm-up precedes the memory observation and separately timed construction. Rearrangement is not applicable.

Here **`overheadMs = wallMs - configured delayMs`** per run; the median is therefore `median(wallMs) - delayMs`. The measured minimum stub duration is still recorded for diagnostics but is **not** subtracted. This is the November 12 flat benchmark, not the November 16 AgentRearrange four-shape experiment. We require at least three repeats even though the older post's scaling points used one.

### CLI, correctness and raw JSON

`--out` is required. Flags: `--suite agentrearrange|flat`, `--scales N,...` (`--sizes` alias), `--shapes chain,fanout,diamond,layered`, `--arms agent-flow,raw-engine`, `--repeat 5` (`--runs` alias), `--delay-ms`, `--sample-ms 5`, `--semantic-mode`, `--fresh-process`, `--quick`, `--help`. Flat admits only shape `fanout` and arm `app-promise-all`. Sizes must be distinct integers from 4 through 1000; tiny custom sizes are for tests. Repeats below three are rejected. `--quick` fixes sizes to 8,32 for paper or 10,50 for flat and repeats to three, regardless of flag order; it does not shorten the delay.

`--fresh-process` runs **each arm × shape × size cell in its own child Node process**, including that cell's warm-up, memory phase, construction and repeats. It is not one process per repetition. Children run serially and exit before the next starts. Without the flag, cells run serially in one process; that mode is convenient but does not match the paper's process isolation. The child uses this package's built bin/dist, so rebuild before running it.

Every warm-up, memory run and timed run checks:

- Exactly N stub calls, with each declared agent called once.
- Valid measured timestamps and a full barrier: no next-layer stub starts before **every** prior-layer stub has ended.
- Every agent output is `done`, and returned agent results and final outputs retain declaration order.
- Inputs obey the selected history semantics, including sibling isolation.

A failed run has `status: "failed"`, diagnostic evidence and errors, **but no wall/overhead timing fields**. The typed call-count code is `ORCHESTRATION_MODEL_CALL_COUNT`; other failures use `ORCHESTRATION_CORRECTNESS`. Any failed warm-up/memory/timed run marks the cell failed and makes its timing summary null, rather than reporting a median of survivors. The CLI writes the failed report, prints `FAILED` instead of timing numbers, then exits nonzero. Construction/process failures that prevent producing a cell still abort the invocation.

The exported `ORCHESTRATION_OVERHEAD_SCHEMA` is version **2**. One JSON document contains Node version, platform, architecture, CPU model, logical core count, checkout git HEAD (null without Git metadata), all CLI parameters, fixed protocol settings, per-cell process id, graph dimensions, construction timings, rearrangement timings, raw calls/outputs, correctness, memory and summaries. Median averages the middle pair for even K; p90 is nearest rank (the maximum for K=3 or K=5). Existing output files are overwritten after the matrix completes; remove stale files first when an aborted invocation must leave no previous report.

Export writes compact JSON incrementally with backpressure and output chunks bounded to 64 KiB, including bounded escaping of long transcript strings. The parsed schema and every transcript value are unchanged; inputs are never truncated or replaced with references. The complete report is still retained in memory before export, and fresh-process IPC is unchanged. An I/O failure rejects the command without printing a success table and can leave a partial output file; output replacement is not atomic.

### Memory and comparison limits

Cell-level `memory` samples **construction plus one run**; each execution also carries its run-only memory samples. These report **process RSS** and **V8 heapUsed** separately, with explicit byte-unit labels, baselines, sampled peaks and peak-minus-baseline deltas. They are **not Python tracemalloc-equivalent**, not per-agent allocations and not continuously observed maxima. The baseline includes imports/warm-up; shared-process mode also includes earlier cells. There is no forced GC. Explicit samples bracket synchronous construction, and interval samples run every `sampleMs`; brief peaks may be missed. Outputs, correctness evidence, native traces and checkpoints consume memory. Linux thread counts come from `/proc/self/status`; other platforms/unavailable counters report null. Sampling cost is included in timed execution.

This is an **Omega native-async semantic-equivalence arm**, not an unchanged Python replication. AgentRearrange's published adapter sleeps on threads; its Python-traced allocation metric differs from both Node memory metrics. Native context, tracing/checkpoint and output-format work also differ. Stubs cannot establish answer quality, real-provider latency/cost, distributed scaling or recovery reliability.

For a head-to-head: use the **same dedicated VM**, run the [paper runner](https://github.com/The-Swarm-Corporation/AgentRearrange-Paper/blob/2677098baa3c5dad5bf15de098af748e037016e6/benchmarks/benchmark_agent_rearrange.py) unchanged with the paper's Swarms commit `aabfa8c5715bf85834b5c91005c58a1cd4c48b43`, and keep the [November 12 flat runner](https://github.com/kyegomez/swarms/blob/c00c686ff3854306b51ad30b8d333808d7c3719a/tests/benchmark.py) and its snapshot separate. Match selected sizes, delay, repeats and semantic mode, use `--fresh-process`, retain median/p90 and raw JSON, and place methodology beside the numbers. Do not copy external published numbers into an Omega report. **No public faster-than-Swarms claim until research has reviewed the actual same-VM runs.**

Cloud verification only, after a full workspace build (the fresh-process test imports built bench code):

```sh
pnpm --filter @omega/bench build
pnpm --filter @omega/bench typecheck
pnpm --filter @omega/bench test -- src/orchestration-overhead.test.ts
node packages/bench/bin/orchestration-overhead.mjs --quick --delay-ms 5 --fresh-process --out .omega/bench/overhead-ci.json
node packages/bench/bin/orchestration-overhead.mjs --suite flat --scales 4 --delay-ms 5 --repeat 3 --fresh-process --out .omega/bench/flat-ci.json
```

### Intentional v1 test/contract changes

The nine existing tests retain their purposes, with these required changes: (1) call counts now cover both paper arms, a fixed four-agent warm-up and three repeats; (2) overhead subtracts measured layer minima, retaining configured-delay residual separately; (3) topology uses `a0…`, canonical `fanout`, a single diamond and blocks of eight (the old `wide` alias and serial diamonds are removed); (4) serialization expects schema v2, semantic labels and cell-level construction/memory; (5) quick uses K=3 and paper defaults 8,32,128,512/10 ms; (6) duplicate calls produce failed JSON records with the same typed code instead of rejecting the whole report; (7) median/p90 behavior is unchanged; (8) argument validation additionally rejects fewer than three repeats; (9) CLI smoke uses three repeats and expects eight paper cells. New tests cover exact widths, injected timings/barrier/order failures, flat residuals, rearrange-only timing, both semantic modes and child-process isolation.

## Read more

- [Benchmarking](../../docs/public-docs/production/benchmarking.md).
- [Cookbook 60 (bench your agent)](../../examples/cookbook/60-bench-your-agent/README.md), which runs without an API key on the echo model.
