# Swarm control plane

What the `/swarm/v1` hub of `omega serve` owns, and what it promises its planner, its workers and its operators.

## What belongs where

- **Omega serves the whole swarm runtime.** `omega serve` exposes `/swarm/v1`: the queue, shard ownership, the board stream, the operator controls and the swarm-scoped bearer. It also serves `/agent-mailboxes`. `omega worker --swarm` is the worker, `omega swarm pools` sizes worker pools, and `omega society run --swarm` is the planner.
- **`/studio/v1` stays the local surface** for society, run control and approvals. `/swarm/v1` is a mount of its own and depends on no hosted API.
- **Studio can check roles and serve the workers' approvals.** It takes `swarmAccess` (role checks on its own routes) and `swarmInbox` (the workers' approvals beside the others) as options of its server. Both are off by default, and `omega serve` does not set them. The role checks do not cover the other mounts of `omega serve`. A route that can also carry an approval's answer asks for the approver's role, because the check does not read the body.
- **Pools start only machines the operator owns**: a `command:<script>` provisioner, local Docker, or `byo`. Hosted sandbox drivers are named in the schema and refused, because no hub credential goes to a hosted sandbox.

## Hub guarantees

What the `/swarm/v1` hub promises its planner, workers and operators. Each has a test in `packages/agent-server/src/serve/mounts/swarm*.test.ts`.

- **Results are durable and in order.** A member's one result row gets its sequence in the hub's SQLite file in the order the results settled, so a planner that resumes with `after` across a hub restart misses none and sees none twice. The row also marks the member's key as done: enqueuing it again returns the stored result. While members wait because a worker's model failed, each page of the results ends with a `model-away` event that has the error, so the planner can name it when its run stops at the time limit.
- **An answer is stored once.** A member that builds on others is queued with the sequence and range of each answer it needs, not the text. Its worker reads them from `POST /swarm/v1/answers`, a page at a time, before the member starts. That route takes a live lease and gives only what the leased member's input names; the results stream, which has every answer, takes the serve credential. An answer that ran again has a new sequence, so a member never reads another text than its planner meant. Texts the hub does not hold travel in the item, which may be up to 32 MiB.
- **Storage follows live work.** The queue compacts on a count or a timer, and the board keeps a snapshot and a short ring. Settled members leave the queue's memory; their result rows stay.
- **A member keeps its place on retry.** `retry` and `reassign` put a live member back in the queue as the same item in one event, and its planner keeps waiting for the one result.
- **A worker without its model gives its members back.** `POST /swarm/v1/fail` with `notRun` puts the member back in the queue and counts no run. The worker sends it only when the model did not read the member's request: after a cut connection or a 504 the member fails. The hub offers it to every other worker first, and to the one that gave it back only when that worker can have no other. With `otherWorker` as well (its key, credit or model name is refused), only another worker can run the member. When the hub has heard for 30 seconds of none that could, by a poll or a heartbeat, the member fails with the model's error.
- **Stopping reaches the worker.** Stopping the tree or the swarm, and a planner's own abort, end queued members at once and running ones at the worker's next heartbeat. A stopped swarm refuses new work until `release`.
- **Controls survive a restart.** Holds, pauses, waiting steer notes and receipts are in the SQLite file. A note stays there until the worker's heartbeat acknowledges that the member has it. A worker whose members take no input after they start, such as `--code-worker`, says so when it leases, and the hub answers `steer_unsupported`.
- **Bearers cross only encrypted hops.** The hub accepts TLS, or a loopback peer that forwarded nothing. Behind a proxy, set the server's public origin to its `https://` URL and have the proxy send `X-Forwarded-Proto`. A caller with no known bearer is refused before its body is read.
- **`/runs/claim-next` is not a swarm route.** A run-poll client has no fence to settle a member with, so the hub hands its members only to `/swarm/v1/lease`.
- **A member's question goes through the hub.** The worker posts it to `POST /swarm/v1/relay` with its live lease and waits there. The planner reads the open questions of its swarm from `GET /swarm/v1/swarms/{id}/relays` and posts each answer back, both with the serve credential. The member a question comes from is taken from the lease. Open questions live in the memory of the server that took them: after a restart the worker's next repeat brings its question back. Servers on one shared store do not share them, so there the planner has to reach the same server.
- **A stopped run goes on under its own plan.** `omega society run --swarm` keeps the plan and the finished parts under `.omega/societies` in the planner's working directory until every part is done. The same swarm id started again runs only the unfinished parts. A plan that came out differently is refused, unless `--replan` takes it. The plan is compared, not replayed, so a model that plans anew each time can need `--replan`.
- **Servers on one run store share the swarms.** With `--run-store-url`, each shard has one owner among the servers, and another one goes on with it when that one is gone. Each server keeps a board of its own: live spend, progress lines and pauses show only on the server that took them. `--swarm-approvers` names signed-in users who may control swarms and read their receipts, besides the holder of the serve token.
- **A hub restart repeats running members.** A lease belongs to the hub process that granted it. After a restart the worker stops that member, and the member runs again on the next free worker. It still leaves one result.

## Worker security

Off unless the program that embeds the hub passes `security` to it (`createSwarmSecurity`). `omega serve` has no flag for it yet. With it:

