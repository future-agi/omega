# Recall placement: paired answering protocol

Status: PREREGISTERED. Everything below is fixed before the first model call. The registration is the commit that adds this file; a change after any arm has run is a new protocol with a new name, and the runs made under this one are reported under this one.

Amendment 1, made before any arm ran: the decision rule (section 6) reads the paired 95% interval against a 2.0 pp margin and can end UNDECIDED; pairs with no judge score count toward VOID; a rerun needs its failure logged first; and the Anthropic gap is stated (section 12). The registration of this amendment is the commit that makes it.

Amendment 2, made before any arm ran: both arms of a model now run in ONE invocation over one retrieval (`--context-placement system,user`), with the shape that goes first alternating by question, so the default embedding leg is used as first specified and latency is paired in time (sections 3, 4, 9). Each model also runs a preregistered A/A control (`system,system`), and its check gates that model's A/B result (sections 4, 6). Any context-id mismatch makes a comparison VOID, and the 1% no-score limit applies to missing answers and missing verdicts alone (section 6). A blank answer or verdict no longer aborts an arm; it is recorded as missing (section 6). Every row carries the model, judge runs, k, split, dataset SHA-256 and commit, and a comparison refuses rows that differ in any of them (sections 10, 11). The run refuses the lane unless the judge passed this run's validation gate and its probe (section 11). The spend cap is a running guard on provider-reported tokens, and the preflight is an estimate (section 8). The commands are written out in full (section 9), and section 12 states three more limits. The registration of this amendment is the commit that makes it.

## 1. The question

Omega's runtime renders the recalled memory pack into the system message: `renderSystem` in `packages/core/src/runtime.ts` (line 10735) joins the agent instructions, skills, `renderContextPack(pack)` and procedures, and that string is `messages[0]` (lines 10797-10803). With memory on, the first Lightspeed M0 run found the system block different on every consecutive request (0 of 5) on Anthropic and on OpenAI.

The candidate change is to move recall out of the system block. This protocol tests one half of that: does the answering model answer as well when it reads the same recalled memories from the user message instead of the system message?

Scope: this measures where the model reads recalled memory, and nothing about caching. Whether a provider reuses a cached prefix is measured separately by the scripts in `bench/lightspeed/` (`prompt-prefix.mjs`, `compare.mjs`). Neither result stands in for the other.

## 2. The two arms

Both arms run the shipped OSS memory runner, `packages/bench/src/memory-eval-cli.ts`, with `--context-placement`. The flag re-shapes the one prompt the runner already builds (`buildAnswerPrompt`, `packages/memory/src/eval/answering.ts`) and changes nothing else; the shaping is in `packages/bench/src/memory-eval-context-placement.ts`.

| Arm | System message | User message |
| --- | --- | --- |
| `system` | grounded instruction, newline, memory block | date line, blank line, `Question: <q>`, blank line, `Answer:` |
| `user` | grounded instruction | `<recalled-memory>`, memory block, `</recalled-memory>`, blank line, then exactly the `system` arm's user message |

- The instruction is `DIRECT_ANSWERER_PROMPT_GROUNDED` (`packages/memory/src/eval/answer-format.ts`), the same string in both arms.
- The memory block (heading and memory lines, as `answering.ts` renders them) is the same string in both arms.
- The date line (`Today's date for this question is ...`) belongs to the question, so it is in the user message in both arms. In the `user` arm the system message is then the same for all 500 questions.
- A prompt the shaping cannot split exactly makes the run fail before any answer call. No request is ever sent unshaped under a placement label.

The flag takes four values: `system` or `user` runs one arm; `system,user` runs both arms in one invocation; `system,system` runs the A/A control, the `system` shape twice, whose second arm is labelled `system-repeat`. This protocol uses only the two paired values.

