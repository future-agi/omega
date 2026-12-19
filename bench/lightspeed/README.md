# Lightspeed measurements

Internal measurement scripts that count what Omega does at start-up and on its hot paths, so a change can be compared with its merge base. Every result is a deterministic fixture: no secret is used and no request leaves the process for a model provider.

No speed claim is made from these scripts or from their CI job. Their numbers are for comparing two commits on the same runner, not for publishing.

## The scripts

| File | What it measures |
| --- | --- |
| `startup-syscalls.mjs` | What `omega --version` and `omega --help` do at start-up: the file and process system calls counted with `strace -c` (Linux only), with wall time as info. |
| `fanout-cpu.mjs` | One input, N parallel agent nodes and one output on a zero-latency stub model, one fresh child process per size: model calls, checkpoints, steps and trace events, with CPU time, peak RSS and wall time as info. |
| `prompt-prefix.mjs` | How much of each request body stays byte-identical across a scripted multi-turn conversation, with memory off and on, as serialized and in each provider's cache order, and for each recall-placement arm (see below). The real Anthropic Messages and OpenAI Responses adapters build the requests and a recording fetch answers them in the process. |
| `run-all.mjs` | Runs the three scripts above, each in its own child process with `--json`, and writes one document. |
| `compare.mjs` | Compares two `run-all.mjs` documents and prints a markdown report. |

The `*-lib.mjs` files hold the pure helpers of each script; they and every `*.test.mjs` import no workspace package. Each measurement script's header comment says exactly what it counts and how. Every measurement script exports `measure(options)` and, run directly, prints a short table, or with `--json` exactly one JSON object:

```json
{ "name": "...", "counters": { "...": 0 }, "info": { "...": 0 }, "notes": ["..."] }
```

## Counters and info values

- `counters` are meant to be deterministic: counts, byte sizes and 0/1 flags that should come out the same on every run of the same commit. That is not confirmed yet (trace event counts can depend on timing, and `strace -f` counts include Node's own threads): the first CI runs must show two runs of one commit agree before a later comparison gates on any counter. `compare.mjs` marks each counter that differs between the two commits.
- `info` values are noisy: wall time, resident memory, CPU time. They are reported in a separate "Informational (noisy)" table and are never gated.

`run-all.mjs` writes `{ commit, node, platform, results, failures }`. A script that exits non-zero, times out or prints anything but one valid measurement is listed under `failures` with its exit code and the tail of its stderr; the other scripts still run.

## Recall placement arms (`prompt-prefix.mjs`)

The runtime renders the recalled memory pack into the system message: `renderSystem` in `packages/core/src/runtime.ts` joins the agent instructions, skill guidance, `renderContextPack(pack)` and learned procedures with blank lines, and the result is the first message of every request. The pack's heading, `Memory context (<version id>, estimated <n> tokens):`, changes whenever the pack does. `recall-arms.mjs` holds request-body rewrites that simulate where a runtime change could put the pack instead. They run inside the recording fetch, before a request is recorded, and every arm of a scenario rewrites the same requests of one run, so the arms compare the same recalled content:

| Arm | Rewrite |
| --- | --- |
| `main` | None: the body as the adapter built it. |
| `static-prefix-breakpoint` | Anthropic only (reported as `n/a` on OpenAI): the system block is split into a static block, which takes the block's `cache_control`, and an unmarked block holding the pack. |
| `recall-before-input-kept` | The pack leaves the system text and goes, fenced as `<recalled-memory>...</recalled-memory>`, before the latest user turn: a text block before the user's text on Anthropic, a user input item before the user's item on OpenAI. Each user turn keeps the first pack it carried, on every later call of that turn and on every later request, counted by user turn index. |
| `recall-at-tail-ephemeral` | As above, but only the latest user turn carries a pack, this request's. |
| `recall-after-input-ephemeral` | Only the latest user turn carries this request's pack, after the user's input: the last content block of that user message on Anthropic (unmarked, so the adapter's marker stays on the user's own block, as it does for a reminder block), a user input item after the user's item on OpenAI. |
| `stable-heading` | The pack stays in the system text, and its heading loses the version id and token estimate (`Memory context:`). |

`static-prefix-breakpoint` keeps the `renderSystem` order: the text before the pack, then the pack, then any text after it (the `Learned procedures:` section), as separate blocks. It leaves a request whose pack opens the system text unchanged. The other cutting arms leave the text before and after the pack in the system text, joined by a blank line.

The pack is found by its heading (`Memory context (...)` from the default renderer, or `Memory context:` from the evidence renderer and a digest-only pack) at the start of the system text or after a blank line. It runs to the `Learned procedures:` section or to the end of the text. A request without a pack is sent unchanged, and `<arm>RecallFound` counts the requests that had one. User turns are counted without the user messages that hold only tool results and `<system-reminder>` turn hints. Memory-on scenarios run every arm, and memory-off scenarios run `main` only, as the reference. Arm keys are `<scenario>Arm<Name>`, for example `anthropicMemoryOnArmRecallBeforeInputKept`.

Two checks guard the cut, both counters:

- `<arm>StaticMismatch` counts found packs whose cut does not leave exactly the agent instructions. The bench agent has no skills and no learned procedures, so `renderSystem` gives the instructions, a blank line and the pack.
- `<arm>SystemUnrendered` counts requests whose text holding the pack (the Anthropic system block, or the OpenAI `instructions`) is not the runtime's rendered system message for that turn (the first system message of the run's messages). Other system text that an adapter joins after the pack would otherwise be moved with it. `<arm>FirstUnrendered` (info) describes the first such request, with an excerpt from where the two differ; the `Measured` 0 note for a `StaticMismatch` does the same.