- **Workers sign.** The operator gets a one-use join token for a placed worker (`POST /swarm/v1/swarms/{id}/workers/join-tokens`), the worker enrolls its own key with it, and each later request is signed. The worker routes then refuse the swarm bearer, because a stop could not reach whoever holds it. The board, member and demand reads still take the bearer.
- **One stop covers a scope.** A stop of an organization, swarm, squad or worker refuses every later request below it, ends its secret grants within the next round of enforcement and calls the embedder's `onDestroySandbox`. A pause holds only new leases and model calls, with a `Retry-After`. The embedder lists the sandboxes (`workersIn`) and offers its operators the stop itself: the hub has no route for it.
- **Tripwires pause one worker.** Spend, questions sent and stalled leases are measured by the hub. Denied operations are reported by the embedder. These pauses are kept in memory.
- **The hub calls the model.** `POST /swarm/v1/model` exists when `model` is set. Provider keys stay on the hub, and each call is held against the caps of organization, swarm, squad and worker first. The spend ledger is one SQLite file or memory; there is none for PostgreSQL.

`compileSwarmChannelPolicy` turns a swarm plan into default-deny rules, and `mesh.channelPolicy` applies them to the members of one process. The hub's mailbox and questions do not ask them yet.

## Schedule, fork and thread-state routes

These `/studio/v1` routes of `omega serve`, and their LangGraph forms, start runs, schedule them or write thread state. This is not the list of every route that changes run, approval or steer state.

The serve auth handlers decide each request as `resource:action`. A request that no handler answers is allowed once the server has admitted its bearer, except for a dispatch caller's schedule: creating it, and each start of it, needs a handler that explicitly allows it. `authorizeOmegaOperation` does not decide these routes.

### Schedules

The `crons` mount serves the Studio routes, not `studioMount`. `langgraphMount` takes the LangGraph forms and hands them to the `crons` mount.

| Studio route | LangGraph route | Decisions |
|---|---|---|
| `POST /studio/v1/crons` | `POST /runs/crons` | `runs:create`. With `newThread`, also `threads:create` and `threads:create_run`, plus `threads:delete` when `onRunCompleted` is `delete`. |
| `POST /studio/v1/threads/{threadId}/crons` | `POST /threads/{thread_id}/runs/crons` | `threads:create_run` on the thread. |
| `PATCH /studio/v1/crons/{cronId}` | `PATCH /runs/crons/{cron_id}` | `runs:update`. A change to what a firing sends or does, not only to `paused`, `schedule` or `timezone`, also asks what a start of that schedule asks. |
| `DELETE /studio/v1/crons/{cronId}` | `DELETE /runs/crons/{cron_id}` | `runs:delete`. |
| `POST /studio/v1/crons/{cronId}/run` | none | `runs:update`, then what a start asks: `runs:create`, or `threads:create_run` for a thread's schedule. A `newThread` schedule also asks as its create does. |

- When a `crons` or `crons:<action>` handler exists, it is asked as well, and can only narrow the answer.
- A named preset also needs `assistants:read`, at create and at run now.
- A LangGraph create also reads its `assistant_id` (`entries:read`, or `assistants:read` for a preset). A LangGraph update that sets `config` or `context` also reads the schedule (`runs:read`) and its entry.
- A dispatch credential can create (not with `newThread`), delete and list schedules on the Studio routes, but not update them or run one now. It is refused on the LangGraph routes.
- A firing is sent with the server's own token. The handlers are not asked about the creator again, except for a dispatch caller's schedule. A schedule made under a scoped filter keeps that scope. A firing is skipped when a preset the schedule names has left it; an entry's default preset that has left it is not applied.

### Forks and thread state

`studioMount` serves the Studio routes. `langgraphMount` serves the LangGraph forms and forwards them to the Studio routes.

| Studio route | LangGraph route | Decisions | What it writes |
|---|---|---|---|
| `POST /studio/v1/runs/{runId}/fork` | none | `runs:create`, with the run's thread checked against the filter, and `assistants:read` for the preset the run uses, if any | Starts a new run, a fork or a replay, from a checkpoint. `?dryRun=1` only returns the plan. |
| `POST /studio/v1/threads/{threadId}/copy` | `POST /threads/{thread_id}/copy` | `threads:create`, with the source thread checked against the filter | A new thread with copies of the runs. Starts none. |
| `POST /studio/v1/threads/import` | none | `threads:create`, then `runs:create` | A new thread with the imported runs and their state. Starts none. |
| `POST /studio/v1/threads/{threadId}/state` | `POST /threads/{thread_id}/state` | `runs:create`, with the thread checked against the filter | A new run that holds the written state. An Omega workflow's run starts paused. A LangGraph bridge agent writes through its own process. |
| `POST /studio/v1/threads/{threadId}/seed` | `POST /threads` with `supersteps` | `threads:create`, then `runs:create`, with the thread checked against the filter | Native state in a bridge agent's thread that has no run yet. Records no run. |

- A fork, or a state write, that names a `checkpointId` other than the thread's head also needs the `threads:read` decision.
- A LangGraph create with `supersteps` is decided as a thread create first, then as a seed. A refused or failed seed leaves the new thread with no state (201 with a `detail`).
