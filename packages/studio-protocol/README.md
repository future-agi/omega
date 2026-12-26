# `@omega/studio-protocol`

Versioned, JSON-safe DTOs for the local Omega Studio surface. The protocol keeps manifest, graph, run, checkpoint, event, and structured error contracts separate from the HTTP service so a future CLI or UI can consume the same shapes without importing server code. Active responses are explicitly `status: "running"`, `endedAt: null`, and carry the genuine runner `executionId` plus `eventOffset`; durable responses are typed finished or waiting records. Resume requests can carry one server-resolved approval `{ nodeId, approved }`, while initial requests reject reserved workflow control bags.

`GET /studio/v1/info` advertises `content-lane-off` when Studio runs with content capture off, including when no runnable entry is available. The display and API mask uses reviewer instructions recorded in any run of the thread, including retries and sibling branches. It replaces literal copies with `reviewer note withheld` in all linked runs' covered views; an unlinked run uses its own decisions. Local capture shows the recorded text without this mask. Respond receipts use `detail.responseWithheld`: `false` for a recorded instruction, `true` for a masked one. The field may be absent on older receipts; their mask text alone cannot distinguish a withheld instruction from identical literal text. Masking a receipt for display does not change the sealed entry or its hash. New off-lane receipts seal placeholders; a receipt sealed under local capture can still hold the original text. `content-lane-off` does not mean the model received the placeholder or that saved execution state was scrubbed. See [Studio content capture off](../../docs/public-docs/reference/cli/dev.md#studio-content-capture-off) for the later-turn API check, output boundaries and escalation steps.

