# LangGraph adapter: native thread copy (maintainers)

Internal storage primitive behind Studio's thread copy. The user-facing route,
`POST /studio/v1/threads/{threadId}/copy`, is described on the public LangGraph
page ("Copy a thread"). This note covers the primitive and its transport.

`supports_thread_copy(agent)` reports a local storage capability for a native
compiled graph with no preconfigured checkpointer, with
`langgraph-checkpoint==4.3.1` and `langgraph-checkpoint-sqlite==3.1.3` installed.
The bridge child advertises it as `threadCopy: "idle-full-history-v1"` in describe
and serves `POST /omega-bridge/v1/threads/{sourceThreadId}/copy`, reserving both
thread IDs against runs, forget and other copies until the copy settles. Studio
calls that route through the protected worker. Importing adapter metadata still
does not require the optional SDK.

The synchronous `copy_thread(agent, *, source_thread_id, target_thread_id,
source_data_dir, target_data_dir)` primitive copies the complete native store and
remaps the thread ID in every checkpoint and write row. It preserves checkpoint
namespaces, ancestor links, task paths, indices, serialized state and metadata.
It does not call the graph, model, or the SDK's unimplemented thread-copy method,
and does not reconstruct state from conversation history.

The caller must reserve both threads as idle for the entire call and supply
absolute, symlink-free, owner-private directories on a trusted filesystem. Do not
call it while either thread is running or closing. The source must contain a
completed adapter-owned store; the distinct target directory must already exist
and be empty. A regular source database with mode `0644` inside its private
directory is accepted without changing its permissions or contents.

The primitive validates the pinned SQLite schema and rejects mixed source thread
IDs, missing state, unsupported schemas or versions, external savers, unsafe
paths and nonempty targets. It stages the idle source files, including any WAL or
journal, before opening SQLite, so recovery cannot alter the source. SQLite's
backup operation preserves the full store. Both database handles close before
no-clobber publication of the `0600` target database; failures clean only the
operation's staging directory.

> **Limits:** The primitive itself is not an endpoint; the bridge child and
> Studio provide the idle reservations around it. It provides no asynchronous
> cancellation, cross-process writer exclusion, cross-store transaction or
> crash-atomic publication guarantee. Studio schedules removal of a target whose
> copy failed before Studio committed it; it never removes a committed copy.

## Fork at a checkpoint (TypeScript side)

A second capability, `threadFork: "idle-root-checkpoint-v1"`, is parsed separately from `threadCopy` (`protocol.ts`). `BridgeClient.copy`
takes an optional `checkpointId`, sends it only when given and maps the child's 409 `checkpoint_not_found`,
`thread_fork_subgraph_unsupported` and `thread_fork_markers_unsupported` and a 400 to value-free results. `forkBridgeThread(source, target,
checkpointId)` on the entry app is gated on `threadFork` alone and answers `unsupported` otherwise. It travels over its own worker call, so
a worker that predates it cannot read it as a whole copy; the worker validates the id (printable, single line, at most 200 characters) before it
reaches the child. Studio's `thread-copy.ts` plans the ancestry from the Studio run index and lineage before any write.

A fork's last run ends at the chosen checkpoint and is stored as a run paused there (Studio status `interrupted`, core status `waiting`,
last checkpoint the chosen one), so Continue on it resumes from the chosen checkpoint and never from a later checkpoint of the source. A fork at
the source run's own last checkpoint, and a whole copy, keep the source's status and last checkpoint unchanged.

## Fork primitive (Python side)

`copy_thread(..., checkpoint_id=...)` in `_langgraph_thread_copy.py` forks instead of copying everything. Refusals run on the staged
bytes before any write, in this order: not a root checkpoint of the source (`checkpoint_not_found`), any subgraph row
(`thread_fork_subgraph_unsupported`), a marker below the source head (`thread_fork_markers_unsupported`); they raise
`registry.ThreadForkRefused` with the code only. Kept rows are the chosen checkpoint's `parent_checkpoint_id` chain; at the head the
markers are rebound as in a copy. On Postgres, channel blobs are keyed by channel version, not checkpoint: only the blobs of the kept checkpoints' channel versions are copied (matched against their `channel_versions`, in the same transaction); a whole copy still copies every blob. The pause proof reads the pruned clone (SQLite) or the copied rows (Postgres). Describe advertises
`threadFork: "idle-root-checkpoint-v1"` where both `threadCopy` and native replay hold and the adapter's hook takes `checkpoint_id`.
