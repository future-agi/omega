# Pruning threads

`POST /studio/v1/threads/prune` (`pruneThreads`, tag `Threads`) deletes multiple
threads independently. The body contains 1–1000 distinct nonempty string IDs
with well-formed Unicode (unpaired surrogates are refused):

```json
{ "threadIds": ["thread-a", "thread-b"], "strategy": "delete" }
```

`updatedBefore` is optional: an ISO-8601 instant with a time and offset, such as
`2026-11-19T12:00:00.000Z`. When set, a thread whose last activity (the same
measure as the thread list's `updatedAt`) is not strictly before it is not
deleted and is skipped as `thread_changed`. The check runs inside the thread's
admission, in the same step as the delete, so a thread updated after the caller
read its age is kept. A malformed value returns HTTP 400 `invalid_request` with
`details.field: "updatedBefore"`. Without it the server deletes every ID as before.

`strategy` is `delete` (the default) or `keep_latest`; every other strategy returns
HTTP 400 `invalid_request` with `details.field: "strategy"`. Unknown fields, duplicate IDs, invalid IDs, empty
batches and batches larger than 1000 are also refused before any deletion. These
validation errors do not echo IDs.

A successful request returns HTTP 200, even when some or all IDs are skipped:

```json
{
  "deleted": [{ "threadId": "thread-a", "deletedRunIds": ["run-a"], "keptRunIds": [] }],
  "skipped": [{ "threadId": "thread-b", "code": "thread_busy" }],
  "prunedCount": 1
}
```

Each array preserves request order. With `delete`, `prunedCount` equals `deleted.length`.
Each thread that is deleted or trimmed leaves its own receipt (`thread.delete`, or
`thread.update` for `keep_latest`) under operation `pruneThreads`. If a receipt cannot be written, the thread stays
changed, the batch goes on, and the answer names the thread in `receiptFailed`.
Deletion uses the same per-thread admission, execution/approval busy check,
session revocation, bridge cleanup, run deletion and idempotency cleanup as
single-thread DELETE. Each thread's admission is released before the next is
taken; this is not an all-or-nothing transaction. If a thread's receipt cannot be
written after the thread is removed or trimmed, the batch goes on and the answer
names that thread in `receiptFailed`; the server also logs the thread ID and an error code
(never the thread's content) so an operator sees it even when the caller ignores the field. The `studio-receipt-id` header is set only
for a single-thread request; read each thread's receipts from the receipt list.

On agent-server, the operation requires `threads:delete`. Each ID additionally
receives the ordinary `deleteThread` authorization decision, including its
persisted metadata resolved by `bindThreadResourceAuth`. Every ID is decided
before any thread is touched. An ID the policy refuses (for example a thread
owned by another user) is skipped as `thread_not_found`, exactly like an ID that
does not exist: the same status, the same body, no policy status or reason, and
the thread is left unchanged. The other IDs in the request are processed as if
the refused one had not been named. A failure part way through the batch (any
failure other than a busy, missing or refused thread, which are skipped) keeps the
removals already made and its error does not name the threads already removed or
trimmed: list the threads, or read the `pruneThreads` receipts, to see which were.
A `pruneThreads` allow decision may carry the same server-stamped metadata
`filter` as `listThreads`; that scope is enforced by Studio under admission.
Caller-supplied scope headers are not trusted. Expiry and cron-cleanup headers
have no effect on pruning; those behaviors remain DELETE-only.

Client examples (both return the response body unchanged):

```ts
const result = await client.threads.prune(["thread-a", "thread-b"], {
  strategy: "delete",
  signal: controller.signal,
});
```

```python
result = client.threads.prune(["thread-a", "thread-b"], strategy="delete")
# The asynchronous facade supports the same keyword-only option:
result = await async_client.threads.prune(["thread-a"], strategy="delete")
```

Both clients reject invalid IDs, unsupported strategies and out-of-range batch
sizes locally, before making a request. The TypeScript client takes up to 1000
IDs; the Python client still takes up to 100. No automatic retries are performed.

## keep_latest

`keep_latest` keeps each thread and its newest checkpoint, and removes older
checkpoints. Under the same per-thread admission and busy check as delete:

- Older runs that ended (succeeded, failed, cancelled or interrupted) are deleted
  whole, as DELETE deletes a thread's runs.
- A waiting or paused older run keeps its checkpoints, since it can still go on
  from them. Runs the project's own run store holds are kept too.
- The thread's state head (the run `GET /studio/v1/threads/{threadId}/state`
  reads) keeps its steps and its last checkpoint when it ended or is paused, so
  state answers as before, history returns the one checkpoint, and Continue, a
  fork or a rerun work from it. A head waiting at an interrupt keeps all of its
  checkpoints.
- A bridge thread or an Omega Agents session is skipped with
  `checkpoint_not_prunable`: its checkpoints live with the agent's own process or
  session.

The answer reports each thread kept in `pruned`, in request order; `deleted` is
empty and `prunedCount` equals `pruned.length`:

```json
{
  "deleted": [],
  "skipped": [],
  "prunedCount": 1,
  "pruned": [{ "threadId": "thread-a", "checkpointId": "cp-3", "deletedRunIds": ["run-a"],
               "keptRunIds": [], "removedCheckpoints": 4, "keptCheckpoints": 1 }]
}
```

The run event log of a kept run (its stream replay) is left as it was. On
agent-server, `keep_latest` takes the same `threads:delete` permission and the
same per-ID `deleteThread` decision as delete.