Neither arm is the runner's default. Without the flag the runner sends instruction, memories and question as one user message with no system message (`answerQuestion` calls `model.complete({ prompt })`, and `liveJudgeModel` in `packages/bench/src/memory-eval-codex-model.ts` sends that as one user message). A default-arm number is not compared with either arm here.

The flag refuses `--answer-controls`, `--cited-recheck on`, `--answer-from-recalled-evidence on`, the LoCoMo lane and a run without `--answer`, because each would send a request the arm does not shape. It requires `--run-commit <git sha>`. The sharded runner `memory-eval-resume-cli.ts` has no answering lane and refuses the flag.

## 3. Held constant

| Setting | Value | Why |
| --- | --- | --- |
| Dataset | LongMemEval-S, all 500 questions: `<dataset-root>/longmemeval/data/longmemeval_s.json` (`bench/REPRODUCE.md`, section "Public OSS Memory Evaluation Runner") | Every row carries the file's SHA-256, and the comparison refuses two files that read different bytes. |
| Lane | `--benchmarks longmemeval --lme-split s` | |
| Store | default (`InMemoryMemoryStore`), `--mode hybrid` (default) | Reconstructive mode is off: the runner does not wire it (`bench/REPRODUCE.md`, note under the runner section). |
| Embedding leg | the runner's default: `--embedder` is not passed | Both arms of an invocation read one retrieval, so the embedder cannot make them differ. The run log records whether a Vertex AI credential was set; all four invocations run in the same environment. |
| Retrieval budget | `--context-k 20` | |
| Answerer and judge | the same `--provider` and `--model` for both arms; the runner uses the answering model as the LongMemEval judge (`LONGMEMEVAL_OFFICIAL_JUDGE`) | Every row carries the model id, and the comparison refuses two models. |
| Judge runs | `--judge-runs 3` | Also the minimum the judge validation gate accepts. |
| Temperature, output cap | not set on the request by the runner (`liveJudgeModel` sends neither); provider defaults apply, identical in both arms. `--answerer-max-output-tokens 1024` is required by the CLI with `--answer`; on this lane it is not sent, and the preflight prices it as the worst case. | |
| Concurrency | `--concurrency 4` (the default) | |
| Code | one commit, one build, for all four invocations | `--run-commit` puts the commit in every row; the comparison refuses two commits. |

## 4. Pairing and order

Per model, one invocation answers every question in both arms over one retrieval. One worker answers a question's two arms back to back; on even question indices (dataset order) `system` goes first, on odd ones `user` goes first. Each row records `answerOrder` (0 first, 1 second). Pairs are matched by LongMemEval `question_id`.

The two arms read the same context ids by construction. A pair whose context ids differ anyway is a defect, and any such pair makes the comparison VOID (section 6).

Per model there is also one A/A invocation with `--context-placement system,system`: the same shape twice, under the same alternation. It measures how often the answerer and judge disagree with themselves, which is the noise floor the A/B difference is read against.

Order: for the cheap model the A/A invocation first, then the A/B; for the strong model the A/B first, then the A/A. Each model's two invocations run on the same machine and the same day.

## 5. Primary metric and test

- Primary metric: judged accuracy with the LongMemEval official per-type judge over all 500 questions, both memory-ranked and fallback questions (the runner answers every question; fallback rows use corpus-order context, identical in both arms).
- Per question, correct means at least 2 of the 3 judge runs said yes (`CONTEXT_PLACEMENT_BINARISATION`: the judge score is the mean of 3 verdicts, threshold 0.5).
- Test: the exact two-sided McNemar test on the discordant pairs (`exactMcNemar`, `packages/memory/src/eval/paired-test.ts`, lines 92-127), side a = `system`, side b = `user` (or `system-repeat` in the A/A comparison).
- Effect: `user - system` in percentage points, which equals `(onlyUser - onlySystem) / n * 100`.

## 6. Decision rule

Per model, from that model's A/B invocation:

