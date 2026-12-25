# Gated change proposals: held-out evaluation before promotion

## What it does

This demo runs an on-call latency analyst over fixed sample arrays using `fetch_latency` and `p95`. `fetch_latency` returns samples only for a `5m` window and throws for other windows. `p95` computes a percentile from a provided numeric sample list.

After the first question set, `propose` counts tool-error classes and selects predefined rules for a candidate instruction string. It also supplies a separate brevity-only candidate. The template changes the instruction string, not its tool implementations or framework source.

## Run it with no key

```bash
omega hub run self-improving-agent
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

The Hub's keyless runner selects the scripted model. Its responses branch on the predefined instruction strings.

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run self-improving-agent --live openai:gpt-6-luna
```

The live switch uses the named model for the question sets and for both sides of each gate comparison, so the gate can compare the resulting number-match counts. These model calls are billed to your account. The Hub supplies a 108-call budget from this entry's manifest; `ask` allows at most six turns per question. To avoid live model calls, omit `--live` and use the keyless command above. Do not run the command if you do not want to execute the demo.

## How it works

### Gate

Each candidate is compared with the current instructions on the three fixed questions in `HELD_OUT`. Two of these questions also occur in the first question set. The code's `correct` flag tests whether the answer text contains the expected p95 number with regex word boundaries; it does not verify the answer's reasoning. Promotion requires more matching answers and no loss of a previous match on these questions. This describes the promotion predicate, not a measured outcome on other tasks.

### State and later runs

Each gate decision appends the candidate name, before/after match counts, regression count and promotion flag to `ledger.jsonl` in a new temporary directory. The selected instruction string stays in memory and is used to run the first question set (`WEEK_ONE`) a second time in the same `demo()` call; that second run asks the same three questions, not new ones. A new `demo()` call starts with `BASE_INSTRUCTIONS` and a fresh ledger; it does not read the earlier ledger or restore previously selected instructions.

The command prints the first run's per-question results, the gate decisions, and the matching-answer counts of both runs of the first question set.

## Make it yours

Edit the sample arrays, questions, predefined rules or promotion predicate in `main.ts`. The following command runs the entry's checks and attempts a fresh keyless recording; it replaces the recording only when the recording run succeeds and the cast validates:

```bash
omega hub check self-improving-agent --record
```
