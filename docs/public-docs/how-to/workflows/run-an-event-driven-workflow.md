# Run an event-driven workflow
<!-- page: type=how-to status=ready backed-by=examples/docs/orchestration/workflows/event-workflow.ts evidence=ci applies-to=sdk -->

Run work as typed events that handlers pick up by type, when steps fan out and join in ways a fixed graph of edges does not describe.

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Workflows](../../orchestration/workflows.md) for the graph model this page is an alternative to.

## Steps

<!-- steps -->
### Define the events and handlers

`workflowEvent` makes an event kind, and `handle` registers a handler for one or more kinds. A handler may return an event to send. The start handler sends three `part` events; the second handler joins them.

<!-- include: examples/docs/orchestration/workflows/event-workflow.ts#L6-L19 -->
```ts
  const startEv = workflowEvent<{ topic: string }>({ name: "start" });
  const partEv = workflowEvent<string>({ name: "part" });
  const doneEv = workflowEvent<{ topic: string; parts: string[] }>({ name: "done" });

  const workflow = createEventWorkflow<{ topic: string }>({ name: "outline" });
  workflow.handle([startEv], (ctx, event) => {
    ctx.state.topic = event.data.topic;
    for (const part of ["intro", "body", "close"]) ctx.sendEvent(partEv.with(part)); // (1)
  });
  workflow.handle([partEv], (ctx, event) => {
    const parts = ctx.collectEvents(event, [partEv, partEv, partEv]); // (2)
    if (parts === undefined) return undefined;
    return doneEv.with({ topic: ctx.state.topic, parts: parts.map((part) => part.data) });
  });
```

<!-- annotations -->
1. `ctx.sendEvent` queues the event for every handler that lists its kind, and puts it on the run stream.
2. `ctx.collectEvents` returns `undefined` while it lacks an event for any entry of the list. Once it holds one event for each entry, it returns them in list order.

### Run it up to the stop event

<!-- include: examples/docs/orchestration/workflows/event-workflow.ts#L21-L22 -->
```ts
  const { data, state } = await workflow.run(startEv.with({ topic: "ice" }), { until: doneEv }); // (1)
  return { data, state };
```

<!-- annotations -->
1. `run` sends the start event, reads the stream up to the `doneEv` event, and returns its data with the run's state.
<!-- /steps -->

To send events into a live run, use `workflow.createRun()` and read `run.stream.until(doneEv)`. A run stays open while it is idle. `until`, a failure, `run.abort` or `timeoutMs` ends it.

For asking a person in the middle of a step, see [Pause an event-driven workflow for human input](run-an-event-driven-workflow-human-input.md).

## Check that it works

<!-- verified-by: examples/docs/orchestration/workflows/event-workflow.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/workflows/event-workflow.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/workflows/event-workflow.ts -->
```text
{"data":{"topic":"ice","parts":["intro","body","close"]},"state":{"topic":"ice"}}
```

## If something goes wrong

A failed run rejects `done`, `run()` and stream reads with one `EventWorkflowError`; its `code` says why.

- `handler_failed`: a handler threw. The thrown value is the error's `cause`.
- `invalid_handler_result`: a handler returned a value that is neither `undefined` nor an event.
- `max_handler_runs`: the run started more than `maxHandlerRuns` handler invocations (1000 by default). A handler that sends its own event loops, and stops when it hits this.
- `max_queued_events`: unread stream events, queued invocations and collected events passed `maxQueuedEvents` (10000 by default). Read the stream, or raise the cap.
- `aborted` and `timeout`: the signal fired, `run.abort` was called, or `timeoutMs` passed.
- `wait_timeout`: a `ctx.waitForEvent` call passed its own `timeoutMs`. A handler that lets it escape fails the run with this code.
- `invalid_event`: `sendEvent` got a value that `workflowEvent` did not make. Inside a handler, this fails the run.
- `run_closed`: `sendEvent` or `ctx.waitForEvent` was called after the run settled. A wait that is still open when the run succeeds rejects with it too.
- `workflow_sealed`: `handle` was called after the first run started.
- `invalid_handler`: `handle` got an empty or unknown event list, a value that is not a function, or a bad `concurrency`. `ctx.waitForEvent` rejects with it for a value that is not an event kind, a `waiterEvent` that `workflowEvent` did not make, a `waiterId` that is not a string, `requirements` that are not an object, or a bad `timeoutMs`. It is a `TypeError` that carries this `code`.

## Limits

> [!WARNING]
> **Limits.**
> - A run lives in memory: it has no checkpoint, and a process exit ends it. A pending wait does not survive a process exit.
> - A run has no retry policy.
> - The stream has one reader at a time.

<details><summary>Source</summary>

`createEventWorkflow`, the caps and the error codes: `packages/core/src/event-workflow.ts`.

</details>

## Related

<!-- cards -->
- [Workflows](../../orchestration/workflows.md): the graph model with checkpoints, approvals and resume.
- [Resume after a crash](resume-after-a-crash.md): durable runs, which an event workflow is not.
<!-- /cards -->