Stopped deployments refuse work admission with HTTP 503 `deployment_stopped`. Stop/resume receipts use actions `deployment.stop` / `deployment.resume`, the actor, and detail fields `reason` and `cancelInFlight`. A stop with `cancelInFlight: true` can escalate an admission-only stop. A retry can publish a local stop that did not reach the shared row. See [deployment operations](../../docs/public-docs/deploy/deployment-operations.md#stop-and-resume-a-deployment) for stop and resume responses.

Top-level request metadata keys that hold control state are reserved and refused at intake with `400 invalid_run` and `details: { field: "metadata.<key>", reserved: true }`: initial runs refuse `workflowApprovals`, `workflowResumes` and `workflowRunClaim`; resumes refuse `workflowRunClaim` (core's server-owned resume claim). The same names nested inside metadata, or anywhere in workflow input, are ordinary user data and are accepted. Public run projections omit core's claim marker at the stored record's top-level `metadata.workflowRunClaim`. Of a run request's metadata, a run view publishes only the namespaces in `PUBLISHED_REQUEST_METADATA_KEYS`: `a2aTask`, `channelHeldByStop` (`{ admittedAt, heldAt, releasedAt }`, ISO times, on a run started after a deployment stop held its message), `channelStartedBy` (`{ channel, userId }`, the channel user who sent the message) and `channelDelivery` (`{ slackRetry?, duplicatesDropped? }`). Studio keeps the three `channel*` keys only on a run that `omega serve`'s own channel client started, and drops them from every other start. On a failed run, `metadata.refusal` comes only from the runner's terminal `refusal` field: for example, `{ "kind": "policy" }` for a guardrail block. A cancelled run, or an older failed record with no terminal field, does not publish a refusal from caller metadata. Claim-storage failures use `storage_unavailable` (HTTP 503) with retryability and unknown-commit-outcome details; claim conflicts stay `invalid_run` (HTTP 409). Stored JSON formats stay as they were. Projection, serialization and error-body behavior are covered by deterministic protocol tests.

For reviewer notes, Studio returns stored input-derived output, steps, checkpoints, approvals and event payloads verbatim except for the masks applied with [Studio content capture off](../../docs/public-docs/reference/cli/dev.md#studio-content-capture-off), including withheld approval reasons and edited values in approval resolutions. The read-time mask on SQLite and Postgres does not mutate the core record or rewrite stored events or traces. Studio uses the same stored JSON formats as before the thread-wide mask. Covered projections include run and join views, Chat, request history, state, checkpoints, thread history and state projections, live and replayed streams, Calls, traces and trace trees, totals, interrupts and receipts (including change and replay views), and dataset rows derived from a step. The mask does not cover separate memory or store data, experiment or evaluator records, or serialized webhook bodies. A later Chat turn uses raw stored reply history as model input; the caller's view of that history in `GET /studio/v1/runs/{runId}?include=request` is masked with capture off.

The project contract: `parseStudioProjectManifest` reads `omega.studio.json` (a bad entry declaration becomes that entry's error; duplicate or unusable ids refuse the file), and `StudioInfo`, `StudioEntry`, `StudioGraphDocument` (`studio-graph/1`), `StudioEntrySchemas` (`studio-schemas/1`) and `StudioEntrySubgraphs` (`studio-subgraphs/1`) are the `/studio/v1` bodies. `src/conformance/` holds their JSON Schemas, the OpenAPI 3.1 document built from one operation table, a validator for exactly the schema subset used (it throws on any other keyword), and the `shape` suite: `node dist/conformance/cli.js shape --base-url http://127.0.0.1:<port>` checks every operation on every entry of a running server, including each declared error status, and exits 0 only when every response matches. `openapi/studio-v1.openapi.json` and `openapi/omega.studio.schema.json` are generated copies (`node dist/conformance/cli.js openapi --out openapi`); a test fails when they drift. The document is assembled from per-module fragments: `src/conformance/openapi-modules.ts` lists each module once (its operation table, its component schemas, its tags), and `openapi/fragments/<module>.json` (with `document.json`, the head, and `core.json`, the server, entry and document operations) are generated from that list; `assembleStudioOpenApi` puts them back together, and the drift test checks that the checked-in document equals what the checked-in fragments assemble to and refuses a fragment nobody registered or an operation two fragments declare. A new module is its pair of files and one line in the index. `studioOpenApiDocument({ mode: "serve", deployment, authHandlers })` (where `authHandlers` is true exactly when the auth action table's handler lookup resolves at least one function from the `auth` option passed to `startAgentServer`) is the document `omega serve` answers with (`openapi-voice.ts`): the same operations, worded for a deployment's bearer token, naming the deployment and revision, with `/info`'s server name `omega serve`; a test finds no "omega dev" in it. The `shape` suite reads the target's `/info` first and checks against the document that server serves, so it runs against a deployment as well as `omega dev`.

The run model: `thread.ts` (threads, whose status and state are derived from their runs; `StudioRunView` with its thread and entry; the versioned run request with an optional `entry`), `history.ts` (`StudioRunState`, checkpoint pages ordered `newest_first` with a `before` cursor, and the stream frames `studio.replayed`, `studio.end` and the thread envelope `{ runId, seq, event }` under the id `runId:seq`) and `auth.ts` (the per-start token: 32 random bytes in base64url, sent only as `Authorization: Bearer`, carried once in the page link's `#t=` fragment; origin normalization for `--allow-origin`; the CORS and private-network header sets; `studioPlatformLink()`, the `#connect=<url>&t=<token>` link for a host app) and `embed.ts` (`omega-embed/1`: the messages a host page and the framed Studio page exchange, with strict parsers; `openapi/omega-embed-1.json` is the fixture a host keeps byte-identical). Every operation but the OpenAPI document and `/docs` declares `401`; the shape suite needs the token (`--token-file <file>` or `--token <t>`) and creates threads and runs on the server it checks (`--entry <id>`, `--input <json>`; default: the first runnable entry with `{}`). It continues runs it paused before that entry's output node, and resumes runs of the first runnable entry with a top-level `approval` node: a project without such an entry (or whose run entry's output node is an entry node) leaves `resumeRun` (or `continueRun`) `200`/`202` not exercised, and the suite says so and fails.

An interrupt with an explicit approval policy advertises the same actions in `decisions` and `allowedDecisions`.
Submit the `edit` action as `{decision: "approve", edits}`; `edit` is not a resolve request or resolution verb.
A listed `reject` does not grant `respond`.

On `omega serve`, send `Idempotency-Key` with `POST /studio/v1/crons`, `POST /studio/v1/threads/{threadId}/crons` or `DELETE /studio/v1/crons/{cronId}` to retry a write safely. For example, retry `POST /studio/v1/crons` with the same key and `{"schedule":"@daily","input":{}}`: even after a restart the server returns the original `201`, cron view and `Location`, without scheduling a second cron. A keyed delete replays its `200`. Reusing the key for a different request returns `422 idempotency_conflict`; a matching request still in flight returns `409 idempotency_in_flight`.

`GET /studio/v1/runs/stats` answers `StudioRunStats` (`parseStudioRunStats`, client `getRunStats()`): `{ runs, lifecycle: { count, sumSeconds }, queue: { pending, running }, workers? }`, counts of the caller's authorized runs by status and the server's `--max-concurrent-runs` capacity (`workers` is left out for a caller scoped by a policy filter, since it is server-wide). It takes no query parameter and never carries per-run data; it is authorized as `runs:search`. Run lists (`GET /studio/v1/runs` and `/studio/v1/threads/{threadId}/runs`) return `StudioRunListPage`: `{ runs, total, nextOffset }`, newest first; each `StudioRunListItem` carries the run's `traceId`, the one `GET /studio/v1/runs/{id}` reports (empty while the run is queued). Optional `status` selects one or comma-separated reported statuses (`running`, `succeeded`, `failed`, `waiting`, `paused`, `interrupted`, `cancelled`, `queued`); `limit` is 1–1000 (default all), `offset` is a nonnegative safe integer (default 0). Status filtering and paging follow authorization; `total` counts matching authorized runs before paging and `nextOffset` is null at the end. `GET /studio/v1/runs` also takes `traceId` (1–256 characters), keeping only the run(s) with that trace id; the thread list refuses it. Invalid values and unknown query keys are `400 invalid_request` with `details.field`. Example: `/studio/v1/threads/{threadId}/runs?status=succeeded,failed&limit=10&offset=0`. `StudioClient.listRuns(query?)` takes an optional `StudioRunListQuery` (`{ traceId?, status?, limit?, offset? }`); without one it lists every run.

The run protocol: `stream-modes.ts` (`StudioStreamMode`, the eight `streamMode` values, `parseStudioStreamModes` for `streamMode` and `subgraphs`, the mode frame `{ mode, runId, seq, ns, data }` with its `values`, `messages` (a frame with `retracted: true` withdraws the earlier pieces of its `callId` and `turn`) and `custom` data, and `emitStudioCustom(name, data)`, which sends JSON to the `custom` mode of the Studio run executing the code and does nothing elsewhere) and the run policy of a run request: `multitaskStrategy` (`reject`, `enqueue`, `interrupt`, `rollback`), `onDisconnect` (`cancel`, `continue`), `afterSeconds` and `durability` (`sync`, `exit`, `async`), reported on a run view as `policy` with `startAfter` and `rerunOf`. `POST /runs/{id}/cancel` takes `action=interrupt|rollback` and `wait=true|false` (`parseStudioCancelRequest`; `wait=false` answers `202` once the run is signalled; `StudioClient.cancel(id, action, { wait })`), and `POST /runs/{id}/rerun` takes only policy fields. A run's status may be `queued`. `StudioClient.streamRunModes` and `StudioClient.rerun` call them; the shape suite covers each.

The task tree: `tree.ts` (an Omega-only projection). A `tree` entry's run sends each tree event as `custom` data named `omega.tree`: a `StudioTreeEvent` (`studio-tree/1`, a seq per tree execution, the event's task snapshot with its parent, depth, status and attempts, the certificate's verdict, evidence and kind with the output it checked (evidence too long for an event is left out, never cut, and `evidenceLeftOut` gives its length), and `changes`, the other tasks that changed without an event of their own). `studioTreeEventOfFrame` reads one from a `custom` mode frame and `parseStudioTreeEvent` validates it field by field; `foldStudioTree` folds events in order into the tree as it was then (each task's verdict, its certificates in order, and `revised` when its goal changed), starting over on a new tree execution. `StudioTreeResult` is the tree step's output. `defineStudioEntry({ kind: "tree", run })` declares the entry in a project module; `run` gets `runTree` (core's `runVerifiedTaskTree`, watched) and the run's abort `signal`.

Societies: `society.ts` (an Omega-only projection). A `society` entry's run sends custom data named `omega.society`: a `StudioSocietyFrame` (`studio-society/1`, `frame` 1, 2, 3, ... per society execution, `after` the core sequence it follows). An `event` frame is one event the society tree journaled, as core recorded it (`runId`, `sequence` contiguous from 0, `kind`, `nodeId`, `metadata`; metadata too large for a frame is left out, never cut, and `metadataLeftOut` gives its size). Studio adds what it observed without deciding anything: `start` (the root goal and every candidate), `bid` (each role bid the society's bidding model returned, abstained on or failed), `formed` (a node's roster from the runtime's own formation record, once its members settle) and `end`. `studioSocietyFrameOfFrame` and `parseStudioSocietyFrame` validate one; `foldStudioSociety` folds frames into the society as it was then (nodes, members with their roles, bids, held task, messages and task counts, roles in lane order, and whether the sequences were contiguous). `StudioSocietyResult` is the society step's output. `defineStudioEntry({ kind: "society", run })` declares the entry; `run` gets `runSociety` (core's `runSocietyTree`, watched) and the run's abort `signal`.

Handoffs: `handoffs.ts` (an Omega-only projection). `StudioHandoffGraph` (`studio-handoffs/1`) is an entry's declared routes: one per pair of agent nodes the specs' `handoffs` and `handoffPolicies` connect, with `requireApproval` (the lock) and the policy, the agents as declared (the About tab), routes to agents the graph does not run, and the workflow edges into agent nodes. A run's delegations are stored as Studio events of kind `studio.handoff` (in the `events` and `debug` stream modes, never `custom`), each with a `StudioHandoffDelegation` as its metadata (the task id, the edge, both parties, the objective and approval requirements); `studioHandoffDelegationOfFrame` reads one from an `events` frame and validates it, and `foldStudioHandoffs` puts each on the route between the nodes its edge joins, once per task id.

Agent runs: `agent-runs.ts` (an Omega-only projection). A tool's code can run agents itself (`app.run("planner")`, then `app.run("reviewer")`: a team written as one tool step). Each such run started inside a tool step is stored as a Studio event of kind `studio.agent_run` (`STUDIO_AGENT_RUN_EVENT_KIND`, in the `events` and `debug` stream modes, not `custom`), once at its start and once at its end, with a `StudioAgentRun` (`studio-agent-runs/1`) as its metadata: `runId` (the runtime's), `agentId`, `agentName` (null when the spec declares none), `nodeId` (the tool step), `status` (`running`, `succeeded` or `failed`), `startedAt` and `endedAt` (null while it runs). Runs an ask started are not among them; Studio records those as asked runs. `studioAgentRunOfFrame` reads one from an `events` frame and `parseStudioAgentRun` validates it; `foldStudioAgentRuns` keeps one entry per run, its latest record, in the order the runs started, and a start read after the run's end does not reopen it. Studio's turn shows them above its answer: `Planner and Reviewer answered in this turn.`

