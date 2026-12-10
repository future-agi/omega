# Omega self-improvement, end to end: one agent, five steps

This demo follows one support agent from its first build to a living agent that keeps improving in
production. It runs as one command and prints a `STEP n of 5: <name>` header before each step, a few
plain lines during the step and one result line after it (`RESULT of step n: ...`). Every printed line is
wrapped at a word boundary to 110 columns (the recording is 140 wide). On a terminal each step starts on a
cleared screen, so its header stays at the top; step 5 starts a second screen with its header printed
again. An end card sums up the run, one item per line. It adds no product code: every step
wires shipped `@omega/core` functions or the shipped `omega` CLI together. It is built from the
RSI building-block demos a, b, c and e (`lane/research/rsi-demo-*`), and uses the recording and
replay rules of demo d.

> [!NOTE]
> **Status: the keyless rehearsal passes, and the live recording has not run yet.** The whole
> journey passes `--live` against the local scripted stub (`stub-model.ts`, not a model), then
> `--replay` of that capture, and `record.sh <out-dir> --stub` runs the whole one-command pipeline on that
> stub. No stub output is committed. `fixtures/live-run.json` and
> `journey.cast` are written by `record.sh` on a machine that has a model route.

## The journey

The agent is the Brightdesk support agent. Brightdesk is a made-up company on the reserved example
domain `brightdesk.example`. The agent answers refund, payment and account questions. The screen uses
one word for each thing: "the support agent", "the 4 payment articles" (the help articles `search_kb`
times out on) and "payment questions" (the cases about payments). Its eval suite has 14 cases: 8 fit
cases to learn from and 6 held-out cases to gate on. The held-out set has 1 account question, 2 payment
questions, 2 questions about Brightdesk's own policy and 1 refund-deadline question. The fit set has
the same mix with 4 policy questions: one per fact of the 2 policy rules no held-out case asks about
(`FIT_POLICY_RULE` in `agent.ts`), chosen by what they test, not by any score. A case passes when the answer contains the case's fact. A deadline answer counts only
when the agent got the date from a deadline tool, because its instructions forbid date math in its
head.

