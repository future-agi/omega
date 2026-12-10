# A runnable multi-node reference server

Two real OS processes, one shared Postgres, disjoint tenants — the executable form of the multi-node
claim: more than one server, disjoint tenants.

The unit tests prove the lease mechanism with two manager instances inside one vitest process. That
is not two servers. This directory exists so a reader can watch two actual processes fight over a
tenant and see the store settle it.

| File | What it is |
| --- | --- |
| `node.mjs` | The reference node. A small HTTP server over `@omega/core`'s `harness-os/tenant-lease`. |
| `pg-client.mjs` | The synchronous Postgres query client the store needs, and why it shells out. |
| `prove-two-processes.mjs` | The proof. Boots Postgres, spawns two nodes, asserts against them over HTTP. |

**Deploying it**: [`examples/multinode/deploy/`](../../examples/multinode/deploy/README.md) packages this same node as
a container and runs **three replicas** against one Postgres under `docker compose`, with its own
22-assertion proof. Start there if you want the deployment rather than the mechanism.

## Run one node

```sh
pnpm --filter '@omega/core...' build  # core and dependency dist, after pnpm install --frozen-lockfile

OMEGA_NODE_ID=node-a \
OMEGA_PORT=8081 \
OMEGA_LEASE_SQLITE=/tmp/omega-control-plane.sqlite \
OMEGA_LEASE_TTL_MS=30000 \
OMEGA_LEASE_RENEW_MS=10000 \
OMEGA_STATE_DIR=/tmp/omega-node-a \
node examples/multinode/node.mjs
```

> `OMEGA_BIND_HOST` defaults to `127.0.0.1`, so running this on a laptop does not publish it to the
> LAN. **In a container set it to `0.0.0.0`** — a published port DNATs to the container's own
> address, and a listener bound to loopback inside the container's netns refuses that connection.
> `examples/multinode/deploy/Dockerfile` sets it.
>
> **Off loopback the node demands a bearer token.** With a non-loopback `OMEGA_BIND_HOST` it exits 2
> unless `OMEGA_NODE_TOKEN` is set (so the image, which binds `0.0.0.0`, needs it at `docker run`), and
> every route except a minimal `GET /healthz` then needs `Authorization: Bearer <token>`. Add
> `--tls-cert/--tls-key` (or `OMEGA_NODE_TLS_CERT/OMEGA_NODE_TLS_KEY`) to serve HTTPS. Covered by
> `node-auth.test.mjs`.

> **SQLite with more than one process needs a busy timeout — measured, not theorised.**
> Start two nodes on one file at the same instant with no timeout and **both die** at
> `PRAGMA journal_mode = WAL` with `SQLITE_BUSY`; with a timeout alone, **one** still dies, because
> SQLite does not run the busy handler for that pragma's brief EXCLUSIVE lock. Only the *creation*
> window is contended — once the file is in WAL mode the pragma is a no-op. This was first survived
> here with a per-node workaround; it is now **fixed in `@omega/core`**: the store defaults a 5 s
> busy timeout and retries the contended creation window itself (bounded, busy-errors only), and
> `packages/core/src/harness-os-tenant-lease-concurrency.test.ts` races six simultaneous first boots
> to keep it fixed. `OMEGA_LEASE_SQLITE_BUSY_TIMEOUT_MS` remains as an override, not a requirement.

It prints one machine-readable line when it is serving:

```
OMEGA_NODE_READY {"nodeId":"node-a","port":8081,"pid":1234,...}
```

Against Postgres, swap the store:

```sh
OMEGA_LEASE_PG='postgres://user:pw@db.internal:5432/omega'   # needs psql on PATH — see below
```

