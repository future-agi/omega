# Call a deployed agent over A2A
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/a2a-endpoint.ts applies-to=cli -->

Send an entry a message, stream a new message, and cancel a task through the deployment's A2A endpoint.

## Before you start

- A served or deployed project, its runtime URL and an entry ID. The example serves a keyless project with one entry, `greet`. It starts the server in code; [Try it on loopback](../../deploy/a2a-endpoint.md#try-it-on-loopback) runs the same calls against `omega serve`.
- With the default authentication, the deployment's access token. Streaming also needs permission to stream runs.

## Steps

### Call the endpoint

Send each call as one JSON-RPC 2.0 object to `POST /a2a/<entryId>` with `Content-Type: application/json` and the token as `Authorization: Bearer <token>`.

<!-- include: examples/docs/how-to/deploy/hd/a2a-endpoint.ts#L80-L84 -->
```ts
    const endpoint = `${server.url}/a2a/greet`;
    const post = (id: string | number, method: string, params: unknown, accept = "application/json") =>
      fetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${token}`,
        "content-type": "application/json", accept }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(65_000) });
```

### Send a message and read the task

`SendMessage` uses the A2A v1 message shape, with `role: "ROLE_USER"` and one text part. It waits for the run by default and returns the task in `result.task`. `GetTask` takes `params.id` and returns the task in `result`; positive `historyLength` includes the successful run's reconstructed agent-output message.

<!-- include: examples/docs/how-to/deploy/hd/a2a-endpoint.ts#L91-L94 -->
```ts
    const message = (text: string) => ({ role: "ROLE_USER", messageId: `message-${text}`, parts: [{ text }] });
    // v1 method names; SendMessage blocks by default and wraps its task in result.task.
    const sent = await rpc<{ task: Task }>(0, "SendMessage", { message: message("Ada") });
    const read = await rpc<Task>("read", "GetTask", { id: sent.body.result.task.id });
```

### Stream a new message

`SendStreamingMessage` needs `Accept: text/event-stream`. The stream sends the task first, then the final artifact and the terminal status. It reports the task's lifecycle and final output, not tokens. To reattach to a running task's stream, send `SubscribeToTask` with only the task ID in `params.id` and the same `Accept` header; the first event is the current task, and a task that has already finished returns JSON-RPC error `-32004`.

<!-- include: examples/docs/how-to/deploy/hd/a2a-endpoint.ts#L95-L97 -->
```ts
    // Lifecycle/final-output SSE, not token streaming.
    const response = await post("stream", "SendStreamingMessage", { message: message("stream") }, "text/event-stream");
    const frames = await collect(response, () => writeFile(join(root, "stream.ready"), ""));
```

### Cancel a task

With `configuration.returnImmediately` set to `true`, `SendMessage` returns without waiting. `CancelTask` then takes only the task ID; it and `GetTask` return the task directly in `result`.

<!-- include: examples/docs/how-to/deploy/hd/a2a-endpoint.ts#L100-L106 -->
```ts
    // Hold this run so completion cannot race cancellation. GetTask and CancelTask return result directly.
    const started = await rpc<{ task: Task }>("start-cancel", "SendMessage", {
      message: message("cancel"), configuration: { returnImmediately: true }
    });
    const params = { id: started.body.result.task.id };
    const canceled = await rpc<Task>("cancel", "CancelTask", params);
    const canceledRead = await rpc<Task>("read-cancel", "GetTask", params);
```

## Check that it works

After `SendMessage`, `GetTask` shows `result.status.state` as `TASK_STATE_COMPLETED`, with the reply in `result.artifacts`. The streamed events end with a terminal status, and after `CancelTask`, `GetTask` shows `TASK_STATE_CANCELED`.

## Limits

- A shared 60-second abort signal bounds upstream calls and authorization waits, not body reading or run lifetime. A blocking send waits for its run to stop (end, wait for input or pause) and ends early only when the caller disconnects or the server closes. Disconnecting stops a stream without canceling the run.
- Task reads support output history, `ListTasks` lists tasks, and `contextId` or `taskId` supports the corresponding conversation or waiting-task continuation; a message may carry up to 32 text, data and file parts (file parts as inline base64; a file URL is refused).

## If something goes wrong

- HTTP `406` on a streaming call: add `Accept: text/event-stream`.
- `Operation not permitted`: the token is not allowed to stream runs, or to perform the call.
- JSON-RPC error `-32002`, `Task is not cancelable`: only a queued, running, waiting or paused task can be canceled.

## Related

- [Use a deployment through A2A](../../deploy/a2a-endpoint.md)
- [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md)