The shown status: `shown-status.ts` is the one rule for the status every view shows. `studioShownRunStatus` is a run's
status in Studio's run index, except that a running run (or a page's `starting` one, the only queued phase) with a
tool call waiting for a person is `waiting`. `studioShownThread` gives a thread's status and the run that decides it,
from its runs oldest first: `busy` while one executes, else `waiting` while one waits for a person, else its newest
run's (`paused`, `interrupted`, `error` or `idle`). A selected LangGraph bridge checkpoint carries `nativeInterrupt`
(`true` for a current native wait, `false` for a checkpoint without one) and `bridgeCheckpointAt` (its creation time);
the newest effective bridge checkpoint supersedes older native waits by checkpoint time, not run admission order
(older servers without checkpoint times fall back to admission order). A native wait shows `interrupted` while its run stays `waiting`, behind busy runs and
outstanding approvals/answers/tool calls. Absent bridge evidence leaves the ordinary waiting rule unchanged.
`studioThreadExecuting` (a run's attempt is live, a tool wait too) guards deletion. The server's thread views and
status filter, the page's header, canvas, threads rail and trace all read these. `@omega/studio-protocol/testing`
generates seeded run and wait sequences for property tests of them (each step made by the page or elsewhere, and
`simulatedProjectState` gives each step's project as the change stream sends it). Each thread view carries its runs
(index status and tool wait), oldest first, so a client can check its status.

The project change stream: `changes.ts` holds the records of `GET /studio/v1/changes/stream`: `StudioChangeRun` (a
run's status, tool wait, attempt and last checkpoint), the `studio.snapshot` frame (the whole project), the
`studio.changes` frame (one change: runs, threads and interrupts that changed or went), and the pure
`diffStudioProjectState` and `applyStudioChangeFrame`. A client that applies the snapshot and then each change holds
what the server reads; a reconnect gets a fresh snapshot. The shape suite reads it (it stays open: the suite stops at
`studio.replayed`).

The dev loop: `dev.ts` (`StudioWorkerInfo`, reported as `info.worker`, the `studio.worker.*` events of `GET /studio/v1/dev/stream`, and `StudioOutputEvent` and `StudioOutputDroppedEvent` of `GET /studio/v1/dev/output`, what the project's code prints, within `STUDIO_OUTPUT_LIMITS`) and `drift.ts` (`StudioRunDrift` from `GET /studio/v1/runs/{id}/drift`: whether a run ran on an older graph, which nodes changed, and each checkpoint's forkability `ok`, `warn` or `blocked` with its reason). The shape suite reads the dev stream (it stays open: the suite stops at `studio.replayed`) and a run's drift, and a missing run's `404`.

Run inspection (`GET /studio/v1/runs/{id}` and `/join`) can include `StudioRunView.askCalls`:
`{ callId, toolName, ask, result? }` rows from the run's own finished ask tool calls. The `ask` field uses the same
shape as chat. On the local content lane, `result` is the bounded tool result. The off lane omits it.

A terminal collection sets `open: false` and `collectedBy: { callId, afterMs, status }`. The `status` describes the
collector (`done`, `failed` or `timed_out`), not the original wait. Older markers can omit it. The inspection outcome
includes `ask.runId` for a retained child even if the call returned before the child replied.

`StudioRunView.pendingAsks` lists started sends awaiting outcomes (`{ callId, agentId, runId }`); the
agent and run IDs are `null` if Studio has no matching child record. On either content lane, a matching
running row in `/calls` and `/trace-tree` can carry `askedRunId: "run_desk"` and `askedAgentId: "desk"`
without an `ask` outcome. The `/trace` and `/trace-tree` forward link has `status: "running"` before the
send returns, then reflects the send or its later collection.

Chat (`chat.ts`, `studio-chat/1`): a Studio-built chat turn is one run on a thread whose input is `{ message, history, chat: { turn, after } }` (the message, the conversation before it as the agent is given it, the turn id every attempt shares, and the reply it follows; `null` at the top). The chat routes build that history from the thread's runs. A chat request with `history` is `400 invalid_request`, and a run request or experiment row whose `input` reads as a chat turn is `400 invalid_request` (`details.field: "input"`) before it starts. A run rerun uses chat retry to rebuild the history, and a fork that edits a reply's recorded step edits the thread itself, so later turns get the edited reply. This guarantee does not cover a LangGraph graph's thread state (`MessagesState`), which clients can write through thread state updates or run inputs.

`StudioChatView` (`GET /studio/v1/threads/{id}/chat?leaf=`) is derived from the thread's runs on every read: the transcript from the top to one reply (default: the newest), `transcriptHash` (`sha256:` over its canonical JSON; navigation is not hashed, so a new branch does not change an old branch's hash), each message's branches (edits) or attempts (retries), and the thread's executing run. `sendChatMessage`, `editChatMessage` (a new branch after the same reply) and `retryChatReply` (another attempt of the same message and turn, given the conversation as the thread's runs hold it) answer like a run start (`200`, or `202` with `Prefer: respond-async`; `Idempotency-Key`); a message may name a tracing `project` (its id or exact name) to record the reply's run into, and an unknown one is `404 project_not_found` with nothing started; a second turn while one runs gets `409 thread_busy`. While a reply is written, `studioChatStreamPieceOf` reads its `workflow.model.stream` events: the text is the content lane's `modelStream.text` (redacted across pieces, from each delta and from the `completed` event that releases what was held; none with `--content-lane=off`), and the tool calls ride as `metadata.chat.toolCall` (with the lane on). The shape suite exercises chat on the first runnable agent entry; on a server with none, the writes' `200`, `202` and `422` are listed in the report's `notApplicable` (printed as `n/a`) instead of failing it.

Run presets (`presets.ts`, `studio-presets/1`; LangGraph's assistants, local): a preset is a named run configuration of one entry whose versions are immutable. A configuration (`StudioPresetConfig`) may set the agent's `model`, `instructions` and `tools` (a subset of the agent's own), descriptive `metadata`, the run `context` (checked against the entry's manifest `contextSchema`) and `nodes` (values of the fields the manifest's `configurable` declares per node: the node gear). `GET /studio/v1/entries/{id}/presets` lists the presets with every version, the entry's default and what a preset can set (`options`: agents, context schema, node fields, unusable declarations as `problems`); `createPreset`, `createPresetVersion` (the whole next configuration, made active), `activatePresetVersion` (rollback), `diffPresetVersions` (`?from=&to=`, one path per change, `diffStudioPresetConfigs`), `setDefaultPreset` (answers `{ entryId, presetId, version }`, and `StudioClient.setDefaultPreset` returns that; an unknown preset and a preset of another entry are one `404 preset_not_found`) and `deletePreset` complete it. `deletePreset` takes `?deleteThreads=true` (`StudioClient.deletePreset(id, { deleteThreads: true })`; LangGraph `assistants.delete(delete_threads=True)`): it also deletes the threads that have a run which used the preset, one at a time like `pruneThreads`, skipping a busy or missing thread (`thread_busy`, `thread_not_found`), and answers the usual body plus `threads: { deleted, skipped, prunedCount }`; without the flag (or `false`) no thread is touched and the body has no `threads`. Any other query key or value is `400 invalid_request` and nothing is deleted. `GET /studio/v1/threads?preset=<id>` lists the same threads (also after the preset is gone), inside the caller's scope. Behind `omega serve` with authorization handlers, the front lists the threads under the caller's `listThreads` scope, asks `deleteThread` for each id (a refused id is skipped as `thread_not_found`, with no policy text) and then deletes the preset; reaching Studio directly with the flag in that setup is `403 forbidden`. Across entries, `searchPresets` (`POST /studio/v1/presets/search`, `{ entryId?, name? (case-insensitive substring), metadata? (exact values of the active version's `config.metadata`), sortBy?: createdAt | updatedAt | name, sortOrder?, limit? (1-100, default 10), offset? }`; newest first, `name` A to Z) returns `{ presets, total }` (LangGraph `POST /assistants/search`) and `countPresets` (`POST /studio/v1/presets/count`, the filters only) `{ count }`; a bad field is 400 with `details.field` (`parseStudioPresetSearch`). A setting the entry does not allow is `422 invalid_preset` and a bad context `422 invalid_context`, each with `details.path`. Run and chat requests take `preset` (`{ id, version? }`; `null` runs the entry as written; absent uses the entry's default), and a run view (and a chat reply) reports the `preset` it used; the server records it as the run's `metadata.studioPreset`, which no run, chat or resume request can set. A resume keeps the run's `metadata.context` and `metadata.configurable` (only the same value may be resent), and on an entry that declares node fields a run request cannot set `metadata.configurable` (it comes from a preset). `studioPresetJson` is "Copy as JSON": Studio never writes source. The shape suite creates, versions, diffs, activates, runs and deletes a preset on one ready entry and leaves the server's presets as it found them.

Updating a preset (`updatePreset`, `PATCH /studio/v1/presets/{presetId}`, `StudioPresetUpdateRequest`; LangGraph's assistant update): every field is optional but at least one of `name`, `description`, `config` and `metadata` is needed (else 400); what is not given is kept. The merge starts from the ACTIVE version's config, not the latest, so an update never revives a rolled-back config (`mergeStudioPresetConfig`): each `config` key given replaces that key whole (no deep merge), then `metadata` shallow-merges into the result's `metadata` (`config.metadata` replaces first). The merged config is checked like a new version (422 with the path, and nothing is written, not even the name). A changed config becomes version latest+1 and is active. Unlike LangGraph, which makes a version on every update, `name` and `description` (`null` clears it) are fields of the preset row here, so a patch of only those makes no version. A patch that changes nothing answers 200, writes nothing and leaves no receipt. A patch cannot remove a config key (a given key is replaced whole, and `null` is not a clearing value for config keys): to drop `instructions`, `model` or any other key, write the whole config with `POST /presets/{presetId}/versions`. The merge and the write happen in one synchronous stretch after the body is read, so overlapping patches, new versions and rollbacks never merge onto a stale version. `POST /presets/{presetId}/versions` is unchanged: it still replaces the whole config and still answers 422 when nothing changed.

Local datasets and experiments (`dataset.ts`, `studio-datasets/1`; `experiment.ts`, `studio-experiments/1`): a dataset row is `{ id, input, output, source, createdAt }` (`source` names the run, node, superstep and entry it was copied from; `null` for a row written by hand), one JSON line each (`studioDatasetRowLine`, `parseStudioDatasetRow`); a dataset name is its file name (`STUDIO_DATASET_NAME_PATTERN`). `addDatasetRow` takes `{ step: { runId, nodeId, superstep? } }` or `{ input, output? }`; `listDatasets`, `getDataset`, `deleteDataset` and `deleteDatasetRow` complete them, and a broken line of a dataset's file is `409 invalid_dataset` with `details.line`. `startExperiment` (`202`) runs an entry on every row under one preset (`preset` as in a run request, pinned to one version) and scores each run with `evaluators`, workflow eval judge specs of the deterministic kinds that read the run (`STUDIO_EXPERIMENT_JUDGE_KINDS`; default: the run succeeded); anything else is `422 invalid_experiment` with `details.path`. `StudioExperiment` reports `done` of `total` (`studioExperimentProgress`), the mean score, and per row its status, score, verdict, judge reasons and the `runId` it links to; each such run carries `metadata.studioExperiment` (`studioExperimentTagOf`), which only the server writes (a run or resume request carrying it is `400 invalid_run`). A row whose run stops for a person (an approval) is `waiting`, never scored, until someone answers that run and it ends (cancelled meanwhile, the row fails unscored); the rows after it wait. The shape suite adds a run's step and a hand row to a dataset of its own, starts an experiment and reads it until it ends, then deletes the dataset (comparing it with itself, and refused against one scored by other checks).


Experiment controls and bulk rows (`experiment.ts`, `dataset.ts`): the `startExperiment` request takes `concurrency` (1 to 16), `repetitions` (1 to 10) and `split`, all optional (`parseStudioExperimentCreate`); a `StudioExperimentResult` carries its `repetition`, and `StudioExperiment.rows` groups the results by row with each repetition's score and their mean (`studioExperimentRowGroups`). A `StudioDatasetRow` may have a `split` (`STUDIO_DATASET_SPLIT_PATTERN`; set with `addDatasetRow`, changed or cleared with `updateDatasetRow`). `addDatasetRows` (`POST /studio/v1/datasets/{datasetName}/rows:bulk`; client `addDatasetRows(name, text, "jsonl" | "csv")`) adds 1 to `STUDIO_DATASET_BULK_ROW_LIMIT` rows from JSON Lines (`application/x-ndjson`) or CSV (`text/csv`), parsed by `parseStudioDatasetBulk`; it is all or nothing, and a refusal is `422 invalid_rows` whose `details.errors` lists each bad line's number and reason, without its value.

Compare (`experiment-compare.ts`): `GET /studio/v1/experiments/{experimentId}/compare?baseline={id}` (`compareExperiments`) compares two experiments of one entry on one dataset, scored by the same checks, as core's `compareWorkflowEvalRuns` compares two workflow eval runs. `StudioExperimentComparison` carries core's `status` (`improved`, `regressed`, `changed`, `unchanged`), `changes` and `summary`, the rows paired by row id (`studioCompareRowDirection`), and a `verdict` read from the check metrics only (`studioCompareVerdict`: `better`, `worse`, `mixed`, `changed`, `same`; time and path length never decide it). Another entry or dataset, or other checks, is `422 invalid_experiment`; one still running is `409 experiment_running`.

`@omega/studio-protocol/client` is browser-safe (a test walks its imports: no Node module, no `@omega/core`):
`withStudioToken`/`createStudioFetch`, `openStudioEventStream` (a fetch-based SSE reader, since EventSource cannot
send the header, that reconnects with `Last-Event-ID` and stops at `studio.end`; a connection that delivered anything
starts its reconnect count again, so an open stream outlives any number of recovered drops; a connection that sends
nothing, not even the server's heartbeat, for `STUDIO_STREAM_IDLE_MS` (three of the 15 s `STUDIO_HEARTBEAT_MS`) is
dropped and reconnected, so a stall the network never reports goes unnoticed for at most that long: a client shows
what it last heard, with no mark, until then) and `StudioClient` for every
`/studio/v1` operation.
`createStudioFetch` and `StudioClient`'s default transport retry a GET or HEAD exactly once when `fetch()` rejects with
a stale pooled-socket error (`UND_ERR_SOCKET`, `ECONNRESET`, "other side closed", "socket hang up") before any Response
exists, as after a same-port Studio restart; other methods, aborted requests and returned responses (5xx included)
are never retried.

Decisions and receipts: `interrupt.ts` (`StudioInterrupt`: one pause that waits on a person, of kind `approval`,
`wait` or `breakpoint`, with the decisions it takes, a wait's `answerSchema`, and how it was resolved;
`parseStudioInterruptResolveRequest` for `{decision, reason?, answer?, edits?, response?}`, where `respond` (approval
and tool) declines with `response`, an instruction of at most 16 KiB UTF-8 the agent reads, and `edits` approves a tool
call's edited arguments or the edited input of an approval whose step declares `inputSchema`; the `interrupt.*` stream events; and
`StudioRunBreakpoints`) and `receipt.ts` (`StudioReceipt`, one per write, chained by `previousHash` and `hash` within its
`segment`; `StudioReceiptVerification` with its `breaks`: a receipt whose own record fails, or a chain-level break
between two receipts naming neither, since an unkeyed chain detects an edit but cannot say which side made it). The
OpenAPI table carries them under the `Decisions` tag (`conformance/openapi-controls.ts`, `components-controls.ts`),
and the shape suite decides interrupts of the first runnable entry with a top-level approval node
(`shape-controls.ts`). The browser client's
`client/controls.ts` adds `listInterrupts`, `resolveInterrupt`, `streamInterrupts`, `listReceipts`,
`verifyReceipts` and run breakpoints over a `StudioClient` (whose `send` and `openStream` are public for such
feature clients).

Tool calls (`calls.ts`): a tool call the model made that waits for a person is an interrupt of kind `tool` whose
`tool` (`StudioToolApproval`: tool name, call id, argument schema, `studioToolTag` of its annotations, risk) names the
call and whose `input` holds its arguments; a resolve request may carry `edits` (the arguments as edited, approve
only), a resolution records them, and `invalid_tool_arguments` names edits that break the tool's schema. Run streams
carry `studio.tool.started`, `studio.tool.progress` and `studio.tool.finished` events (`StudioToolCallEvent`, under
`metadata.toolCall`, correlated by `callId`; a call that asked first and was approved carries `approval`
(`StudioToolCallApproval`: `reviewerId`, `STUDIO_TESTS_REVIEWER_ID` in a test's run, and `reason`), as does its row in a
node's Calls list); `parseStudioToolCallEvent` and the `StudioToolCallEvent` component schema check them.

Approvals (`approvals.ts`): one record, `ApprovalRecordV1` (`schema: "omega.approval/v1"`), for every pause that waits on a
yes. `toApprovalRecord` maps a Studio interrupt (`{ studio }`), a core workflow approval request (`{ workflow }`), a chat
confirm (`{ chat }`) or a channel prompt (`{ channel }`) onto it: kind, title, detail (with what a deny does, `onDeny`),
risk, subject, the `allowed` decisions (`approve`, `deny`, `edit`, `respond`, `answer`, `continue`), `whoMayDecide`,
status (a pending record past `expiresAt` reads `expired` when the caller passes a read time), times and resolution, whose actor
(`approvalActorOf`) carries a `display`. `parseApprovalDecideRequest` checks a decide body (400), `approvalDecideToResolve`
turns it into the interrupt resolve request (`deny` is a reject with a required reason, `edit` an approve with the edits
merged over the arguments, `respond` a tool reject with a `response`; 422 refusals), `sameApprovalDecision` spots a
repeated decision, and `approvalRefusalError` builds the `details.refusal` envelope (`APPROVAL_NOT_ALLOWED` 403,
`APPROVAL_ALREADY_DECIDED` 409, `APPROVAL_REASON_REQUIRED` and `APPROVAL_DECISION_NOT_ALLOWED` 422). The OpenAPI module
`approvals` (`conformance/openapi-approvals.ts`, `components-approvals.ts`) declares `GET /studio/v1/approvals`,
`/approvals/stream`, `/approvals/{interruptId}` and `POST /approvals/{interruptId}/decide`; the shape suite exercises them
(`shape-approvals.ts`), and `client/approvals.ts` adds `listApprovals`, `getApproval`, `decideApproval` and
`streamApprovals` (also on `StudioClient`).

The `studio.tool.finished` event of an `ask_agent` or `ask_agent_result` call carries `ask`. This `StudioAskOutcome`
has a `status` from `STUDIO_ASK_OUTCOME_STATUSES`, `code`, `agentId`, `agentName`, the `sent` and `limit` counts,
the asked agent's `runId` and whether the ask is `open` for collection. The outcome comes from the result's own
fields and is kept on either content lane.

The call's row in a node's Calls list, its trace tree node and a chat reply's tool call carry the outcome too.
Use `isStudioAskOutcome` to check it. The `ok` on run events, Calls rows and trace nodes reflects tool execution.
In a chat reply, `StudioChatToolCall.ok` also reflects the outcome of `ask_agent` and `ask_agent_result`:
`refused`, `not_sent` and `failed` give `false`; `done`, `timed_out` and `running` keep `true` if execution succeeded.

Read the reason code from `ask.code` when the outcome is included, or from `result.code` when the result is
available. The `error` field is for tool execution errors. See
[Studio Chat transcript](../../docs/public-docs/reference/ask-agent-tools.md#studio-chat-transcript) for the request,
a refused call in JSON, and recovery by reason code.

A chat reply's `StudioChatToolCall` also carries optional `askWait` from the sending ask's `studio.tool.started` event
when recorded. The `askWait.timeoutMs` value is the configured wait, not the elapsed time of the call.
An open sending call can carry `askId` from its finish event, including when the result body was omitted.
Use that handle for collection, not the chat tool call's `id`. On the local content lane, the run view, Calls list and
trace tree also carry the finish's `askId` for an open sending call if the result lacks the handle. The off lane omits
this field in those inspection views. See [Collect an answer after an ask timeout](../../docs/public-docs/reference/ask-agent-tools.md#collect-an-answer-after-an-ask-timeout)
for the tool call and recovery steps.

Model calls (`calls.ts`): `studio.model.called` (`StudioModelCallEvent`, under `metadata.modelCall`: model, turn,
latency, `usage` or null, `costUsd` (null: unavailable), the tools it asked for, and `content` with the prompt
(`StudioPromptMessage[]`, `promptSource`) and the reply, or null on the `off` content lane) and `studio.model.delta`
(streamed text, local lane only). Tool call events may carry `arguments`, `result` and `ran: false`.
The views over them (`call-views.ts`): `GET /studio/v1/runs/{runId}/calls?nodeId=` answers `StudioNodeCalls` (one
node's calls in order, the text a model of it is streaming, and the server's `contentLane`) and
`GET /studio/v1/runs/{runId}/trace` answers `StudioRunTrace` (the run's `traceId` and the spans of the run, its steps and
their calls, from the run's local trace file); `getRunCalls` and `getRunTrace` call them, and the shape suite covers both.

Time travel (`fork.ts`): `StudioForkRequest` (`checkpointId`, an optional `patch` of RFC 6902 `replace`/`add`/`remove`
operations each naming a `nodeId` and a JSON Pointer inside that node's output, `reason`, `acknowledgeDrift`, and `ns`,
a child step's path, which is always refused: forks start at the parent level), `StudioForkPlan` (what the dry run
answers: the step, the nodes edited and inherited, the edges re-routed, what runs first now and before, what can still
run and what no longer can, the decisions kept and asked again, the drift and what is not rewound),
`StudioForkResult` and `StudioRunLineage` (on a run view; a thread run names its `parentRunId` and `relation`), with
`parseStudioForkRequest` and `parseStudioThreadCopyRequest`. The errors it adds are `checkpoint_not_found`,
`checkpoint_not_replayable`, `patch_requires_after_step_checkpoint`, `patch_unknown_node`, `patch_forbidden_node_kind`,
`patch_out_of_scope`, `patch_invalid_pointer`, `fork_child_level`, `checkpoint_not_forkable` and
`drift_not_acknowledged`. `forkRun` and `copyThread` are in the OpenAPI table (`openapi-fork.ts`,
`components-fork.ts`), `StudioClient` has `previewFork`, `fork` and `copyThread`, and the shape suite forks, replays and
copies on the first runnable entry (`shape-fork.ts`). For `StudioForkPlan.step` and `StudioRunLineage.parentStep`,
0 = replay from the workflow input (the pre-execution boundary). For example, replaying a before-entry checkpoint
(`superstep: -1`) previews `plan.step: 0` and records `run.lineage.parentStep: 0`; no node outputs are inherited.
Positive values keep their existing step numbering, and `parentStep` remains nullable when no checkpoint was selected.

Thread seed (`fork.ts`, `parseStudioThreadSeedRequest`): `POST /studio/v1/threads/{threadId}/seed` (`seedThread`, tag `Threads`) writes a
Python LangGraph bridge thread's first native state before any run, as LangGraph's `threads.create(supersteps=...)` does. The body is
`{ supersteps: [{ updates: [{ values | command, asNode }] }] }` (1 to 256 supersteps of 1 to 128 updates); each superstep is one native checkpoint, no node
executes and no run is created. It answers the thread; a thread with a run or native state is 409 `invalid_run`, an entry that cannot seed 409
`checkpoint_not_forkable`, a bad shape 422. On serve it is decided as `threads:create` and then `runs:create`. A seed or a state update
(`updateThreadState`) decided on a thread id that did not exist yet is decided again, under the id's create lock, if the thread appears while
its body arrives, and Studio checks the thread against the decision's owner filter once the body is in: another caller's thread answers 404
`not_found` exactly as a hidden thread does, and nothing is written.

Thread import (`thread-import.ts`, omega dev and omega serve; on serve the new thread carries the authorization stamp, like a create or copy, and the caller must also be allowed `runs:create`): `POST /studio/v1/threads/import`
(`importThread`, tag `Threads`) makes a new local thread from a thread read from another Studio server.
`StudioThreadImportRequest` is `{ entryId, name?, source: { url, threadId }, runs: [{ runId, checkpoints }] }`: runs
oldest first (1 to 100), each with its checkpoints oldest first (1 to 200, at most 1000 in all), every one checked with
`parseStudioCheckpoint`; `source.url` is the http or https origin it was read from. `parseStudioThreadImportRequest`
refuses a bad body with `invalid_request` and `details.field` (for example `runs[0].checkpoints[2]`); the server reads
at most `STUDIO_THREAD_IMPORT_MAX_BYTES` (2 MB). It answers 201 with the new `StudioThread`; `StudioClient` has
`importThread`. Imported runs carry no steps, so the thread can be read and continued but not forked step by step.

`patch` also accepts a `StudioForkPatch` envelope with optional `nodes` (the same
node operations) and `state` (`StudioForkStatePatchOperation` contributions). For
example, `{ "checkpointId": "cp", "patch": { "state": [{ "channel": "count", "update": 2 }] } }`
adds two using the declared channel reducer, rather than replacing the aggregate.
State operations apply in order, including repeated channels; mixed envelopes can
edit node outputs too. Empty or absent operations replay the checkpoint. The parser
limits both forms to 100 operations total. Conformance components, published OpenAPI
and the remote SDK represent both the envelope and unchanged legacy arrays.

LangGraph Store reads in `omega dev` (`memory.ts`): `GET /studio/v1/runs/{runId}/memory/store/namespaces` (`listRunStoreNamespaces`) takes the
native `list_namespaces` conditions (`prefix`, `suffix`, `maxDepth` 1-16, dot-separated parts) and `limit` (1-100) / `offset` (0-10000);
`.../store/items` (`searchRunStore`) takes `namespace`, `filter`, `limit` and `offset`. Both answers carry `nextOffset` when the page was full
(the Store reports no total, so a full page may be the last): ask again with that `offset`. Out-of-bounds values are `400 invalid_request`
before the child is called.

`getRunTotals` returns the run's tokens and cost. Studio includes `byModel` for the per-model breakdown; older servers omit it. Use `totals.byModel ?? []` to iterate over the available rows. Model-grouped analytics counts a run without rows under `(none)`, including its tokens and cost.

`deriveRunRecord(run, events, facts?)` returns the one run record, `RunRecordV1` (`schema: "omega.run-record/v1"`), that the
CLI, Studio, `omega serve` and the Console render for a run, and `deriveThreadTotals(threadId, records)` returns a chat's
`ThreadTotalsV1`. Steps are agent actions: tool calls (approval-gated ones included) and sub-agent calls; model calls and notes
are not steps. A run's `cost` is present only when every model call was priced (absent means unknown); it is the live meter,
exact decimal USD. A refusal (`RefusalEnvelope`) sets the status by its kind (`policy` refused, `limit` stopped, `setup`
failed) and `statusReason` is its code. The run list, a thread's run list, the run detail and every run answer carry the
record as `runRecord`. The conformance fixtures are `fixtures/run-record-conformance.json`.