1. An invocation that fails, meaning it exits non-zero or writes no row files, shows no accuracy. A failed preflight, a failed judge gate (section 11) or the spend guard (section 8) stops it. A blank answer or a blank verdict after the model's retries does not stop it: that question is recorded as missing in its arm (`answerMissing` or `judgeMissing`, a null score). A failed invocation may be rerun in full only if the failure (the run id, the exit code or the missing file, and the time) is written in the run log before `compareContextPlacement` is run on that model. Every attempt's run id stays in the run log and is reported with the result. An invocation that exited 0 and wrote its row files is never rerun. Partial evidence (the `.answers.jsonl` logs) is kept for diagnosis and never merged into a comparison.
2. A comparison is VOID if no pair is testable, if ANY pair carried different context ids, or if more than 1% of the pairs (more than 5 of 500) have no answer or no judge score on one side. A VOID model is rerun once, in full, under the same logging rule.
3. Otherwise recommend `system` if `user` is significantly worse (McNemar p < 0.05 with more `system`-only than `user`-only correct pairs), or if the whole paired 95% interval for `user - system` lies below -2.0 percentage points (its upper bound is below -2.0).
4. Otherwise recommend `user` (the arm that keeps the system block stable) only if the interval's lower bound is at least -2.0 pp, and it is still at least -2.0 pp when every pair with no score is counted as a `system`-only correct pair: the run rules out a loss of more than 2.0 pp.
5. Otherwise the model is UNDECIDED: the run cannot tell a loss inside the margin from one beyond it.

The interval is the paired Wald 95% interval from the discordant counts: `(onlyUser - onlySystem) / n * 100`, plus or minus `196 * sqrt(discordant - (onlyUser - onlySystem)^2 / n) / n` pp. At n = 500 its half-width is about 1.2 pp with 10 discordant pairs and about 2.0 pp with 26, so `user` can be recommended only when the arms disagree on few questions. The 2.0 pp margin is what this design can resolve; a 1.0 pp margin would need a half-width under 1.0 pp, which 500 questions give only with about 6 discordant pairs or fewer.

The A/A control. The same rule runs on the A/A invocation, `system` against `system-repeat` (`--repeat`). Its check PASSES when that comparison is `user` or UNDECIDED, and FAILS when it is `system` (the shape showed a difference against itself) or VOID. A model whose A/A check FAILS has no A/B result: it is UNDECIDED. The A/A discordance is reported next to the A/B discordance; it is the noise the A/B interval already contains, and it does not change the decision.

Power, stated before the run. With `d` the share of the 500 pairs that are discordant and no true difference between the placements, the A/B rule recommends `user` with probability about:

| Discordant pairs (share) | Interval half-width | P(`user`) if no true difference |
| --- | --- | --- |
| 10 (2%) | 1.2 pp | about 0.89 |
| 25 (5%) | 2.0 pp | about 0.52 |
| 50 (10%) | 2.8 pp | about 0.29 |
| 75 (15%) | 3.4 pp | about 0.21 |

If `user` is truly 2.0 pp worse, the rule recommends `user` with probability at most about 0.025 at any discordance. The answerer runs at the provider's default temperature (section 3), so the discordance is mostly sampling noise, and the A/A invocation measures it. A high A/A discordance therefore predicts an UNDECIDED A/B result; that outcome is reported as UNDECIDED and is not rescued by any later choice of margin or test.

Overall:

- `user` if both models recommend `user` and both A/A checks pass;
- `system` if both models recommend `system`;
- UNDECIDED otherwise: the models disagree, either model is UNDECIDED (including a failed A/A check), or either is still VOID after its one rerun. The next step after UNDECIDED is a third model, named in an amendment before it runs.

A recommendation of `user` covers the vendors whose models it ran, this instruction text and single-turn placement. Section 12 states what it does not cover.

`compareContextPlacement` in `packages/bench/src/memory-eval-context-placement.ts` implements steps 2 to 5 and the A/A check for one model, with these constants: margin 2.0 pp, alpha 0.05, context-id mismatches tolerated 0, no-score pair limit 1%. Step 1 is the run log's.

