# Security gate for remote swarms

This gate checks that a hub refuses what it must refuse, that no secret reaches a worker, a log or the board, and that an emergency stop holds on every hub within a second. It runs the built packages over real HTTP with 2,000 workers that enroll and sign each request. It calls no provider and costs nothing.

## Run it

Build the packages first, then:

```sh
node bench/swarm-multihost/run-b3-security-gate.mjs --out /tmp/security-gate.json
node --test bench/swarm-multihost/run-b3-security-gate.test.mjs
```

| Option | Meaning | Default |
| --- | --- | --- |
| `--out <path>` | Where the JSON report goes. Required. | none |
| `--workers <n>` | Workers in the canary part, the stop and the epoch fence. Fewer than 2,000 always fails the gate. | 2000 |
| `--connections <n>` | Connections that all workers share, for each hub. | 64 |
| `--claim-concurrency <n>` | Claims in flight at once. | 32 |
| `--destroy-ms <n>` | How long the stand-in provider takes to destroy one sandbox. | 250 |
| `--postgres-url <url>` | Keep worker identities and stops in PostgreSQL for the refusals and the stop. The canary part stays on SQLite. The run makes its own schemas and drops them. | one SQLite file |

The exit code is 0 for a pass, 1 for a failed gate and 2 for a wrong option.

## What it checks

**Refusals.** Seven controls are attacked: worker identity, channel policy, kill switch, model relay spend, secret broker, approvals and route roles. An attack counts as refused only with the code that control promises. Each case also sends the same request without the attack, and that one must be accepted. A hub that refuses everything therefore fails. The channel, approval and most route cases call the built module directly; `attemptsOverHttp` counts the attempts that went through a server.

**Canary secrets.** One random canary is the hub's provider key, and another is a granted worker secret. The stand-in provider puts the key into text split over two chunks, tool calls, reasoning, object keys and errors. The execs print the secret, return it in other spellings and fail with it. The gate then searches 15 sources, among them worker requests and responses, provider requests, audits, the whole board, results and the raw store files. It looks for the canary as plain text, JSON, percent-encoding, hex and base64, and for any 16 characters of it. A source with nothing in it fails the gate. The report holds a hash of each canary, never its value.

**Emergency stop.** Two hub processes share one store. All workers keep asking hub B while hub A stops the organization. A worker's time runs from the call for the stop until B's first refusal that names the stop. The slowest worker must be under 1,000 ms, and once the stop is stored, no newly sent request may be accepted. Then each worker sends hub B the result of the lease that hub B gave it. The same request was accepted before the stop; now all must be refused and none stored.

**Epoch fence.** A second swarm of the same size is stopped at hub B and resumed without revoking any session, so that only the epoch keeps its old workers out. They must get `stale_epoch`, their late results must be refused, the other swarm must go on, and a newly placed worker must be accepted.

**Sandboxes and claims.** Every sandbox must be destroyed within 60 s of the stop. Signed claims must have a p99 under 200 ms.

## Read the report

`passed` is true only when every entry of `checks` is true; `failed` names the others. A missing number, a part that threw, a package built before its sources changed, or a rebuild during the run fails the gate. The report starts as a failed one, so a run that is killed leaves no pass behind.

| Field | Content |
| --- | --- |
| `negative.cases` | Each case with its attempts, refusals and the answer to the harmless request. `wrong` lists answers that were not the promised refusal. |
| `canary.sources`, `canary.leaks` | What was searched, and where a canary was found and in which form. |
| `stop.fencedWithinMs` | p50, p95, p99 and max from the call for the stop to each worker's refusal. |
| `stop.refusalLatencyMs` | How long the refused requests themselves took. |
| `stop.refusedAsReplayDuringStop` | Refusals with `counter_replayed` while the stop was landing. The worker asks again, and its time goes on. |
| `stop.lateResults`, `fence` | Late results and the epoch fence. `settledBefore` counts the results the same hub took before the stop. |
| `claims` | Latency of signed claims. |
| `notCovered` | What this run does not prove. |

## What a pass does not prove

- **Separate machines.** Both hubs and all workers share one machine, its clock and its loopback. Before remote workers are switched on, the same guarantees need a run on separate hosts.
- **A real sandbox provider.** Destroying is a timer. One hub destroys 32 sandboxes at a time, so 2,000 of them fit into 60 s only while one takes less than about 0.96 s on average.
- **The work queue and the spend ledger on PostgreSQL.** With `--postgres-url` only identities and stops are stored there. The spend ledger exists for a shared SQLite file only.
- **A provider that ignores its output limit.** The relay notices what was spent over the hold and refuses the next call. That money is gone.
- **The defaults of `omega serve`.** Worker security, role checks and the approval inbox are options that a program passes to the hub or to Studio. No command passes them yet.
- **A worker that gives its own secret away.** A worker that was granted a secret can post it. The gate searches what the hub and the broker hand on.
