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
- **A hub restart repeats running members.** A lease belongs to the hub process that granted it. After a restart the worker stops that member, and the member runs again on the next free worker. It still leaves one result.
