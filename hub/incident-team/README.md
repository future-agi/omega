# An incident team whose first answer is rejected

## What it does

A team of three (an SRE, a reviewer and a developer) investigates why checkout returns 500. The reviewer's first answer blames the database and quotes a real log line, but that line comes after the first 500, so it is a symptom and not the cause. A check you write reads the logs directly and rejects it. The society tree grows a helper team whose goal carries the rejection, the helper quotes the right line, and the result is accepted only when your check passes on the helper's answer and again on the merged result. The tree may grow one level and has one deadline.

## Run it with no key

```bash
omega hub run incident-team
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

Scripted models play the planner and the members. Each reply is computed from the request the runtime sent, so a member knows only what the runtime handed it. The society tree, the role bidding, the handoffs, the check and the growth are the real runtime.

It prints:

```text
goal: Find why checkout returns 500 since 14:05
team: sre (logs), reviewer (cause), dev (fix)
  answer: the database ran out of connections
  your check: rejected, "14:05:40 db pool 97/100 connections in use" is after the first 500
helper team, told why: sre (logs), reviewer (cause), dev (fix)
  answer: deploy d-4812 set the payment timeout to 0 ms
  your check: passed, and again on the merged result
accepted: deploy d-4812 set the payment timeout to 0 ms
  evidence: "14:04:51 deploy d-4812 set PAYMENT_TIMEOUT_MS=0"
  fix: revert d-4812
limits: 1 of 1 helper levels, 11 model calls, finished inside the deadline
```

## Run it with your key

```bash
export GEMINI_API_KEY=...
omega hub run incident-team --live google:gemini-3.5-flash
```

Your model plays the planner and every member. A live team takes its own path, so it may be accepted without a helper or fail the check; the cap is thirty model calls, billed to your account.

## Recommended models

Two live runs each on 9 October 2026 (accepted only when your check passes on the answer):

| Model | Accepted |
| --- | --- |
| `google:gemini-3.5-flash` | 2 of 2 (recommended) |
| `openai:gpt-5.4` | 2 of 2 |
| `openai:gpt-4.1` | 2 of 2 |
| `openai:gpt-4.1-mini` | 1 of 2 |

A live member sees only its subtask, not the charter goal, so the entry hands every member the logs and the answer format with its request (`withIncidentContext`, the stand-in for an SRE tool). Before that change every OpenAI model failed because the members had no access to the logs and invented a log line; that failure was the entry's, not the models'. A live team usually names the deploy at once and is accepted without a helper team; when a model fails the check, the helper team runs and the run can still end not accepted.

## How it works

- `check` is yours, not the model's: it checks the answer against `LOGS`, so an answer cannot pass by quoting a line that is not there.
- `plan` splits every goal into three subtasks: collect the logs, name the cause, write the fix.
- `work` is the scripted member: the cause step first quotes the busiest pool line; a goal that carries a rejection makes it quote the latest line before the first 500.
- `runIncidentTeam` calls `runSocietyTree` with a charter, the team, `verifyNode: check`, a deadline and a depth of two.
- Teaching version: the README flagship of the Omega repository.

## Make it yours

- Replace `LOGS` and `check` with your own evidence and your own rule for what counts as proof.
- Change the budget's `depthRemaining` to 1 and watch the tree fail instead of guessing.

After a change, run the test and record the demo again:

```bash
omega hub check incident-team --record
```
