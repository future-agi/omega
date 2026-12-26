# Workflow threads: variations and store limits
<!-- page: type=reference status=ready backed-by=examples/docs/how-to/workflows/hw2/workflow-threads.ts applies-to=sdk -->

This page holds waiting-run resume, crash takeover variations and store limits for [Keep workflow state on a thread](keep-workflow-state-on-a-thread.md).

## Variations

- **A run that waits.** When the thread's newest run is `waiting` at a wait or an approval step, the next `runWorkflow` on the thread resumes that run with the call's input as the answer: the wait step's `value`, or the approval's decision (`true`, `false` or `{ approved, reason }`). The run keeps its id. LangGraph's `Command({ resume })` carried this value.
- **A process that stops mid-run.** The record of a run between rounds is marked running. The next `runWorkflow` on the thread, from any process, resumes it from its last saved round with the input it started with, and returns that run; call again for a new input. A step that was running when the process stopped runs again.
- **No thread.** A `checkpointer` without a `threadId` saves each run as its own record, round by round. [Resume after a crash](resume-after-a-crash.md) continues such a record.
- **Neither option.** `runWorkflow` saves nothing.

## Store limits

> [!WARNING]
> **Limits.**
> - A store with `listByThread` finds a thread from any process: the in-memory, file and SQLite run stores have it. With another store, a thread is found only in the process that saved it, through the last 100 run ids the checkpointer kept.
> - Only the state channels carry over to the next run on a thread; step outputs belong to the run that made them.
> - A `before` breakpoint on an entry step does not pause a run that starts from the thread's state.
> - A run that stops mid-way in another process is resumed by whichever caller marks it first; a store without `saveIf` cannot tell two such callers apart.
> - While a run is going in one process, a call on its thread from another process on the same Linux machine throws `WorkflowThreadBusyError` with reason `run_in_progress`; once that process is gone, the next call takes the run over at once. On macOS and Windows, between two machines or containers, over a store without `saveIf`, and when the run goes in a worker thread (`node:worker_threads`), a run still going looks the same as a stopped one: the second call resumes it too, and a step can run twice.
> - The refusal starts with the run's first saved checkpoint. Until then nobody can see the run, so two calls that start together both run, and a step such as a card charge runs twice. The same holds during a whole run with `durability: "exit"`, and while the entry node of a graph works when that node is a tool, an agent or a workflow (`defineWorkflow` puts an input step in front of it, unless you give it `edges`). **Call a thread from one process at a time**, and give a step that must not run twice an idempotency key ([Make side effects idempotent](make-side-effects-idempotent.md)).
> - When a call ends because its store cannot be reached, other processes are refused until up to a minute after the store is back. If the process closed the store first, if the store stays away for a day, or if the outage ended more than 1000 runs at once (then the first of them), they are refused until that process ends or calls the thread itself. The same holds when the folder of a file store is unmounted or moved during a run and the process can write to the empty one in its place. The run then ends as usual (a call that was an answer throws `WorkflowRunClaimError` after its steps are done), but its end is saved there. Once the old folder is back, the call that goes on with the thread repeats the steps after the last save in it.
> - Make one checkpointer per store in a process and use it for every call. A second checkpointer over the same store does not know which runs the first one has going, and resumes them. Calls that start together both run with one checkpointer too.
> - Steps of one round are saved together. When a process stops while two steps run side by side, both run again, also the one that had finished.
> - The in-memory, file and SQLite run stores support delete and prune; the encrypted store does too when the store it wraps does (see [Encrypt checkpoints at rest](encrypt-checkpoints-at-rest.md)). Over an encrypted store, delete and prune reject with `unknown_key` and `undeletableRuns` when runs sealed under a key the provider does not hold are left, and with `unattributed_record` and `undeletableRuns` when a sealed run without a thread token that decides its thread may belong to the thread: before they change anything when the run opens to the thread, and after they remove or trim the rest when it cannot be opened; delete also refuses before it changes anything when a run the thread's token selects opens to another thread, or does not open and carries a token under another key than the one that sealed it. When runs under a missing key and sealed runs that cannot be opened both remain, `unknown_key` takes precedence over `unattributed_record`, and `undeletableRuns` is the sum of both counts; a refusal before anything changes comes first, with `unattributed_record`, and its count leaves out runs under a missing key; prune checks for missing keys before it trims, and delete removes plaintext rows of the thread together with sealed ones. Other stores throw `WorkflowThreadLifecycleUnsupportedError`. A thread with a run going in this process refuses with `run_in_progress`.

<details><summary>Source</summary>

The busy and taken-over refusals: `packages/core/src/workflow-thread-checkpointer.ts:469-498`. A waiting run's answers: `packages/core/src/workflow-thread-checkpointer.ts:529-542`. The fallback for stores without `listByThread`: `packages/core/src/workflow-thread-checkpointer.ts:227-251`.

</details>
