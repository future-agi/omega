# RSI demo, part b: keep the best instructions only when they clear a bar

This demo uses `omega optimize` as it ships. It scores several versions of a support agent's
instructions against one eval suite. The best version is kept only when its score clears a bar
you set. If no version clears the bar, the current version stays, and the command exits 1, so CI fails.

Nothing here is a new product feature. The demo runs the built `omega` CLI
(`packages/cli/dist/index.js`) on a scratch copy of `project/`.

## What it shows

The agent is "Brightdesk support", for a made-up team chat app. The model comes from the
environment: any model on an OpenAI-compatible endpoint, or `claude-sonnet-5-5` on an Anthropic
endpoint (see [Run it live](#run-it-live)). The specs in `project/` name `anthropic:claude-sonnet-5-5`.
The demo sets each spec's `model` to the provider id of the route it uses, in its scratch copy.

- `project/omega.eval.json`: 10 support questions. Each answer must contain one exact fact, such
  as `30 days`, `Settings > Billing` or `security@brightdesk.example`. The judges are
  `output.contains` checks, so no judge model is used.
- `project/omega.agent.json`: the current instructions. They state none of the facts.
- Every version, current and new, has one rule about addresses: any URL, email address or hostname
  must use the reserved example domain `brightdesk.example` (RFC 2606), never another domain, and only
  the links and addresses written in the instructions. Brightdesk is made up, but `brightdesk.com` may
  belong to a real company: in a recorded live run, a model invented `billing@brightdesk.com` and
  `status.brightdesk.com`. The rule keeps the facts the same, and the suite and bar are unchanged.
- `project/candidates/`: three new versions.
  - `billing-facts`: 4 of the 10 facts. Clearly weaker.
  - `most-facts`: 8 of the 10 facts. It scores high but misses a bar of 0.90.
  - `all-facts`: all 10 facts. The best version.
- The bar is in each plan's `constraints`: `minScore 0.9`, `minImprovement 0.1`. With
  `requireAllPassed: false` and `maxFailedSuites: 1`, the score is the only bar.
- A score clears the bar when it is at least the bar: `omega optimize` marks a candidate failed
  only for `score < minScore` (`packages/core/src/optimization.ts`), so 0.90 clears a bar of 0.90.
  `omega optimize` exits 0 when the selected version passed its constraints, and 1 when it did not
  (no version cleared the bar, so the current one stays selected and fails).

The demo prints one line per step:

1. Setup: the agent, the suite size and the bar.
2. Run 1 (`run-1.optimize.json`) scores `current`, `billing-facts` and `most-facts`, 2 repeats per
   question. The line shows the number of model calls, so you can see the repeats ran.
3. Bar check: `most-facts` scores high but stays under 0.90, so it is not selected.
4. Run 1 decision: no version clears the bar. `current` is kept. `omega optimize` exits 1.
5. Run 2 (`run-2.optimize.json`) adds `all-facts` and scores all 4 versions.
6. Run 2 decision: `all-facts` clears the bar and is selected. `omega optimize` exits 0.
7. Check: `omega eval` runs the suite on the selected spec once more. The spec is copied over
   `omega.agent.json` only when that score also clears 0.90 (score >= 0.90). `omega eval` exits 0
   only when every case passes and 1 when one fails, so the demo reads the score from `--json` and
   applies the same bar. The line prints both: in the recorded run the check scored exactly the bar,
   `0.90 (9/10; exit 1: 1 case failed)`, then `0.90 = 0.90, kept as omega.agent.json`.

The last line prints the number of model calls. The demo stops at 300 calls.

## Commands

Build the CLI once:

```sh
pnpm install
pnpm --filter @omega/cli... build
```

### Replay

Replay the recorded run. This needs no network and no key:

```sh
node --import tsx examples/demos/rsi-b/demo.ts --replay
node --import tsx --test examples/demos/rsi-b/demo.test.ts   # the same, with assertions
pnpm test:demo-rsi-b                                         # the same, as a root script
```

Replay needs `fixtures/live-run.json`. If it is missing, record a live run first.

### Run it live

Set one group of variables. The demo passes only the key variable's name to omega
(`--api-key-env`), never its value.

| Provider | Variables |
| --- | --- |
| `chat-completions` | `OMEGA_MODEL_BASE_URL` (for example `https://api.openai.com/v1`), `OMEGA_MODEL`, and `OMEGA_MODEL_API_KEY` unless a relay adds auth |
| `anthropic` | `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, and optionally `OMEGA_DEMO_MODEL` (default `claude-sonnet-5-5`) |

The demo uses `chat-completions` when `OMEGA_MODEL_BASE_URL` and `OMEGA_MODEL` are set, and
`anthropic` otherwise. `--provider anthropic|chat-completions` picks one.

```sh
node --import tsx examples/demos/rsi-b/demo.ts --live
```

`--live` rewrites `fixtures/live-run.json` with the replies from that run. If a call fails, the
demo stops at once and prints the HTTP status. It never prints the error body.

### Record the video

One command builds the CLI, runs the demo live, writes the fixture, checks its domains, runs the
replay test, and records the video:

```sh
examples/demos/rsi-b/record.sh <out-dir>
```

It writes `demo.cast`, `demo.gif`, `demo.mp4` and `transcript.txt` to `<out-dir>`. It also updates
`fixtures/live-run.json` and `demo.cast` here. It needs Node 22, pnpm and python3. It installs
asciinema 2.4.0 with pip into `<out-dir>/.tools`. It uses agg and ffmpeg from your `PATH`, and on
Linux x86_64 downloads them into `<out-dir>/.tools` when they are missing. It downloads the DejaVu
Sans Mono 2.37 font there once, so the video does not depend on system fonts. The agg, ffmpeg and
font downloads are checked against pinned SHA-256 digests. The recording shows only the demo command and its output.
Before it keeps any file, it checks that the key's value is not in it.

Before the replay test, `record.sh` runs the domain check (`fixture-domains.ts`) on
`fixtures/live-run.json`. Every hostname and email domain in the model's replies (message text,
refusals and tool call arguments) must end in `.example`, `.test` or `.invalid`, or be `localhost`.
For each other domain it prints `FIXTURE-DOMAIN-REFUSED <domain>` (the domain only), moves the
fixture to `<out-dir>/live-run.refused.json`, and exits non-zero, so nothing from that run is left to
commit. A clean fixture prints `FIXTURE-DOMAINS-OK <n> replies`; `record.sh` keeps the fixture only on
that line, so a check that did not run refuses the fixture too. File names such as `invoice.pdf` are
not hostnames, unless they sit in a URL or an email address. Record again; the instructions' address rule makes this rare, but one live run is one sample.
`demo.test.ts` runs the same check on the committed fixture.

```sh
node --import tsx examples/demos/rsi-b/fixture-domains.ts examples/demos/rsi-b/fixtures/live-run.json
```

The video lasts 60 to 90 seconds. While a command runs, the demo shows its model call count only
when the count reaches a multiple of 20, and agg caps every pause at 1 second, so a slow step does
not fill the video. `record.sh` then picks one playback speed from the capped length (never below
0.2) and warns when the video still falls outside 60 to 90 seconds.

Each step runs a shipped command. In a project of your own, they look like this:

```sh
omega optimize --plan run-1.optimize.json --repeats 2 --selected-out selected.agent.json \
  --provider anthropic --provider-id anthropic:claude-sonnet-5-5 \
  --base-url "$ANTHROPIC_BASE_URL" --model claude-sonnet-5-5 --api-key-env ANTHROPIC_API_KEY
echo "exit $?"   # 1: no version cleared the bar, and selected.agent.json is the current spec

omega eval --spec selected.agent.json --suite omega.eval.json \
  --provider anthropic --provider-id anthropic:claude-sonnet-5-5 \
  --base-url "$ANTHROPIC_BASE_URL" --model claude-sonnet-5-5 --api-key-env ANTHROPIC_API_KEY &&
  cp selected.agent.json omega.agent.json
```

With `&&`, the spec is kept only when `omega eval` exits 0, that is when every case passes. That is
stricter than the demo's rule (score >= 0.90): on the recorded 9/10 the demo keeps the spec, and this
line would not.

## How live and replay work

The demo starts a small relay on `127.0.0.1` and points omega's `--base-url` at it.

- `--live`: the relay forwards each call to the endpoint, counts it, and passes the reply to omega
  unchanged. The auth header is forwarded in memory only. No header is recorded.
- The fixture keeps each reply in the endpoint's wire format (Anthropic Messages events, or
  chat-completions `data:` chunks), cut to what replay needs: message content, tool calls, the
  finish or stop reason, refusals, and token counts. It drops model reasoning, the provider's
  name, the response id and the cost. Where the model reasoned, the reply keeps the placeholder
  `[omitted]`, so omega takes the same path on replay. `demo.test.ts` checks the fixture for all
  of this.
- A reply that reports an error, as an HTTP error or inside a 200 stream, stops the live run. It
  is never recorded.
- Each recorded exchange names its request by `requestDigest`: `sha256:` and the 64-hex sha256 of
  the request's model, system prompt, messages and tools, without any reasoning. One value in a
  request is new on every run: the memory id (`mem_<uuid>`) that omega's `remember` tool returns
  when the model calls it. The digest numbers those ids (`mem_<1>`, `mem_<2>`) inside tool results
  and counts everything else. An older fixture with a bare-hex `key` per exchange still replays
  with `demo.ts --replay` (its digest is taken from the stored request body), but `demo.test.ts`
  checks the fixture's `requestDigest` fields, so commit only a fixture recorded in the new format.
- `--replay`: the relay answers each call with a recorded reply for the same digest, and only for
  that digest. Copies of one request (the repeats) get its replies in the order the live run sent
  them; different requests can come in any order. A request with no recorded reply left fails the
  step and names the call and the digest. A recorded reply that replay never asks for fails the run.

## Limits

- A person writes the candidate instructions. `omega optimize` scores them and picks one. It does
  not write or rewrite instructions.
- A person decides to ship. The demo copies the selected spec over `omega.agent.json` in a scratch
  directory. In a real project, that change goes through review and your release gate.
- `--replay` and the test use replies recorded from one live run, with reasoning and metadata
  removed. They show what omega does with those replies. They do not show what the model does today. If omega changes the requests it
  sends, replay stops matching and the test fails, so you need to record again with `--live`.
- One live run is one sample. Repeats (2 per question) reduce, but do not remove, model variance.
  A live run can score differently, and then a step can print FAIL.
- The suite is 10 made-up questions with exact-text judges. It shows how the bar works. It is not
  a benchmark and says nothing about answer quality beyond those 10 facts.
- One model serves every version, so the demo compares instructions, not models.
- Not shown: simulations, workflow optimization (`omega workflow optimize`), model judges, and
  governed proposals (`omega experiment run`).

## Files

| Path | What it is |
| --- | --- |
| `demo.ts` | The demo: relay, the three omega commands, one line per step |
| `demo.test.ts` | Runs `--replay` end to end and checks every step; also records and replays a run on a scripted endpoint on `127.0.0.1` (a `remember` call, repeated requests), and tests the domain check (a stub that writes `brightdesk.com` is refused) |
| `record.sh` | Build, live run, fixture, domain check, replay test and video, in one command |
| `fixture-domains.ts` | The domain check: refuses a fixture whose replies name a domain that is not reserved |
| `project/` | The agent, the suite, the candidates and the two plans |
| `fixtures/live-run.json` | Replies recorded from the live run, written by `--live` or `record.sh` |
| `demo.cast` | asciinema recording of `demo.ts --replay` on `fixtures/live-run.json`, with `record.sh`'s terminal size, title and idle limit (no model call; `record.sh` writes a recording of the live run here instead) |