> **Postgres with several nodes starting at once raced schema creation — measured, not theorised.**
> `CREATE TABLE IF NOT EXISTS` is **not** atomic in Postgres: it checks the catalog and *then*
> creates. Three replicas starting simultaneously against an empty database: **one comes up, the
> other two die** with `duplicate key value violates unique constraint "pg_type_typname_nsp_index"`.
> Two *staggered* processes never hit it, which is why the two-process proof below did not surface
> it — see [`examples/multinode/deploy/README.md`](../../examples/multinode/deploy/README.md), where three replicas
> do. First survived here with a per-node retry; now **fixed in `@omega/core`**: `setup()` takes
> `pg_advisory_xact_lock` inside one transaction (one `query()` call), so concurrent first boots
> serialize instead of racing the catalog, and
> `packages/core/src/harness-os-tenant-lease-concurrency.test.ts` races six simultaneous first boots
> against a live Postgres to keep it fixed. A real deployment may still prefer a one-shot migration
> job before any replica starts.

### Endpoints

| | |
| --- | --- |
| `GET /healthz` | `200 {nodeId, ok:true, pid, store, ttlMs, ...}` — never touches the store. |
| `GET /owned` | `200 {nodeId, tenants:[...], unverifiedClaims:[...]}` |
| `POST /tenants/:id/work` | `200 {nodeId, tenantId, token, seq}` — admits the tenant and appends the JSON body to its fenced journal. |
| | `409 {error:"lease_held", currentOwnerId}` — **route the request there**, do not retry. |
| | `409 {error:"fenced_out", currentOwnerId, currentToken}` — this node lost the tenant; its write was refused *at the store*. |
| `GET /tenants/:id/journal` | `200 {tenantId, currentOwnerId, currentToken, entries:[...]}` — readable from **any** node, including one that owns nothing. |

`SIGTERM`/`SIGINT` release every held lease and exit, so a rolling deploy hands tenants over in
milliseconds (measured: **107 ms** for two tenants) instead of waiting out a TTL. `SIGKILL` announces
nothing — that path is covered by the TTL, and the fencing token is what makes the resulting guess
about liveness safe.

## Connecting to Postgres: the decision, and its limit

`TenantLeaseStore` is **synchronous by construction** — a durable ownership decision is committed
before the call returns. No async Node Postgres driver (`pg`, `postgres`, `pg-native`) can satisfy
that interface, whether or not one is installed. A synchronous client must block, and the only way a
Node process blocks on a database is a synchronous child process. So the bridge is `psql`.

| Where | How | Set |
| --- | --- | --- |
| A container / K8s pod you build | install `postgresql-client` in the image | `OMEGA_LEASE_PG` only |
| A dev host with no `psql` | borrow the binary inside a container you already run | `OMEGA_LEASE_PG` **and** `OMEGA_LEASE_PG_PSQL_DOCKER=<container>` |

Only the *location of the binary* differs; both pass the same `--dbname`.

**Nothing secret goes on the command line.** Any local user can read another process's argv with
`ps`. So the client writes the SQL to `psql`'s stdin, lifts the password out of the connection
string (a URI `user:pw@` or `password=` parameter, or a libpq `password=` pair) and hands it to
`psql` as `PGPASSWORD`, and passes only the password-free rest as `--dbname`. The docker shim
forwards the variable by name (`docker exec -i -e PGPASSWORD …`), so its value is not in argv
either. A connection string with no password leaves the environment alone, so an ambient
`PGPASSWORD` or `~/.pgpass` still works (`examples/multinode/pg-client.mjs:27-34`,
`examples/multinode/pg-client.mjs:71-81`). The pg-client tests in
[cookbook 73](../cookbook/73-multinode-tenant-lease/index.test.mjs) run a fake `psql` and a fake
`docker` that record argv, `PGPASSWORD` and stdin. This covers the example's own client only.
`@omega/core`'s default `psql` bridge, which `createTenantLeasePostgresStore` uses when you give it a
`connectionString` rather than a query client, still passes the connection string and the SQL as
arguments (`packages/core/src/harness-os/tenant-lease/postgres-store.ts:336-348`).

**Honest limit.** The development host this was written on has no `psql`, so the recorded proof run
used the docker shim: `psql` executed inside the Postgres container and connected over that
container's loopback. Every statement still ran in the one shared database and the concurrency
semantics are those of any other client — but that run did **not** exercise the node host's own TCP
path to Postgres. In an image with `psql` present it does, and nothing else changes.

