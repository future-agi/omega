# Hand-over fake adapter for the G1 contract

Made-up content only. This folder holds no benchmark task, no benchmark task id, no benchmark dialogue and no file path of research.

It goes with the G1 contract (a headless entry for Omega's RSI loop). The contract governs. Where this folder and the contract differ, the contract is right.

## What this is

The contract's development rule names two things the entry may be built and tried on. This folder is the first one: the fake adapter that research hands over.

- It stands in for the handle that the stage runner gives the loop for one generation.
- It runs no task and calls no model.
- Its task ids, its dialogue and its evaluation lines are made up: a harbour office that lends rowing boats.
- It copies the shape of the handle only: the fields of a trial result, the first line of a transcript, the two error kinds, the block rule and the caps of one generation.

## What this is not

- It is not research's own fake adapter. That one labels its rows with research's task ids and is not handed over.
- It is not wired to the stage runner. Research's side of the handle is not built yet.
- A result against this folder says nothing about tau2 and supports no claim.

## Files

| File | What it is |
|---|---|
| `fake_adapter.py` | The fake handle: `trial()`, `chat()`, and the line channel. |
| `test_fake_adapter.py` | Its offline test. |
| `check_no_tau2_content.py` | Research's check that this folder holds nothing of its task split. It needs research's split file, so only research can run it. |
| `README.md` | This file. |

Run the test from this folder. It needs python3 and no install.

```
python3 -I -B test_fake_adapter.py
```

## How trial() answers

`trial(task_id, seed, block)` returns one made-up result with ten fields: `taskId`, `repeat`, `recorded`, `costUsd`, `requests`, `usageKnown`, `wallSeconds`, `transcript`, `feedback`, `reason`.

- **Task ids.** Only the eight ids in `fake_adapter.TASK_IDS`. They are words, for example `fake-task-kettle`.
- **Seeds.** Only 5, 6, 7 or 8, as an int.
- **Block.** Exactly a str, or nothing. Outer white space is removed. A block over 6000 characters is cut at a line end before the trial.
- **Outcome.** `recorded` is `pass` or `fail`. Each task has one made-up word. A block that holds the word makes the trial pass. Without it about one trial in four passes, fixed by the task id and the seed. The same request always gets the same answer.
- **Transcript.** Line one is the marker `task_id=<id>;`. Then one line per message, with the role first.
- **Feedback.** A made-up evaluation: the reward, the database check, and each expected action as done or NOT done.
- **Charge.** Each fake trial is charged a made-up USD 0.012 and three requests.
- **A block the adapter cannot read** (a NUL character, or text that is not UTF-8) gives a row with `recorded` set to `infra`. Nothing is charged.

## How chat() answers

`chat(messages, max_tokens)` returns `{"status": 200, "text": ...}`.

- By default the text is a fixed made-up sentence. No model is called.
- You can pass your own function as `chat_fn` when you build `FakeAdapter`. It gets the messages and the token limit and returns the text. The model call is then yours. Its model and its spend go into your development record.
- An empty answer comes back as `text` set to null.
- The token limit is at most 2000.
- Each fake chat call is charged a made-up USD 0.001 and one request.

## Errors: cap and refused

There are two error kinds, as in the contract.

- **cap.** The account of the generation cannot afford the request. The caps are USD 1.5 and 1800 requests for one generation. A trial needs USD 0.2 and 100 requests free. After a cap error every later trial and chat call gets a cap error too. Send the end line. A cap error is not a failure.
- **refused.** The request is outside what the handle allows. After a refusal every later request is refused. In the measured run a refusal voids the run.

The fake refuses:

- a task id that is not in its list, before anything is charged;
- a seed that is not 5, 6, 7 or 8;
- a block that is not exactly a str;
- a chat message that names another task with the marker;
- any request after the end line;
- a call it does not know.

## The line channel

The contract's default transport is one JSON object per line. Your command writes requests on its standard output and reads replies on its standard input. `fake_adapter.py` run as a program serves that channel. `FakeAdapter.serve()` does the same inside python.

The message shape is the proposal in the contract. It is a proposal until it is agreed.

```
{"id": 1, "call": "trial", "taskId": "fake-task-kettle", "seed": 5, "block": ""}
{"id": 1, "ok": true, "result": {"taskId": "fake-task-kettle", "repeat": 5, "recorded": "fail", ...}}
{"id": 2, "call": "chat", "messages": [{"role": "user", "content": "hello"}], "maxTokens": 200}
{"id": 2, "ok": true, "status": 200, "text": "..."}
{"id": 3, "ok": false, "error": "cap"}
{"id": 4, "ok": false, "error": "refused"}
{"id": 5, "call": "end", "artifactPath": "<the path from the command's arguments>", "sha256": "<sha256 of the artifact file>"}
```

The end line gets no reply. The fake then reads the artifact, compares its sha256 with the one you reported, and counts its characters. `FakeAdapter.summary()` shows the outcome.

How the loop is given its task ids in the measured run is not fixed yet. It is part of the open point on the transport. Here, read them from `fake_adapter.TASK_IDS`.

## What the canary of the entry will check

Before any measured run research runs a canary of your entry. It runs one generation of the loop and no tau2 task. The contract's last clause lists six checks. In short:

1. From inside the command's isolation, task data, the launch directory and the ledger cannot be read.
2. A connection to anything but the metered model channel fails. Web search, fetch and foraging are off.
3. Every model call the loop reports is in the stage runner's record. The metered model channel is the only path to a model.
4. The stage runner's side refuses a request for a task outside its list. Research checks this with a probe client, not with your loop.
5. The artifact comes back as plain text of at most 6000 characters, with the sha256 the command reported. The generation started from the empty artifact.
6. The development record is read. It may list this fake adapter and tasks you wrote yourselves, and nothing else.

The entry's sha256 at the canary it passes and at the measured run must be equal. An entry that is changed after any canary passes a new canary first.

Research's side of the canary is not built yet. This folder does not run it.

## What to write in the development record

- Every set of trials against this fake adapter: the count of trials, the model and the spend. `FakeAdapter.summary()` gives the counts of one handle.
- Every task you write yourselves: a one-line description and the sha256 of its text, with the count of trials, the model and the spend.
- The signed statement of the development rule.

The contract allows this fake adapter and tasks you write yourselves, and nothing else. A task that the record does not list is not one of the allowed tasks.
