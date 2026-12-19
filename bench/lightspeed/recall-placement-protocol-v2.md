# Recall placement v2: guided user-turn memory

Status: PREREGISTERED. Fixed before the first model call. The registration is the commit that adds this file.

## Why v2

Protocol v1 (`recall-placement-protocol.md`) compared recalled memory in the system message (`system`) with the same memory in a fenced `<recalled-memory>` block at the start of the user message (`user`), on all 500 LongMemEval-S questions:

- On gpt-6.3-astra: -1.0 pp, UNDECIDED.
- On Claude Sonnet 5.5: -1.8 pp, 9/0 discordant, exact McNemar p = 0.0039, decision `system`.

All nine Sonnet losses were "no information", an older value on a knowledge-update question, or a wrong recalled fact. That pattern fits the model trusting fenced user-turn text less.

The `user` placement keeps the system message byte-identical across turns, which is what makes provider prompt caching work (bench/lightspeed arms: about 57% of each request reusable vs about 5% for `system`). v2 asks whether one fixed system line recovers quality while keeping that property.

## Arms

| Arm | System message | User message |
| --- | --- | --- |
| `system` | grounded instruction, newline, memory block | date line, blank line, `Question: <q>`, blank line, `Answer:` |
| `guided` | grounded instruction, newline, `GUIDED_MEMORY_LINE` | exactly the v1 `user` arm's user message |

`GUIDED_MEMORY_LINE` (in `packages/bench/src/memory-eval-context-placement.ts`) is the same for every question, so the `guided` system message is byte-identical across questions and turns.

## Fixed settings

These are identical to v1 section 9, except for the placement value:

- Dataset: LongMemEval-S, all 500 questions, SHA-256 `08d8dad4be43ee2049a22ff5674eb86725d0ce5ff434cde2627e5e8e7e117894`.
- Retrieval: `--context-k 20`.
- Answering: `--answerer-max-output-tokens 1024`.
- Judge: `--judge-runs 3`.
- Run identity: `--run-commit` is the commit that registers this file.

**Primary model:** Claude Sonnet 5.5, the model on which v1 decided `system`. It runs through the same local CLIProxyAPI route as the v1 Sonnet run: `--provider anthropic`, `ANTHROPIC_BASE_URL=http://127.0.0.1:8317`, prices 2/10 per million tokens, ceiling 150.

**Invocation:** `--context-placement system,guided`, one run. Both arms use one retrieval per question.

**A/A control:** the v1 Sonnet A/A run at the same settings (-1.2 pp, 9/3, p = 0.15, PASS). It is reused as the noise reference and not re-run.

## Decision rule

The same rule as v1, unchanged (`compareContextPlacement`):

- **`guided` (cache-friendly):** recommended if the paired 95% interval's lower bound is at least -2.0 pp, and exact McNemar does not show it worse at p < 0.05.
- **`system`:** recommended if `guided` is significantly worse, or its interval lies wholly below -2.0 pp.
- **UNDECIDED:** otherwise.

If `guided` wins on Sonnet, the same invocation runs on gpt-6.3-astra as confirmation before any default change. If both pass, the runtime option `recallPlacement: "turn"` (omega#499) adds the same fixed line and becomes a candidate default, which is an owner decision.

## Scope

This tests where the model reads recalled memory and how it is told to use it. Cache reuse is measured separately by the bench/lightspeed arms.