A memory-on arm other than `main` that finds no pack in any request reports `<arm>Measured` 0, and so does an arm that cuts the pack out with a `StaticMismatch` above 0. `run-all.mjs --verify` then fails. The structural values are counters: `Measured`, `Requests`, `Pairs`, `UnparsedPairs`, `DecisionPairs`, `RecallFound`, `Rewritten`, `StaticMismatch`, `SystemUnrendered`. The content values are info, because recalled content can vary from run to run: `SystemIdentical`, mean and min `CacheDecisionRatio`, `CacheDecisionToolsFirstRatio`, `CacheReusableRatio` and `CacheLookbackRatio`, `MeanPrefixRatio`, the per-pair ratio lists and `Verdict`. The memory-off `main` arm reports every value as a counter.

### Cache-order counters

The raw byte prefix compares bodies as serialized, which is not the order a provider caches in. `cacheSegments` in `prefix-lib.mjs` serializes a body in cache order, one JSON segment per block. `cache_control` is left out of the bytes and kept only as the offset where its block ends.

The decision measure is `cacheDecision`. The other cache values are reported and do not decide anything.

- Anthropic Messages: tools, then system blocks, then each message's content blocks (a string is one text block). `cacheDecision` is `cacheLookback`: the largest `cache_control` offset of the earlier request (where it wrote a cache entry) up to which both serializations are identical, with a `cache_control` block of the later request at most 20 blocks after it. The adapter relies on that lookback window when it moves the last-message marker forward each turn. `cacheReusable`, not deciding, is the largest offset that is a `cache_control` offset of both requests and up to which both are identical; it stops at the system block on every new turn. `cacheDecisionToolsFirst` equals `cacheDecision`, because the Anthropic order is documented.
- OpenAI Responses: the order the Responses API caches in cannot be read from this repository, so two are measured: `instructions`, then tools, then input items (`cacheDecision`), and tools, then `instructions`, then input items (`cacheDecisionToolsFirst`). Each is the longest identical prefix cut back to whole blocks, so a match that stops inside the `instructions` string counts none of it. `cacheReusable` and `cacheLookback`, not deciding, are the byte prefix in the first order, an upper bound.