## 7. Secondary measures (descriptive, no decision)

Per arm, from that invocation's report notes and row files:

- Answer-call wall clock per question: mean, median and p90 per arm (report note), from the rows' `answerLatencyMs` (retries included). The two arms of a question ran back to back, so the per-question difference, from the two row files joined on `questionId`, is paired in time; `answerOrder` says which arm went first. The comparison script does not compute it.
- Provider-reported input and output tokens per question per arm (`inputTokens`, `outputTokens` on each row; summed per arm in the report note).
- Characters sent per question in the system and user messages (`systemChars`, `userChars`).
- Answers flagged `looksTruncated`, and missing answers and verdicts, per arm.
- Accuracy on the memory-ranked questions only, and per question type.
- The A/A discordance, next to the A/B discordance.

None of these changes the decision.

## 8. Spend cap

`--cost-ceiling-usd 80` per invocation: 40 USD per arm, two arms per invocation. It works in two steps.

- The preflight, an estimate. Before any answer call the lane builds every arm's placed request and prices it: answering at 1024 output tokens per answer (the answer budget; this lane sends no output cap, so that is the worst case the runner can price), and judging at `--judge-runs 3` with 512 output tokens per verdict (`CONTEXT_PLACEMENT_PREFLIGHT_JUDGE_OUTPUT_TOKENS`), at 4 characters per token. It refuses the lane if the estimate exceeds the ceiling.
- The cap, a running guard. The lane's model is wrapped (`spendGuardedModel`) so that, before and after every answer and judge call, the provider-reported input and output tokens since the lane started are priced at `--price-in` and `--price-out`; once that passes the ceiling, the invocation stops. At most the calls already in flight finish past it. A run stopped this way is a failed invocation under section 6, step 1.

The judge validation and the discrimination probe run before the lane in the same invocation (about 150 calls at `--judge-runs 3`) and are outside both the estimate and the guard.

Neither model below is in the runner's price table, so every command passes `--price-in` and `--price-out` in USD per million tokens. Take both from the vendor's price page on the day of the run, record them in the run log, and use the same values for both invocations of a model. If an estimate is over 80 USD the runner refuses it before any answer call; the cap is then raised, or the model changed, by an amendment made before any invocation runs.

## 9. Commands

Build once, from the repository root, at the registered commit, and record the output of each line in the run log:

```sh
pnpm install --frozen-lockfile
pnpm --filter @omega/bench... build
shasum -a 256 /path/to/memory-datasets/longmemeval/data/longmemeval_s.json   # Linux: sha256sum
git rev-parse HEAD
```

Shared values. Every flag below is written out in each command, and each variable is expanded inside double quotes, so the commands run the same under bash and zsh:

```sh
DATA=/path/to/memory-datasets
OUT=.omega/bench/recall-placement
COMMIT="$(git rev-parse HEAD)"
```

Copy each command into the run log exactly as it was run.

Cheap model: `openai/gpt-4o-mini` through OpenRouter (used live in `.github/workflows/cookbook-live.yml`). Export `OPENROUTER_API_KEY`, and set `PRICE_IN` and `PRICE_OUT` from the model's OpenRouter page. A/A first, then A/B:

