# Three replicas on Docker, one Postgres, disjoint tenants

`docker compose up` brings up one Postgres and **three containers** of the Omega multi-node
reference node. Each replica owns a *disjoint* set of tenants; a request that lands on the wrong
replica is refused with a `409` that **names the true owner**; a replica that is `kill -9`'d loses
its tenants after the TTL and is **refused by the store** when it comes back. Executed 2026-08-23,
**22/22 assertions, twice in a row.**

> ## This is a reference node. It is NOT the hosted product's os-daemon.
>
> What is deployed here is `examples/multinode/node.mjs`: a small HTTP server whose only "work" is
> appending to a tenant's fenced journal. It exists to make the ownership plane
> (`@omega/core`'s `harness-os/tenant-lease`) runnable and falsifiable, not to serve agents.
>
> **The EE daemon does not consume this plane, and its `replicaCount=1` guard is correct as it
> stands.** Nothing in the private product repository was read for modification, changed, or flipped by this work.
> Wiring the daemon to tenant leases requires a deliberate vendor re-pin (`compatibility.json`),
> which moves EE's entire core dependency — an owner-level step, named in the PRD's
> "Not built" list and still there.

| File | What it is |
| --- | --- |
| `Dockerfile` | Multi-stage `node:22-bookworm-slim`. Builds `@omega/core` inside the image; installs `postgresql-client`, which the synchronous store needs. |
| `Dockerfile.dockerignore` | Trims a ~7 GB repo root down to a ~28 MB build context. |
| `docker-compose.yml` | 1 Postgres + 3 replicas, three state volumes, everything labelled. |
| `prove-three-replicas.mjs` | The proof. Brings the stack up, asserts 22 things from outside it, tears it down, checks for residue. |
| `k8s/` | The same shape on **real Kubernetes**: a Deployment with `replicas: 3`, a downward-API node id, and pod-kill failover on a `kind` cluster. See [`k8s/README.md`](./k8s/README.md). |
| `helm/omega-multinode-node/` | The Kubernetes lane as a chart that **allows `replicaCount > 1`** — for THIS reference node only. The hosted product's chart and its `replicaCount=1` guard are untouched and correct. |

## Reproduce

```sh
node examples/multinode/deploy/prove-three-replicas.mjs
```

Needs Docker. ~2 minutes on a warm image cache, ~4 on a cold one. It creates its own compose project
(`omega-mn-<runid>`), asserts, tears itself down, and exits non-zero on any failure. Add `--keep-up`
to leave the stack running, `--keep-image` to keep the built image.

To drive the stack by hand instead:

```sh
# up
OMEGA_MN_RUN=manual docker compose -f examples/multinode/deploy/docker-compose.yml -p omega-multinode \
  up -d --build --wait

# where did the replicas land? (ports are ephemeral, on 127.0.0.1)
docker compose -f examples/multinode/deploy/docker-compose.yml -p omega-multinode port omega-node-a 8080

A=$(docker compose -f examples/multinode/deploy/docker-compose.yml -p omega-multinode port omega-node-a 8080)
B=$(docker compose -f examples/multinode/deploy/docker-compose.yml -p omega-multinode port omega-node-b 8080)

curl -s "http://$A/healthz"
curl -s -XPOST "http://$A/tenants/acme/work" -d '{"marker":"hello"}'   # 200, node-a owns it
curl -s -XPOST "http://$B/tenants/acme/work" -d '{"marker":"hello"}'   # 409 lease_held, names node-a
curl -s "http://$B/tenants/acme/journal"                               # readable from a NON-owner

# down, and nothing left behind
docker compose -f examples/multinode/deploy/docker-compose.yml -p omega-multinode down -v --remove-orphans
```

## What the executed run establishes

Every line below is an assertion made from a **fourth process**, over published ports, against the
three running containers. Numbers are from run `dbe35808` (a second run, `6cf0bd25`, matched it).

| | |
| --- | --- |
| `h1` `h2` | Three replicas healthy in three distinct containers, three distinct node ids, each **pid 1** of its own namespace — so `SIGTERM` reaches the node directly, with no shell wrapper to swallow it. |
| `h0` | All three survived racing first-boot schema creation on an empty database. In the recorded runs the reference node's retry workaround fired on 2 of the 3 replicas; that workaround has since been removed because the race is **fixed in `@omega/core`** (advisory lock in `setup()`). See the defect below. |
| `h3` | All three report `postgres via psql(psql)` — one control plane, reached through a `psql` **in their own image**, from their own network namespace. No docker-exec shim. |
| `t1` `t2` | Six tenants placed round-robin land 2/2/2. `/owned` on the three is `["acme","umbrella"] / ["globex","hooli"] / ["initech","soylent"]` — **pairwise disjoint, covering exactly the six.** |
| `r1` `r2` `r3` | A request to the wrong replica returns `409 {"error":"lease_held","currentOwnerId":"node-a"}`. A client that follows that name writes successfully on node-a. A *third* replica gives the same answer — it is the store's verdict, not one node's opinion. |
| `k1` | `docker compose kill -s KILL omega-node-a` → `exited (137)`, and **no** `OMEGA_NODE_STOPPED` line. A crash announces nothing. |
| `k2` | **68 ms after the crash node-b is still refused.** A TTL is not a heartbeat; nothing is stolen early. |
| `k3` | **5 377 ms** after the crash (TTL 6 000 ms) node-b takes `acme` over and writes under token **2**, up from node-a's **1**. |
| `k4` | The taken-over tenant is readable from node-c, which owns it not at all: `currentOwner=node-b token=2`. |
| `k5` | `docker compose start omega-node-a` → node-a recovers **both** claims from its **own** state volume. A shared or missing volume would have lost them. |
| `k6` | Node-a's late write: `409 {"error":"fenced_out","staleToken":1,"currentOwnerId":"node-b","currentToken":2}`. Refused **by the store**, atomically with the write — not by node-a's opinion of itself. |
| `k7` | The journal reads `[node-a/1:placed-by-node-a, node-a/1:followed-the-redirect, node-b/2:takeover-write-from-node-b]`. The takeover is there; **the late write is not**. |
| `k8` | Node-a's *other* tenant, which nobody took, resumes under the old token: `200 {"resumed":true}`. Being fenced is a verdict on the facts, not a penalty for having crashed. |
| `g1` `g2` | `docker compose stop omega-node-c` (SIGTERM) → `OMEGA_NODE_STOPPED {"releasedInMs":41}`, exit 0; node-b takes `initech` **194 ms later, on the first attempt**, against a 6 000 ms TTL. A rolling deploy hands over rather than stalling. |
| `g3` | After a crash *and* a graceful stop the survivors still hold disjoint sets. |
| `z1` `z2` | Teardown leaves **zero** containers, volumes or networks carrying this run's label, and no `docker` command the run sent named a container that was running before it started. (A plain before/after count failed on a shared host whenever another project stopped one of its own containers mid-run; `host-containers.mjs` reports those without failing.) |

## The defect three replicas found that two processes did not

**`CREATE TABLE IF NOT EXISTS` is not concurrency-safe in Postgres.**
`createTenantLeasePostgresStore` calls `setup()` on open, which issues `CREATE TABLE IF NOT EXISTS`
and `CREATE INDEX IF NOT EXISTS`. `IF NOT EXISTS` checks the catalog and *then* creates; the two
halves are not atomic against another session doing the same thing.

Measured on the **first** `docker compose up` of this stack, against an empty database:

```
omega-node-c-1  | ERROR:  duplicate key value violates unique constraint "pg_type_typname_nsp_index"
omega-node-c-1  | DETAIL:  Key (typname, typnamespace)=(omega_tenant_leases, 2200) already exists.
omega-node-c-1  |     at TenantLeasePostgresStore.setup (.../tenant-lease/postgres-store.js:66:21)
```

**node-b came up; node-a and node-c both exited 1.** Two *staggered* processes never hit this —
which is exactly why `examples/multinode/prove-two-processes.mjs` did not surface it: the second
process always found the tables already there. Three replicas starting simultaneously is a different
question, and it has a different answer.

The reference node first closed it with a **bounded, narrow retry** (`openPostgresStoreWithRetry`
in `examples/multinode/node.mjs`): the race exists only in the *creation* window, so on the next
attempt the table exists and `IF NOT EXISTS` is a genuine no-op. In the recorded runs it fired on
2 of 3 replicas in one run and 2 of 3 in the other.

**The race is now FIXED IN `@omega/core`, and the workaround is gone.** `setup()` wraps its DDL in
one transaction that takes `pg_advisory_xact_lock` (key derived from the schema-qualified table
prefix) **before** the DDL, all in ONE `query()` call — one psql session — so concurrent first
boots serialize on the lock and the losers find a visible catalog instead of racing it. The lock is
xact-scoped: it releases on commit, abort, or session death alike.
`packages/core/src/harness-os-tenant-lease-concurrency.test.ts` re-races SIX simultaneous first
boots against a live Postgres (and six against one SQLite file) on every test run; since every run
of this proof also starts from an empty database, `h0` re-tests the fix end-to-end on every
invocation. **In a real deployment a one-shot migration job before any replica starts is still a
reasonable belt-and-braces choice**, but it is no longer what survival depends on.

This was the second defect of the same shape. The first, from the previous phase, was that
`createTenantLeaseSqliteStore` set no busy timeout unless `timeoutMs` was passed, and
`PRAGMA journal_mode = WAL` takes a brief EXCLUSIVE lock for which SQLite does not run the busy
handler — two simultaneous nodes, **both die**; with a timeout alone, **one** dies. That one is
also **fixed in core** now: the store defaults a 5 s busy timeout and retries the contended
creation window itself (bounded, busy-errors only). Both stores advertise
`supportsMultiWriter = true`; as of these fixes both survive *simultaneous first contact* out of
the box — and the concurrency suite exists to keep that true. The pattern was the finding, not
either instance of it.

## What is deliberately in this compose file, and why

**Three named services, not `deploy: { replicas: 3 }`.** A replica needs a *unique* `OMEGA_NODE_ID`
and its *own* durable state root, and `replicas:` gives every copy the same environment. Two live
nodes sharing an id is the one thing this plane cannot defend against — the store would consider
them the same owner and hand both the same authority.

**One shared Postgres, three separate state volumes.** Ownership is shared; durable state is not.
This is the v1 claim exactly: *N servers, each owning a disjoint set of tenants*, not *shared state
between servers*. Assertion `k5` is what makes the separation visible — node-a recovers its claims
from its own volume after a crash.

**`restart: "no"`.** A restart policy would resurrect the killed replica behind the test's back and
quietly delete the failover being demonstrated.

**Ephemeral published ports on `127.0.0.1`.** The host this was developed on runs ~29 unrelated
containers. Claiming fixed ports would be antisocial and collision-prone. Ask docker where a replica
landed. (A restarted container gets a *new* port — the proof re-queries after every restart.)

**A short TTL (6 s).** The TTL is a liveness *guess*; the fencing token is the safety. A 30 s TTL
would make the crash leg a 30 s stare at a terminal and prove nothing extra. Set it from how long
you are willing to leave a crashed node's tenants unserved.

**`postgresql-client` in the image.** `TenantLeaseStore` is synchronous by construction — a durable
ownership decision commits before the call returns — which rules out every async Node Postgres
driver whether or not one is installed. A synchronous client must block, and the only way Node
blocks on a database is a synchronous child process. So the bridge is `psql` under `execFileSync`.

**Labels on everything.** Containers, volumes and network all carry `omega.multinode.demo=1` and
`omega.multinode.run=<runid>`; the compose project name is unique per run; and every cleanup command
filters on the run id — never the bare demo label, never anything unlabelled.

## What this does NOT demonstrate

- **Three machines.** Three containers on **one host**, one Docker bridge network. The Postgres
  backend is the multi-host one and the ownership statements would be identical across hosts, but
  nothing here crossed a physical network.
- **An in-process database socket.** Each replica now reaches Postgres from **its own network
  namespace**, over the compose network, using a `psql` in its own image — that is a real upgrade on
  the previous phase, which borrowed a `psql` inside the Postgres container. It is still a `psql`
  child process per query, not a driver socket in the node process.
- **A router.** There is no load balancer or proxy in this stack. `prove-three-replicas.mjs`
  implements the redirect-following client itself (`routedPostWork`, six lines) to show that the
  `409 … currentOwnerId` refusal is sufficient to route on. Shipping a router is not part of this.
- **Scale, or throughput.** Three replicas, six tenants, one request at a time. Nothing here says
  anything about N replicas, tenant counts, request rates, or the per-node `runExclusive` FIFO
  ceiling that the PRD says sharding relieves but does not remove.
- **A tenant→replica placement policy.** The proof places tenants round-robin *from the client*.
  Nothing in this stack decides where a tenant should live; `placement.ts` is named in the PRD's
  "not built" list and is still not built.
- **Mid-run failover.** A tenant taken over after a crash is *re-owned*, not *resumed*: `k3` shows a
  new owner writing under a new token, not work continuing where it stopped. Transparent mid-run
  migration is explicitly out of scope for v1.
- **The EE daemon, in any respect.** See the box at the top.
- **Kubernetes.** `docker compose` is not a scheduler. The next lane, `k8s/`, runs the same node as a
  Deployment on a real cluster and finds two things this one could not: that a Deployment gives every
  replica the same environment (so the node id has to come from the downward API), and that
  `kubectl delete pod --force --grace-period=0` is **not** a crash.