A pair whose earlier request carries no `cache_control` (an Anthropic conversation's first request without tools) wrote no cache entry. The decision values leave it out, and `<arm>DecisionPairs` counts the pairs they cover. Every other value covers all pairs.

`recall-before-input-kept` and `recall-at-tail-ephemeral` put the pack before the user's text, inside the earlier request's last-message cache entry. On Anthropic `recall-at-tail-ephemeral` drops that pack on the next request, so it reuses at most the tools and system blocks by construction. `recall-after-input-ephemeral` puts the pack after the marker, so the earlier entry holds no pack. Pairs are consecutive requests only, so an entry written by an older request is not counted.

Ratios divide by the later request's serialized bytes. These are request-byte measures only. They ignore minimum cacheable lengths, token counts, cache lifetime and eviction, and every other body field (`model`, `tool_choice`, `thinking`, `prompt_cache_key`). The fixture prompts are far shorter than real ones. No model answers, so these counters say nothing about answer quality.

### Decision rule

Fixed before the first CI run of the arms. It decides whether moving the pack keeps the request bytes reusable in the cache order above. It is not a measurement of a provider's cache, and not a speed result.

Per provider, the reference is the same run's memory-off `main` arm. A memory-on arm meets the rule when both of these hold:

1. Its mean decision ratio (`MeanCacheDecisionRatio`: Anthropic `cacheLookback`, OpenAI the block-aligned prefix) is at least the reference mean minus 0.05.
2. Its minimum decision ratio is at least the reference minimum minus 0.05.

Values are compared in thousandths. On OpenAI the rule must hold in both assumed orders (`CacheDecision` and `CacheDecisionToolsFirst`); if it holds in one only, the arm is UNDECIDED.

The arm is also UNDECIDED, whatever its ratios, when any of these is true:

- `RecallFound` is below the number of requests after turn 1 (`Requests` minus `turn1ModelCalls`). A pack on turn 1 as well does not count against the arm. Only a pack found in no request at all also sets `Measured` to 0.
- `StaticMismatch` or `SystemUnrendered` is above 0.
- The arm has no decision pair.

`<arm>Verdict` (info) gives the outcome with the numbers it compared: `rule met`, `rule not met`, `undecided: ...`, or `n/a: no memory-off main reference` when the memory-off scenario was not measured or has no decision pair.

The two sides are not built alike, and the rule does not correct for it:

- On Anthropic the memory-off conversation offers no tools, so its first request carries no `cache_control`. That pair is not in the reference, which then has one decision pair fewer than the turns would give.
- A memory-on conversation is offered the working-memory tool, so its requests carry a tools block that the memory-off ones do not, and every memory-on ratio includes those bytes. `DecisionPairs` shows how many pairs each side's values cover.

## Run locally

From the repository root, after an install and a build:

```sh
pnpm install --frozen-lockfile
pnpm -r --sort build
node --test bench/lightspeed/*.test.mjs
node bench/lightspeed/run-all.mjs --out .omega/bench/lightspeed/head.json
```

Run one script on its own with `node bench/lightspeed/fanout-cpu.mjs` (a table) or `--json`; `fanout-cpu.mjs` also takes `--sizes 100,512,1000`. `startup-syscalls.mjs` needs Linux with `strace` installed for its syscall counters; elsewhere it reports `strace_available: 0` and a note.

To compare two commits, run `run-all.mjs` in a checkout of each (copy this directory into the older one if it does not have it), then:

```sh
node bench/lightspeed/compare.mjs --base base.json --head head.json --out compare.md
```

`compare.mjs` exits 0 whatever the values are, and 2 only when an input cannot be read. When the merge base has a note HEAD does not, the report lists it after HEAD's notes with a `base:` prefix. `run-all.mjs --verify head.json` exits 1 when the document lists a failure, or when a result shows a script ran without measuring: a counter ending in `Measured` that is 0, or a `startup-syscalls` result whose `<cmd>.exit_status` is not 0 or that, on Linux, has `strace_available` 0 or lacks a `version.*` or `help.*` file or process syscall counter.

The tests (`*.test.mjs`) need no install and no build.

## In CI

`.github/workflows/lightspeed-perf.yml` runs on a pull request that changes `bench/lightspeed/`, `bench/fan-out-overhead/` (which `fanout-cpu.mjs` imports), `packages/core/`, `packages/cli/`, `packages/memory/`, `pnpm-lock.yaml` or the workflow itself, and on a manual dispatch. It is not a required check. On `ubuntu-24.04` it:

1. installs `strace` and runs the tests in this directory;
2. installs and builds the workspace and runs `run-all.mjs` into `head.json`;
3. adds a git worktree of the merge base, copies this directory from HEAD into it, installs and builds it, and runs `run-all.mjs` there into `base.json`. A pull request uses the merge base with its base branch. A manual run uses the `base` input when given, else the merge base with `main`; when that is HEAD itself (a run on `main`), it uses `HEAD^`;
4. writes the `compare.mjs` report into the job summary;
5. fails if a script failed on HEAD or its result shows it measured nothing (`run-all.mjs --verify`; a failure on the merge base only is listed in the report);
6. uploads `head.json`, `base.json` and `compare.md` as the `lightspeed-perf` artifact.

A changed counter or info value never fails the job.