```sh
node packages/bench/dist/memory-eval-cli.js \
  --dataset-root "$DATA" --benchmarks longmemeval --lme-split s --context-k 20 \
  --answer --answerer-max-output-tokens 1024 --judge-runs 3 --cost-ceiling-usd 80 \
  --provider openrouter --model openai/gpt-4o-mini --price-in "$PRICE_IN" --price-out "$PRICE_OUT" \
  --run-commit "$COMMIT" --context-placement system,system \
  --run-id ome-2726-cheap-aa --out "$OUT/cheap-aa"

node packages/bench/dist/memory-eval-cli.js \
  --dataset-root "$DATA" --benchmarks longmemeval --lme-split s --context-k 20 \
  --answer --answerer-max-output-tokens 1024 --judge-runs 3 --cost-ceiling-usd 80 \
  --provider openrouter --model openai/gpt-4o-mini --price-in "$PRICE_IN" --price-out "$PRICE_OUT" \
  --run-commit "$COMMIT" --context-placement system,user \
  --run-id ome-2726-cheap-ab --out "$OUT/cheap-ab"

node packages/bench/dist/memory-eval-context-placement.js \
  --system "$OUT/cheap-aa/context-placement-system.jsonl" \
  --repeat "$OUT/cheap-aa/context-placement-system-repeat.jsonl" \
  --out "$OUT/cheap-aa-comparison.json"

node packages/bench/dist/memory-eval-context-placement.js \
  --system "$OUT/cheap-ab/context-placement-system.jsonl" \
  --user "$OUT/cheap-ab/context-placement-user.jsonl" \
  --out "$OUT/cheap-ab-comparison.json"
```

Strong model: `gpt-6.3-astra` through the OpenAI API, the model `bench/REPRODUCE.md` already runs this runner with (`--provider openai --model gpt-6.3-astra`). Export `OPENAI_API_KEY`, and reset `PRICE_IN` and `PRICE_OUT` from OpenAI's price page. A/B first, then A/A:

```sh
node packages/bench/dist/memory-eval-cli.js \
  --dataset-root "$DATA" --benchmarks longmemeval --lme-split s --context-k 20 \
  --answer --answerer-max-output-tokens 1024 --judge-runs 3 --cost-ceiling-usd 80 \
  --provider openai --model gpt-6.3-astra --price-in "$PRICE_IN" --price-out "$PRICE_OUT" \
  --run-commit "$COMMIT" --context-placement system,user \
  --run-id ome-2726-strong-ab --out "$OUT/strong-ab"

node packages/bench/dist/memory-eval-cli.js \
  --dataset-root "$DATA" --benchmarks longmemeval --lme-split s --context-k 20 \
  --answer --answerer-max-output-tokens 1024 --judge-runs 3 --cost-ceiling-usd 80 \
  --provider openai --model gpt-6.3-astra --price-in "$PRICE_IN" --price-out "$PRICE_OUT" \
  --run-commit "$COMMIT" --context-placement system,system \
  --run-id ome-2726-strong-aa --out "$OUT/strong-aa"

node packages/bench/dist/memory-eval-context-placement.js \
  --system "$OUT/strong-ab/context-placement-system.jsonl" \
  --user "$OUT/strong-ab/context-placement-user.jsonl" \
  --out "$OUT/strong-ab-comparison.json"

node packages/bench/dist/memory-eval-context-placement.js \
  --system "$OUT/strong-aa/context-placement-system.jsonl" \
  --repeat "$OUT/strong-aa/context-placement-system-repeat.jsonl" \
  --out "$OUT/strong-aa-comparison.json"
```

## 10. Where the outputs land

Each invocation writes into its `--out` directory:

- `report.md` and `report.json`: the suite, with the judge validation table, the discrimination probe, the retrieval report (one, shared by both arms), and one LongMemEval answering report per arm. Each answering report's `systemUnderTest` ends in ` contextPlacement=<arm> (paired run <value>)`, and its notes give the shape, the pairing, the answering-phase counters, this arm's provider-reported tokens, latency and character summaries, the missing answers and verdicts, and the path of the row file.
- `context-placement-<arm>.jsonl`, one per arm (`system` and `user`, or `system` and `system-repeat`): one row per question with `questionId`, `questionType`, `placement`, `arm`, `setting`, `answerOrder`, `memoryRanked`, `abstention`, `answerMissing`, `judgeMissing`, `judgeScore`, `correct`, `contextIds`, `answer`, `looksTruncated`, `answerCalls`, `answerLatencyMs`, `systemChars`, `userChars`, `inputTokens`, `outputTokens`, and the run identity `answeredBy`, `judgeRuns`, `contextK`, `split`, `datasetSha256`, `commit`, `runId`.
- `context-placement-<arm>.answers.jsonl`, one per arm: each answer appended as it landed, for diagnosing an invocation that stopped. The comparison refuses these files.