| Step | Caption | What happens | Shipped API or command |
| --- | --- | --- | --- |
| 1 | Build a support agent and measure it | The agent has one tool, `search_kb`. The payment articles in the knowledge base time out (and only they do), whichever question looks one up. The agent runs on the 6 held-out cases, and both payment questions fail. A line says why `search_kb` errored: it is built to time out on the payment articles, and it names each run that looked one up (a model may also look up a payment article for a policy or deadline question). The step prints the baseline score and what comes next. | `runAgent`, `tool` |
| 2 | A failing tool gets a fallback the proposer picks from the registered tools | The step opens with a plain line explaining what it will do, then runs the 8 fit cases with a trace (a log of each call). On the fit cases, `search_kb` fails with the same error several times (one run can call it more than once, so the step prints both counts). Omega counts the failures in the trace against the proposer's threshold (`toolFailureThreshold`, 2) and uses failed-call evidence (`toolFailureEvidenceFromRun`: the error and the argument names) to propose 1 change to the agent's spec (its saved settings): adding a fallback tool to its `tools` list (the tools the agent may call). With live selection (`criteria.fallbackSelection: "live"`, OME-1164), omega scores the registered tools (`options.availableTools`, here `search_kb` and `search_faq_cache`) against the failed calls in code (no model call), and prints the chosen tool, its fit, the proposal's own `reason` verbatim, and the `tools` diff. If live selection proposes nothing for a take, the step falls back to the operator's backup tool map (`search_kb -> search_faq_cache`) and says so. The `omega learning` CLI flow on the same trace makes learning artifacts (the product's name), which are not part of the measured agent. The candidate runs on the held-out cases; the step names the cases that now pass, notes that the gain comes from the added fallback rather than the learning artifacts, and says from each run why the others still fail. The gate promotes it only with no regressions and a net gain of at least 1 held-out case, then prints the before and after spec hashes. During long waits (when paced), progress lines name what is running and how far along it is (fit or held-out answers scored, or step-2 CLI commands done with no model call), updating one line in place on a TTY or printing at most one line per 15 s otherwise. | `InMemoryTraceSink`, `deriveAgentSpecModificationSignalsFromTrace`, `toolFailureEvidenceFromRun`, `proposeAgentSpecModification`, `applyAgentSpecModification`, `omega learn gate` |
| 3 | omega optimize --generate writes new instructions; the gate decides | The step opens with a plain line explaining what `omega optimize --generate` (OME-1163) does: each round a proposer model reads the current best instructions, the fit cases they fail and each judge's feedback (`Output did not match /<fact>/`, from an `output.regex` judge matching the fact text with the same letter case), and writes improved instructions. Bounded and seeded: `--rounds 2 --candidates-per-round 2 --max-calls 4 --budget-usd 0.5 --seed 128` (the dollar bound only when omega has a price for the model; else `--max-calls` bounds the run and the screen says so). The bar is a rule printed before any score: adopt a version only if it passes at least 1 more fit case than the current instructions (`minImprovement`, half of one fit case). Every version is scored on the 8 fit cases only (no case is in both sets), in the CLI, which cannot load this demo's lookup tools, so it scores the instructions alone. Before starting, the screen states that it is scoring the current instructions and up to 4 new candidate versions written by the proposer model during the run, with at most 56 model replies (proposer calls plus agent answers). During long waits (when paced), progress lines report what is running and how many of at most 56 model replies (answers + proposals) have arrived, updating one line in place on a TTY or printing at most one line per 15 s otherwise. After the run, the screen shows the baseline fit score and bar, each round's candidate fit scores and best so far, each new best's diff against the current instructions (at most 3 lines), where the run stopped, the reply breakdown (proposer calls plus agent answers), and the selection (`picked <id>: <m>/8 vs current <k>/8 on the fit cases`, attributing it to the proposer in this run, or `picked current` if none cleared the bar). It then shows the held-out cases (the plan's `heldOutEvalSuites`, run once after selection on instructions alone, not used in it), notes if the picked version pasted fit-case facts into its instructions, and prints one plain gate decision line saying whether the gate adopted it or kept the current instructions and why. The agent adopts the selected instructions only when the gate promotes them, and is then measured with its tools on the held-out cases; otherwise it keeps its current instructions and tools. The proposer learns only from fit feedback, so it cannot learn a policy rule that only a held-out case asks about; on the stub, the gate keeps the current instructions. | `omega optimize --generate` |
| 4 | The agent forges a tool it is missing | The step shows the failing deadline case's delivery date and the rule. The tool forge has a model write a `refund_deadline` tool, its tests and its input schema; the screen says the tests are the model's own. The forge runs each test in a separate node process. A broken copy of the accepted code fails the same tests and is refused; the original code, forged again, is adopted. The accepted tool makes the failing deadline case pass, and the script checks its date against its own reading of the rule. | tool forge (`@omega/core`) |
| 5 | Keep improving in production | The step opens with a plain line introducing living agent v0 (a served version that logs graded answers) and what the step will do. On day 1, v0 serves 7 graded production questions; an improvement cycle reads the graded failures and builds a candidate adding Brightdesk's operator-supplied closed-account rule. The candidate ships as v1 only when it wins on held-out replay (11 never-served questions) and loses none of v0's passes; the screen explains the gate's probability estimate and prints v1's spec diff against v0. On day 2, v1 serves 7 other graded questions (day 1 and day 2 are different batches, and the screen says so), with 3 answers carrying a scripted demo complaint (`"slow answer"`) that triggers the next candidate. Step 5 splits into two 30-row screens: after day 2 it starts a second screen with a `STEP 5 of 5` `(continued)` banner and a `promotion context:` line summarizing v1's promotion from v0, so both the banner and the promotion context stay visible alongside `RESULT of step 5:` in a 30-row frame. On screen 2, a candidate that drops its tools to save calls is a real tool removal: its agent spec's `tools` field is `[]`, so no tool is registered and the model cannot call one (spec changes only add, so the demo empties the `tools` list itself; the cycle adds a note saying it has no tools). It is gated the same way (reusing v1's held-out answers): the step names the held-out questions that need a tool, counts each version's tool calls on the replay (the candidate's must be 0), names the ones the candidate loses, says why any of them is not lost, and prints the gate's decision. Then a deliberately regressing candidate, captioned as such, takes back the closed-account rule v1 learned: the step prints the held-out questions it would lose, the anti-forgetting gate refuses it, and v1 keeps serving (0 versions added). Each gate decision is one phrase, such as `refused: no gain over v1` or `refused: loses 5 questions v1 passes`. During long waits (when paced), progress lines name what is running and how far along it is (production answers scored, or held-out replay answers in), updating one line in place on a TTY or printing at most one line per 15 s otherwise. Last, a labelled rollback demonstration: v1's hash, the rollback to v0 and v0's hash, then v1 restored with its hash, so the run ends serving v1. | `deployAgent`, `AgentExperienceStore`, `runImprovementCycle`, `makeHeldOutReplayer`, `evaluatePromotion`, `rollback` |

The end card prints the score on the 6 step-1 support questions at the first and last step, says that
step 5's gate uses its own 11 held-out questions (those 6 plus 5 closed-account questions), every gate on its own line with
`passed` or `refused` (and why), and the rollback demonstration. Then the limits, one per line, and the
commands a newcomer can run next.

## Record it

One command builds the packages, runs the journey live while asciinema records it, saves the replies
to `fixtures/live-run.json`, checks the fixture's domains, runs the replay test, and renders a GIF and
an MP4. The build step builds `"@omega/cli..."` only (the CLI the demo runs and its workspace dependencies) and writes the install and build output to `<out-dir>/build.log`; when the build fails it prints the last 40 lines and `BUILD-FAILED <package>` and stops.
Run it from the repository root, in a shell that already has the model route variables:

```bash
sh examples/demos/rsi-journey/record.sh <out-dir> [--provider=anthropic|chat-completions] [--model=<id>]
```

| `--provider=` | Environment variables | Model |
| --- | --- | --- |
| `chat-completions` | `OMEGA_MODEL_BASE_URL` and `OMEGA_MODEL`, plus `OMEGA_MODEL_API_KEY` unless a relay adds the credential | `OMEGA_MODEL`, or `--model=<id>` |
| `anthropic` | `ANTHROPIC_BASE_URL`, and `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` | `claude-sonnet-5-5`, or `--model=<id>` |

Without `--provider`, the demo uses `chat-completions` when `OMEGA_MODEL_BASE_URL` is set, and
`anthropic` otherwise. When a variable is missing, `--live` exits with code 3 and prints
`NEEDS-MODEL-ROUTE: set <names>`. The demo never prints or stores a key.

The script needs Node 22, pnpm, asciinema, agg, ffmpeg, curl, and unzip or python3. `ASCIINEMA`,
`AGG` and `FFMPEG` can name the binaries. It does not use system fonts: it downloads DejaVu Sans Mono
2.37 once, checks the zip's SHA-256, keeps it in `.omega/demo-tools/` (ignored by git) and passes it
to agg. When every step passes, the cast is copied to `journey.cast`. Commit that file and
`fixtures/live-run.json`. The live run writes its fixture to `<out-dir>/live-run.json` first; the script
copies it into `fixtures/` only after the domain check and the replay test pass. When a step or a check
fails, the script stops and the repository's fixture is left as it was.

`record.sh <out-dir> --stub` runs the same pipeline against the local stub, with no model route. Its
fixture, cast and video stay in `<out-dir>`.

## Other commands

Run these from the repository root after `pnpm install && pnpm --filter "@omega/cli..." build`.

```bash
# Replay the captured live run. No key and no network.
node --import tsx examples/demos/rsi-journey/demo.ts --replay

# The tests: the keyless stub rehearsal (live, then replay; default and varied) and the replay of the captured run.
pnpm test:demo-rsi-journey

# A live run without recording. It overwrites fixtures/live-run.json when every step passes.
node --import tsx examples/demos/rsi-journey/demo.ts --live

# Check the domains in a fixture.
node --import tsx examples/demos/rsi-journey/fixture-domains.ts examples/demos/rsi-journey/fixtures/live-run.json
```

`--fixture=<path>` reads or writes the replies at another path. `--pace=<ms>` holds each printed line
for that long; captions are held 1.5 times as long and the end card's lines twice as long. With a pace, each step's RESULT line and its `next:`
line are printed together and held for 8 s, and after a step prints its opening line a wait of 5 s or more
(a model request open, or a step waiting on counted work) emits a progress line naming the step, what is
running, and how far along it is
(`... step 2: fit cases, <n> of 8 answers scored (last case <id>), <t> s`;
`... step 3: omega optimize --generate, <n> of at most 56 model replies (answers + proposals), <t> s`;
`... step 5: held-out replays of v0 and closed-account candidate, <n> of 22 answers in, <t> s`;
`... step 2: omega learning, <n> of <m> step-2 CLI commands done (no model call), <t> s`).
On a TTY the progress line updates one ephemeral line in place and clears before the next real line; outside
a TTY it prints at most one line per 15 s. No two consecutive progress lines are identical apart from the
seconds. When the relay is sending a model call again, the line says so: `retrying (relay 502), attempt 2 of 4`.
In step 5 the gate's two held-out replays (the serving version and the candidate) run at the same time;
the results are printed in the same order as before. Progress lines never go into the run's lines or the fixture.
`record.sh` uses `--pace=1000` (`PACE=<ms>` overrides it) and caps any pause in the cast and the GIF at
8 s (`--idle-time-limit 8`), so the 8 s holds stay whole and only longer silences are shortened.
`--from=<n>` and `--until=<n>` run some steps only, for development. `--from` starts from a hand-made
state (`dev-seed.ts`), and a partial run saves a fixture only to a path given with `--fixture`.

Each step checks the product's outcome, not one model's exact choices. Examples: the gate promoted
with 0 regressions; optimize adopted a generated version only when its gate promoted it, or kept the current one; the forged
tool passed its own tests and the failing case now passes; the living agent advanced only on a held-out
win with no lost capability, and the rollback was exact. A real model can make other choices than the stub
does: it can make extra lookups, use another order, word a fact differently, or name an input another way.
So the test runs the stub journey twice. The second run is varied (`startStubModel({ varied: true })`,
or `stub-model.ts --varied`). It also looks up a payment article for policy and deadline questions,
asks the FAQ cache first, words one policy answer another way ("three business days"), and writes the forged tool its own way.
It also answers one request with a transient HTTP 503, which the relay retries.

The test skips the replay of the captured run while `fixtures/live-run.json` is missing.
`OMEGA_DEMO_RSI_JOURNEY_REQUIRE_FIXTURE=1` turns a missing fixture into a failure (`record.sh` sets
it). `OMEGA_DEMO_RSI_JOURNEY_FIXTURE=<path>` replays a fixture at another path.

## Serve mode and Omega Console

Serve mode is opt-in. By default every agent run happens in this process. With serve mode on, each run of the
journey's measurements (`agent.ts` `measure()`) and each of step 5's held-out replays becomes a run on a local
`omega serve`. It is started with the shipped CLI, `omega runs create --entry <entry> --input-file <file> --json`,
and the journey waits for it with `omega runs join <id> --json`. Omega Console reads runs from that server, so the
journey's runs appear under **Operate > Core runs**.

| Variable | Meaning |
|---|---|
| `OMEGA_JOURNEY_SERVE=1` | Turns serve mode on. Without it, `OMEGA_RUNS_*` change nothing. |
| `OMEGA_RUNS_SERVER` | The `omega serve` URL, for example `http://127.0.0.1:<port>`. |
| `OMEGA_RUNS_TOKEN_FILE` | The file that holds that server's bearer token. Only the omega CLI reads it. |
| `OMEGA_CONSOLE_REPO` | `record.sh --console` only: a local Omega Console checkout. Console is built and walked there. |
| `OMEGA_CORE_SERVER_URL`, `OMEGA_CORE_SERVER_TOKEN_FILE` | Set by `console-walk.ts` for Console's `vite preview`: the take's server and token file. Only the preview's proxy reads the token; the page never gets it. |
| `OMEGA_CORE_SERVER_OPERATOR_KEY_FILE` | Set by `console-walk.ts` for `vite preview`: a temporary file with a random operator key, removed after the walk. The page's Console settings carry the same key. |
| `CONSOLE_PORT` | `console-walk.ts`: the `vite preview` port, default 4173. |

```bash
# The serve project: one entry for each version, case set and case. omega serve loads its entries at start.
node --import tsx examples/demos/rsi-journey/serve-project.ts .omega/rsi-journey-serve/project
node packages/cli/dist/index.js serve --project .omega/rsi-journey-serve/project --host 127.0.0.1 --port 0 \
  --store .omega/rsi-journey-serve/studio.sqlite --token-file .omega/rsi-journey-serve/token --create-token-file
# In another shell, with the URL that omega serve printed:
OMEGA_JOURNEY_SERVE=1 OMEGA_RUNS_SERVER=http://127.0.0.1:<port> OMEGA_RUNS_TOKEN_FILE=.omega/rsi-journey-serve/token \
  node --import tsx examples/demos/rsi-journey/demo.ts --live --fixture=.omega/rsi-journey-serve/fixture.json

# One command: the take in serve mode, then the Console walk (Playwright, video on) into <out-dir>/console-walk.mp4.
OMEGA_CONSOLE_REPO=<path> sh examples/demos/rsi-journey/record.sh <out-dir> --console
# Keyless rehearsal of the same thing on the stub:
OMEGA_CONSOLE_REPO=<path> sh examples/demos/rsi-journey/record.sh <out-dir> --console --stub
```

How it works:

- **Run names.** The runs API has no title field, so the entry names the run. Each entry id is
  `<version>.<set>.<case>`, for example `v1.held-out.h-closed-keep`, and its label is `v1 · held-out · h-closed-keep`.
  `GET /studio/v1/runs` lists each run with its `entryId`.
  - Versions in steps 1 to 4 are named by the step that made them: `step1`, `step2-candidate`, `step3`, `step4`.
  - Versions in step 5 are named by the living agent and its candidates: `v0`, `v1`, `no-tools-candidate`,
    `regressing-candidate`.
  - `serve-project.ts` writes the project into `<out-dir>/serve-project`: `omega.studio.json`, a copy of
    `serve-entry.ts`, and a `node_modules/@omega/core` link to this checkout's `packages/core`.
- **The server runs the agent.** Every entry is the same workflow (`serve-entry.ts`), and its tool step calls the
  shipped `runAgent` in the server's worker. The run input carries:
  - the version's spec and the question;
  - the relay URL of the run's model calls (the same per-run URL that in-process uses);
  - where its tools run. Each tool call goes back to the journey's process (`serve-mode.ts` `ToolHost`), where the
    journey's own tool runs, including step 4's forged `refund_deadline`.

  The whole run output and its trace events come back the same way, so the journey grades the same answers and
  step 2 reads the same trace events. The run's output on the server is its tool step's result, and that result's `content` is
  `{ title, answer, tools }`.
- **What stays in this process in serve mode.** Step 4's forging run stays here, because it needs the forge engine
  and the review gate in this process. The omega CLI commands of steps 2 and 3 (`omega learning`, `omega learn gate`,
  `omega optimize`) run as before. `omega optimize --generate` scores its instruction versions by running the agent in its own
  CLI process, not on the server. The screen says so in its first lines:
  `runs are recorded on omega serve at <url>; Console shows them under Operate > Core runs; versions appear as
  titled runs, not as a version history`.
- **Prompt versions.** At the end, `serve-prompts.ts` pushes each version's instructions to the same server
  (`omega prompt version`, then `omega prompt push`) as versions of the prompt `brightdesk-support:instructions`.
  - The versions, oldest first: `step1 agent`, `step2 promoted`, `step3 adopted`, `step4 forged tool = v0`,
    `v1 promoted`. A step that changed nothing adds no version.
  - Each version keeps its tools in its metadata.
  - To diff two versions: `omega prompt diff --prompt-id brightdesk-support:instructions --from <id> --to <id>
    --server <url> --token-file <file>`.
  - Studio's page has no prompt view, so the versions show only through the CLI and the HTTP routes.
- **`record.sh --console`** does the whole take:
  1. It starts `omega serve` for the take: 127.0.0.1, a free port, and a token file it creates in `<out-dir>/serve/`.
     No model key is needed.
  2. It records the journey in serve mode.
  3. If `OMEGA_CONSOLE_REPO` is set, it runs `console-walk.ts`:
     - installs Chromium there (`playwright install chromium`) into `PLAYWRIGHT_BROWSERS_PATH`, or into
       `$HOME/.cache/ms-playwright` (created) when that is unset or not writable, as on the rig image, whose
       `/opt/ms-playwright` is read-only. One line says which directory is used;
     - builds `apps/console` there;
     - serves it with `vite preview`;
     - writes a Playwright walk, adapted from Omega Console's core-runs walk spec, into that
       checkout's `apps/console/.rsi-journey-walk/` for the run, and removes it afterwards;
     - signs in using the Console's account auth fixture when present: it imports
       `installAuthenticatedConsoleFixture` from that checkout, or, if the import fails, answers `/os` and
       `/auth/me` itself. The page's `omega.console.settings` hold the operator key, a session and
       `baseUrl: ""`, so every API call goes through `vite preview`'s proxy, which adds the Core token;
     - opens `/console#/core-runs` (Core runs, in the Operate group of Console's navigation), then one v0 run and
       one v1 run by run id: the row named `Open run <id>`, or the run's own page `#/core-runs/<id>`. The ids come
       from `<out-dir>/served-runs.json`, which the take writes (`demo.ts --runs-file=<path>`): the held-out
       `h-closed-keep` run of each version;
     - writes `<out-dir>/console-walk.mp4`.

     If `OMEGA_CONSOLE_REPO` is not set, it prints a line saying the walk was skipped.
  4. It stops everything.

  The take's fixture stays in `<out-dir>`, because its lines name the server. For that reason the replay test and
  the copy into the repository are skipped.
- **Studio.** `omega serve` serves the Studio page itself, at `<url>/` (paste the token when it asks).
  - Its **Runs…** sheet lists these runs by entry id.
  - It has no view of agent versions, promotions or prompt versions.
- **Tests.** `serve.test.ts` runs the whole journey on the stub against a real `omega serve` (loopback, a temporary
  token file) and checks that the runs appear in `GET /studio/v1/runs` on their titled entries:
  `node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/demos/rsi-journey/serve.test.ts`

- **Saved walk evaluations.** In serve mode only, once the served runs finish, `serve-mode.ts` (`saveWalkEvaluations`)
  registers and pushes a single registry evaluator (`rsi-walk-closed-account`, built by `walk-evaluator.ts` from the
  same `h-closed-keep` fact in `step5-cases.ts` that `agent.ts` grades) and runs
  `omega runs evaluate <runId> --evaluator rsi-walk-closed-account --json` on the walked `v0.held-out.h-closed-keep`
  and `v1.held-out.h-closed-keep` runs. Each saved evaluation prints one plain line with the run id, evaluator name,
  pass verdict, and score (failures print a plain line with the cause without aborting the journey); non-serve mode
  makes no evaluator calls and prints no extra lines. When `console-walk.ts` opens those two runs, it checks each run
  page for an `Evaluation`/`Passed`/`Did not pass` line when exposed by the Console build and records
  `evaluation not shown by this Console build` otherwise without failing the walk.

## How live and replay work

- Every model call of every step goes through one local relay (`relay.ts`). The in-process agent runs
  use the shipped `gatewayModel()` or `AnthropicMessagesProvider`, pointed at the relay. The shipped
  `omega` CLI in step 3 gets the relay as its `--base-url`. The URL path names the run a call belongs to.
- Live, the relay forwards each call to the model endpoint. Each attempt has a 120 s timeout. A failed
  attempt (no reply, a timeout, HTTP 429 or 5xx) is recorded as a drop and sent again, up to 3 retries.
- Only what a replay needs is saved: the message content, tool calls, finish reason and token counts.
  Reasoning text, provider metadata, response ids and costs are dropped. Tool-call ids stay, since the
  replay needs them (DeepSeek writes them as `chatcmpl-tool-<hex>`). The client gets the same
  stripped reply, so a live run and its replay send the same requests. No request header is saved.
- Each saved attempt records `requestDigest`, the `sha256:<hex>` of the request's model, system prompt,
  messages and tools. A replay serves a saved reply only to a request with the same digest in the same
  run, in the order the live run sent it, and replays the drops before it. A replay fails when it sends
  a request the recording does not hold, or ends with a saved call unused.
- The tools, the grading, the gates, the forge's sandboxed tests, the CLI and the rollback run for real
  in both modes. Only the model replies are replayed.
- The fixture domain check (`fixture-domains.ts`) refuses a fixture whose replies or printed lines name
  any domain outside `.example`, `.test`, `.invalid` and `localhost`.
- The journey stops after 400 model calls.

## Limits

- **A person approves each promotion in real use.** In this demo the script plays that person: it
  approves the learning review and the request to forge a tool. Omega does not remove that step.
- **The demo picks the criteria.** It sets the failure threshold, registers the tools the fallback is chosen from, bounds
  and seeds the generate run, sets the
  optimize bar rule (1 more fit case), chooses the cases by the rules in `agent.ts` and `step5-cases.ts`,
  and writes the deliberately bad candidates. Omega does not choose these for you.
- **Replayed, not live.** `--replay` serves the replies of one captured live run. Another live run can
  give different answers and different scores.
- **Grading is a text match.** A case passes when the answer contains its fact.
- **This is not a benchmark.** The numbers describe this demo's small made-up cases and nothing else.
  Step 3 selects on 8 fit cases, and its proposer learns only from their judge feedback.