## The claims ledger, and why it resumes without asking first

A stateful node writes down what it owns (`OMEGA_STATE_DIR/claims-<nodeId>.json`) and on restart
picks that back up. It does **not** re-validate against the store first, and that is deliberate: any
check-then-resume is a TOCTOU race — the answer can be stale before the next line executes. The
discipline this plane exists to provide is the other one:

> resume optimistically, and let the **store** refuse the write.

So a node that crashed, was taken over, and came back presents its old fencing token and
`appendFenced` rejects it atomically (`409 fenced_out`). It learns it was fenced from the refusal,
not from a hopeful pre-check. A node that crashed and came back to a tenant **nobody took** has its
resumed write accepted — being fenced is a verdict on the facts, not a penalty for having crashed.
Assertions `d4` and `f1` of the proof exercise both branches against real restarted processes.

A ledger written by a *different* `ownerId` is ignored rather than resumed. Presenting someone
else's token would be impersonation, not recovery.

Set `OMEGA_STATE_DIR` for a node that should resume. Without it, each start makes a fresh
`omega-node-*` directory under the system temp directory, so a restarted node finds no ledger. That
directory is made only after the id and control-plane checks, so a node that refuses to start
(exit 2) leaves nothing behind (`examples/multinode/node.mjs:109-116`).

## Run the proof

```sh
node examples/multinode/prove-two-processes.mjs   # needs Docker; ~70s
```

It boots a throwaway `postgres:16`, spawns two real node processes on different ports, and asserts
**against the running HTTP servers**:

| | |
| --- | --- |
| `a` | A takes `acme`; B is refused `409 lease_held` **naming A** — routable, not a retry loop. |
| `b` | B takes `globex` concurrently; both write, with overlapping request windows. |
| `c` | `/owned` on the two processes is disjoint. |
| `d` | `kill -9` A. B is *still* refused immediately after (a TTL is not a heartbeat), takes over once it expires, and A — restarted — has its late write refused `409 fenced_out`. The journal has A's pre-crash write and B's takeover, and not A's late one. |
| `e` | `SIGTERM` a node; the other takes its tenant immediately, no TTL wait. |
| `f` | The resume path's success branch: crash, restart uncontended, resumed write accepted. |

Every container it creates carries `omega.multinode.demo=1` **and** `omega.multinode.run=<runId>`,
and cleanup removes only by that run id, in a `finally` block, even on failure. It prints PASS/FAIL
per assertion and exits non-zero on any failure.

### What the proof does NOT establish

- **Two machines (by this script).** `prove-two-processes.mjs` runs two processes on one host and does not cross a
  network between nodes. Two machines are proven separately by [`two-machines/`](two-machines/README.md).
- **The node host's TCP path to Postgres** — see the docker-shim limit above.
- **The SQLite control plane inside `prove-two-processes.mjs`.** The proof script uses Postgres only.
  Two simultaneous nodes on one SQLite file *were* run by hand and behaved correctly — disjoint
  tenancy, `409 lease_held` naming the owner, journal readable from the non-owner, both released on
  `SIGTERM` in ≤2 ms — but that check is a transcript, not an executable assertion.
- **The stalled-then-resumed (GC pause) writer, across processes.** `SIGSTOP`/`SIGCONT` is not
  deterministic here: on `SIGCONT` the heartbeat's missed interval fires immediately and the node
  discovers the loss through a refused *renew* before a request can reach it. That scenario stays
  proven in-process (`harness-os-tenant-lease-multiserver.test.ts`). The crash-and-restart path
  above proves the same store-side refusal across real processes.
- **Anything about the hosted product's daemon.** It does not consume this plane; its
  `replicaCount=1` guard is correct as it stands.

Two of these gaps are closed by [`examples/multinode/deploy/`](../../examples/multinode/deploy/README.md), which runs
**three containerised replicas** with `psql` in their own image: the node's own network namespace
does reach Postgres there, and three simultaneous starts are exercised on every run. Three
*machines* is still not proven — three containers on one host is not three hosts.