The comparison prints the 2x2 counts, the number of pairs left out with no answer or no judge score, the exact p-value, both accuracies, the difference, the interval and the decision (`USER`, `SYSTEM`, `UNDECIDED` or `VOID`), and for `--repeat` the A/A check; with `--out` it writes them as JSON.

## 11. Validity checks, before the decision is read

Enforced by the code:

1. The lane does not start unless the judge passed this run's validation gate (`assertJudgeValidated`, gate `JUDGE_VALIDATION_GATE`) and the discrimination probe scored above 0. On this runner the validation gate measures the model as the LoCoMo J-score judge (the validation set the runner has); the probe is the only gate that uses the LongMemEval yes/no prompt this lane grades with.
2. The comparison refuses rows from different models, judge runs, k, splits, datasets or commits, rows of the wrong arm, duplicated questions, and two files over different question sets.
3. The comparison makes any context-id mismatch, or more than 1% of pairs without a score, VOID.

Checked by hand, for every invocation:

1. The invocation exited 0, and `report.md` shows the judge validation table, the probe with discrimination above 0, and one answering report per arm whose `scored` plus its exclusions equal 500 available.
2. Each row file has 500 rows, and `arm` and `placement` match the file name.
3. `Embedder fail-soft fallbacks: 0` in the report footer.
4. The prices in the run log match for both invocations of a model.

Then the comparison script applies the decision rule. Nobody looks at either arm's accuracy before both invocations of that model have finished.

## 12. Known limitations, stated before the run

- The harness answerer is not the runtime. The runtime heads its pack `Memory context (<versionId>, estimated <n> tokens):` (`legacyPackHeading`, used by `renderLegacyContextPack` in `packages/memory/src/stores/memory.ts`, lines 5865-5897) and wraps it with agent instructions, skills and procedures. The harness renders `Memories, oldest first:` under a short grounded instruction. The test isolates placement inside the harness's own prompt.
- The instruction text is fixed and says nothing about the fence: it reads "Use ONLY the memories below" (`packages/memory/src/eval/answer-format.ts`, line 192) in both arms, and in the `user` arm the memories are not below it but in the next message, inside `<recalled-memory>` tags. The runtime change would ship with its own wording. A `user` recommendation covers this instruction text only; any wording change, such as a line that explains the fence, needs its own run under an amendment.
- LongMemEval asks one question per conversation, so this is single-turn. What recall in user turns does over many turns (stale recall blocks left in the history, or recall removed from it) is not measured.
- Moving memory text from the system message to the user message changes the authority it carries, and so how a model treats instructions written inside a memory. That is a safety property this quality test cannot see, and it needs its own test before the runtime change ships.
- The `user` arm's fence tags are new tokens the `system` arm does not have (about 40 characters per question).
- The judge is the answering model, so a judge that favours its own phrasing does so in both arms alike.
- The judge provenance records temperature 0; the runner sends no temperature (section 3).
- No Claude model reads the moved recall. The cache finding was on Anthropic and OpenAI, but both models here are OpenAI models (`openai/gpt-4o-mini` through OpenRouter and `gpt-6.3-astra`). The result therefore says nothing about how a Claude model answers from the `user` placement, and any recommendation for the Anthropic route stays UNDECIDED until an amendment adds a Claude model and that model runs under this rule. The candidate is a Claude model through OpenRouter (the repository already routes `openrouter:anthropic/claude-sonnet-4.6`, `packages/core/src/builder.ts`), with `--price-in` and `--price-out` taken the same way as in section 8; the amendment names the model and its prices before it runs.
