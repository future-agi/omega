# Local revision routing core

This routing-core prerequisite does not yet provide zero-downtime for real stateful deployments; persistent Docker routing and shared studio.sqlite / PID-based run ownership remain the next slice.

## Scope

`packages/agent-server/src/deploy/local-revision-router.ts` is an explicitly created, in-process library prerequisite for isolated, stateless fixtures. It is not exported through the package SDK, wired into the CLI, or used by local Docker deployment. Existing deployment behavior is unchanged.

- `createLocalRevisionRouter(name, port = 0)` owns one stable `127.0.0.1` listener. Before a successful selection, supported requests receive 503.
- `switchTo({ name, revision, port }, expectedGeneration)` accepts only a valid backend port on `127.0.0.1`, distinct from the listener. The caller must own isolated backends and keep their endpoint identities stable; the health stamp is not authenticated container identity.
- Selection takes a frozen identity snapshot and makes one direct `/health` request, limited to two seconds and 4,096 body bytes. HTTP 200, `status: "ok"`, `worker: "ready"`, and matching deployment name and revision are required. Redirects are not followed. Failure leaves the current target unchanged.
- The generation starts at zero. Selection checks it before and after readiness, then swaps the target synchronously and increments the generation. Concurrent stale selections fail. Rollback uses the same checked operation and also increments the generation, preventing A-to-B-to-A stale selection within this router lifetime.
- Each admitted request captures one target, with no retry or replay. An open response stays with that target across a switch. The caller retains old backends; the router never stops or removes them.
- `activeRequests(target)` counts HTTP responses for that exact name/revision/port, settling once on completion or disconnection. This is not a durable-run, queue, scheduler, or database ownership count.
- `close()` is idempotent, refuses further selection, aborts readiness and open responses, and closes listener sockets. It is forced cleanup, not graceful completion of outstanding streams. Nothing is persisted across process restart.

## Deliberately narrow transport

Only anonymous GET requests to `/health` and `/fixture/{id}` are accepted. IDs contain 1–64 ASCII letters, digits, underscores or hyphens. These must be caller-controlled read-only fixtures, not arbitrary application routes. Query strings, encoded paths, absolute request URLs, other methods and other paths receive 400. Upgrades and CONNECT tunnels are closed.

Only the incoming `Host`, `Connection`, `Accept` and `User-Agent` header names are accepted. They are not forwarded; the backend request uses newly generated transport headers. Every other incoming header, including authorization, cookies, Origin and body framing, is refused with 400. This is not a transparent or authenticated proxy and does not reuse internal Studio header rewriting.

Only successful HTTP 200 backend responses are streamed; only their `Content-Type` header is copied. Other upstream headers, including cookies, are omitted. Each admitted response has a 30-second absolute lifetime and a 1 MiB body limit, including synthetic SSE. Backend failures produce 502 before headers or terminate an already-started response; a deadline terminates the connection. No partial response is replayed. Inbound idle sockets also have a finite timeout.

Readiness cannot eliminate a backend disappearing or changing after its probe. Endpoint retention and isolation remain caller responsibilities. Request pinning here does not implement real agent-run affinity, reconnection, shared SQLite recovery, PID/container ownership, Docker orchestration, migration, or crash reconciliation.

## Focused E2B proof

Execution belongs to the allocated E2B unit lane, not the local host or a rig job. Materialize each named revision separately. In the network-enabled `install_cmd`, from the repository root, use:

```sh
pnpm install --frozen-lockfile
```

Then run offline from that same root, preserving both the normal summary and structured JSON:

```sh
# Tests-only revision 69f2558990415834bcaed9a43a5c9a74b16a795c
LC_ALL=C pnpm --filter @omega/agent-server exec vitest run src/deploy/local-revision-router.test.ts --reporter=default --reporter=json --outputFile=/tmp/row41-routing-red.json

# Final measured fix revision 9bfd4798206e07c4da60a7dade1363b161e335f0
LC_ALL=C pnpm --filter @omega/agent-server exec vitest run src/deploy/local-revision-router.test.ts --reporter=default --reporter=json --outputFile=/tmp/row41-routing-fix.json
```

The tests-only revision is **presence RED**: all 17 named tests are expected to collect and fail because the router module is absent. This is not independent reproduction of 17 behavioral defects. The fix also gives the deliberately aborting fixture client an explicit error; it does not change the assertions. Verify actual exit status, collection, each test name, exact failure count, and absence of unhandled errors rather than treating any failing command as valid RED.

The fixtures cover rejected readiness, generation fencing and rollback, mutation isolation, unique fresh/keep-alive GETs across one switch, bounded long responses/SSE, abort/error accounting, occupied ports, cleanup, and transport limits. The final measured fix passed all 17 named tests in E2B. An earlier fix passed 16 and exposed an active-count ordering error after an upstream response failed; the final fix settles that count before destroying the downstream response, with test assertions unchanged. Docker continuous-traffic and live stateful deployment proof are **NOT RUN**; this synthetic fixture result does not establish either claim.
