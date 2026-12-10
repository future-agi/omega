# Shared-store revision switch: proposed ownership contract

**Ownership contract with partial implementation.** Sections 2–3 describe the intended protocol; the implementation sections describe source through `62283f9106031f2c8023dc4f8b2e529d5d9c52ad`, not test outcomes. Shared-store ownership and selected write paths are implemented when a runtime identity is supplied. Candidate server activation and stateful deployment cutover remain separate integration work; stateless routing alone does not provide them.

## 1. Observed boundaries

Paths below are relative to this repository. This historical inventory refers to the proposal base `a790a8ff488d58fa20e764339e6f3a5c247362ef`; current ownership changes are described below.

| Source at proposal base | Boundary motivating the contract |
| --- | --- |
| `packages/studio/src/store/sqlite.ts:150-177,212-224,88-98`; `store/dev-store.ts:86-101,117-221` under the same package | WAL, synchronous IMMEDIATE transactions, schema setup on open, and separate Studio/core connections to the same file. Neither WAL nor a write transaction identifies the rightful runtime. |
| `packages/studio/src/runs/run-index.ts:159-216,239-309,355-363,571-613`; `runs/event-log.ts:21-44` | Start is an upsert; Continue is status/checkpoint CAS. Checkpoints, settlement and event append fence by attempt. Terminal index state and notice insertion share a transaction/savepoint. These protections must stay. |
| `packages/studio/src/runs/interrupted-recovery.ts:12-53`; `runs/schedule.ts:60-85,107-171`; `http/server.ts:171-178` | Recovery uses a process-local server set or PID probe. Startup also cancels orphaned queues and schedules retention. Queue scheduling is process-local; policy `queuedBy` is PID/server (`runs/durability.ts:17-24`). Equal container PIDs cannot establish peer liveness: a source-based concern, not a Docker reproduction. |
| `packages/studio/src/run-execution.ts:120,183-195,260-279`; `runs/event-log.ts:64-71` | Core save precedes index settlement; sharing a filename does not make those writes atomic. Event catch-up is a separate mutation. |
| `packages/studio/src/runs/crons.ts:170-182,301-349` | Conditional schedule advance plus unique firing row already deduplicates claims transactionally. Claim-to-start failure can skip a firing; no duplicate-cron defect is asserted. |
| `packages/agent-server/src/serve/agent-server.ts:153-184,187-219`; `deploy/local-docker.ts:153-210,243-251`; `deploy/local-record.ts:52-62,119-125` | Normal startup activates services; drain waits on worker in-flight work, then close has finite deadlines. Deploy stops old before starting new on the shared volume. Record rename is not generation CAS or a transaction with routing/Docker. |

## 2. Proposed authority and writes

**Identity.** Persist a volume-bound `deploymentId`, immutable revision, verified Docker container ID as `runtimeId`, and fresh `incarnation` per process start. Extend run owners with `runtime: { deploymentId, revision, runtimeId, incarnation }`; keep PID/server diagnostic and attempt tokens unique. Persist admitted revision/queue owner separately so affinity survives clearing a terminal attempt owner. Same PID, container name, or even container ID after restart never renews an old incarnation.

**Two authorities, not one exclusive writer.** A deployment row holds admission generation, active runtime, and cutover operation token/epoch. Runtime rows hold identity, heartbeat sequence, expiry and phase (`prepared/active/draining/revoked`). Cutover moves **new admission** to B; it must not revoke A's live lease or attempts. Candidate preparation can read compatible state and write scratch data; only the controller registers its prepared identity. No candidate migrations, recovery (including recovery-on-read), queue cancellation, cron, notice delivery, retention or ordinary mutation routes. Normal store/server open is not this mode. Application initialization with arbitrary external effects is outside the managed-readiness guarantee.

**Every check shares the write transaction.** New acceptance atomically validates active identity/generation/live lease and reserves run ID, queue ownership, policy, thread/idempotency metadata before dispatching execution. Pre-cutover accepted work remains A-owned, including work not yet started. Existing writes validate exact runtime/incarnation, unexpired/nonrevoked lease and per-run attempt, **not current admission generation**. This includes events/checkpoints/settlement, owned queued starts, core result persistence, catch-up and control mutations; no read-check-then-await-write. Preserve notice/terminal atomicity and cron's existing claim predicate, adding admission authority inside its transaction. No transaction may enclose asynchronous work; nested synchronous operations need savepoints.

Core's separate connection needs an ownership predicate **inside its own save transaction**, while retaining its existing claim CAS and saved-outcome recovery. A wrapper checking Studio and then awaiting `runs.save` is insufficient. The shared SQLite implementation now provides this predicate through `saveIfOwned`; ordinary `save` and `saveIf` retain their existing semantics. Custom/nonshared stores need an equivalent conditional-write contract, and all callers still need ownership-aware integration.

**Lease/recovery.** Use one Docker VM clock, SQLite-evaluated time at each transaction (never caller-supplied timestamps), configured heartbeat/expiry bounds and an injected clock for tests. This assumes bounded clock steps; detected clock discontinuity makes admission/recovery uncertain until controller reconciliation, not proof of death. Expiry is permission revocation, not proof that external execution stopped. Renewal requires matching incarnation/lease sequence and an unexpired lease; it cannot resurrect a revoked/expired owner. Recovery rechecks expiry/sequence and revokes that incarnation transactionally before ending its exact attempts. Existing `endGone` saved-core-outcome rules remain; otherwise mark interrupted at the last durable checkpoint. Stale writers then fail their transactional fences. Missing/legacy identity is unknown, not permission to recover via a cross-container PID probe. A restart registers a fresh incarnation. These rules prevent accepted stale database writes, not duplicated external effects or exactly-once execution.

## 3. Activation, affinity and failure handling

A durable, expiring **cutover operation lease** serializes deployers; every commit/reconcile/retirement validates its monotonically increasing token and expected generation/target. Build/probe outside database transactions. Readiness must bind deployment, revision, container ID, incarnation and compatible schema; recheck after asynchronous probes. Readiness does not activate ownership.

SQLite is authoritative. The stable router must reserve admission against that authority before dispatch, not treat TCP arrival or a cached target as acceptance. A request not yet reserved waits/reselects at the admission boundary; one already reserved stays pinned and is never replayed across revisions. Activation atomically records B/g+1 and A/draining. Router acknowledgement and the local record are reconciled projections; a crash between them cannot grant A new admissions. On restart reconcile before dispatching new work; unknown state is reported, not guessed. This coordination is additional work beyond the stateless router.

Run-ID cancel, join, follow and reconnect use durable owner/revision affinity; SSE replay uses the durable cursor without duplicating execution. Continue/Resume create a new attempt: the coordinator authorizes its CAS on a compatible retained revision, not whichever code is newest. While draining, A may finish/start only previously accepted work and explicitly delegated continuations before its fixed deadline. Thread ordering must include both revisions' durable work. Paused/waiting runs retain revision/checkpoint provenance after process removal; later continuation requires compatible code and explicit ownership acquisition. No automatic queue transfer or replay. Lost-owner unstarted work is explicitly cancelled/accounted for; running work is interrupted unless a fenced saved result proves settlement.

Only the active generation claims new cron firings, notice deliveries and retention batches. Old attempts may still enqueue terminal notices; delivery preserves the attempt's original revision, including recovery performed by another revision. In-flight delivery needs claim fencing and receiver idempotency; it may have an unknown external outcome. Retention cannot delete unfinished/affinity-referenced data. Preserve cron idempotency and account for claim-before-start crashes rather than promising exactly once.

Drain counts owned running/starting/queued work, delegated attempts and open requests/streams, not just HTTP or `worker.inFlight`. A fixed monotonic deadline bounds draining; expiry reports exact unfinished IDs/states and interrupts cooperatively, never labels forced closure seamless. Cleanup first CAS-marks an idle runtime `retiring`, prohibiting rollback/reactivation of it, then removes only its verified immutable container ID. Removal failure remains visible and retryable; no deletion of the shared store.

| Failure point | Required reconciliation |
| --- | --- |
| Prepare/probe failure; contender loses lock or generation | Keep A/g; remove only the losing candidate after identity checks; never stop A. |
| Crash before activation commit | A/g remains authoritative; abandoned prepared runtime expires without business writes. |
| Crash after commit, before router acknowledgement/record | B/g+1 owns new admissions; reconcile projections, retain A's work. Do not restore a stale record or replay an uncertain request. |
| A crashes while draining; B crashes after admission | Fence only the lost incarnation, recover its exact attempts/queues; retain saved outcomes. New-admission failover requires another generation CAS. |
| Rollback after B accepted work | New generation to a ready, compatible, retained A that is not retiring; B drains its own work. An expired incarnation cannot be revived by rollback. |
| Deadline, cleanup or controller/host restart | Report unfinished/unknown outcomes; reconcile leases/generation and retirement before cleanup. Host/router crash availability is not promised. |

**Compatibility and integration sequence.** The durable identity/lease/generation store and transactional fences below are prerequisites, not a deploy mode or CLI switch. Candidate-only startup, remaining persistence/queue/control paths and background-service activation still need integration, followed by persistent routing, affinity, drain and Docker/record reconciliation. Bootstrap/migrate under an exclusive maintenance window before overlap; retain direct-mode defaults. Both revisions must advertise a common ownership/schema protocol; additive expand/contract changes only while overlapping. Unfenced binaries cannot safely join that protocol merely because their SQL still loads. Incompatible migration or first adoption of an occupied direct port is an explicit transition, not a zero-downtime claim.

## Test specifications to maintain

`packages/studio/src/store/revision-core-save.test.ts` specifies ownership refusal before the builder, core-connection transaction locking, rollback and live draining-owner saves. `packages/studio/src/runs/revision-callsite-fencing.test.ts` specifies recorder, Continue and recovery fences, including lease changes across awaits and legacy-owner behavior. These are source references, not execution results.

Preserve the ownership, interrupted-recovery, shared-file and cron specifications alongside these cases. `packages/agent-server/src/deploy/stateful-revision-cutover.test.ts` retains two TODOs for candidate readiness/activation and generation cutover with reconciliation and owned-work drain.

Additional integration coverage is needed for Docker peers sharing a SQLite volume, equal namespace PIDs, candidate isolation, competing activation probes, A→B→A generation CAS, lease expiry/restart during writes, crash reconciliation, queued work, cancellation and SSE reconnect across activation. Same-process two-connection specifications do not establish cross-container continuity.

## Implemented shared-store primitives

These primitives implement part of the contract above, not the full deployment protocol.
This bounded implementation adds durable canonical runtime identity, prepared/active/draining/revoked leases,
sequence-CAS renewal/revocation and deployment generation CAS. `register(identity, leaseMs)` returns sequence 1;
`renew(identity, expectedSequence, leaseMs)` and `revoke(identity, expectedSequence)` advance it;
`activate(identity, expectedGeneration, expectedSequence)` advances generation (initially 0), making the prior
active lease draining without revoking its attempts. Lease durations are integer milliseconds in [1000, 300000];
SQLite evaluates expiry, with the design's bounded-host-clock assumption and no caller timestamp authority.
`withAdmission` and `withAttempt` take an IMMEDIATE transaction on the Studio connection, reject native async
callbacks before invocation and roll back returned thenables; callbacks must be trusted synchronous same-connection
work, not asynchronous side effects or transaction control. `sqliteTransaction` now composes inside a caller's
transaction through a savepoint: failure rolls back that nested write, without committing or ending the outer transaction.
Index start/claim persist identity, and checkpoint/attach/release/settle compare it atomically; these low-level methods
alone do **not** enforce lease/admission authority. The recorder and Continue now apply the gates for revision owners.
Legacy token-only recovery/cancellation refuse revision-owned running rows; ordinary legacy owners retain their
existing behavior. `openCandidate({ location })` exposes only `getRun` and `close`, uses SQLite read-only mode and
validates the schema without setup or core opening. It deliberately requires existing regular database/WAL/SHM files
and refuses cold stores rather than bootstrapping sidecars; a live keeper connection must retain those files during
opening. Path prechecks do not exclude concurrent external unlink/replacement, so universal filesystem-race isolation
is not claimed.

## Implemented ownership fences

**Core save.** `SqliteWorkflowRunStore.saveIfOwned(id, expectedOwner, build)` runs the injected `workflowRunOwnershipGuard` synchronously on core's connection, inside core's own `BEGIN IMMEDIATE`, before reading/building/saving the record. `StudioDevStore.open` injects `guardRevisionOwnership` when it opens its shared-file core store. The guard checks exact runtime/incarnation and attempt plus an unexpired active/draining lease, not the current admission generation. It must return `undefined`; a missing guard or any other return value refuses before the builder runs. The builder remains synchronous, and core's conditional claim builders and rollback behavior are retained. This does not combine core save and Studio settlement into one transaction.

**Recorder.** With a runtime-bearing owner, `StudioRunRecorder` gates a new start through `withCurrentAdmission`, which resolves and then transactionally rechecks the generation. Existing-attempt event append, checkpoint, attach and settlement use `withAttempt`; a live draining owner can finish without owning current admission. Related event/index writes share the Studio transaction, terminal notices retain their savepoint, and recorder buffers are restored on refusal. Owners without runtime identity retain legacy behavior.

**Continue.** Paused-record adoption and attempt claim require current admission. Attach, event catch-up, error cleanup and explicit release recheck the attempt lease at each write, including after awaits. Core claim, release and result persistence are adapted through `saveIfOwned`; revision-owned Continue refuses a store without that capability, while forwarding `get` and `list`. No asynchronous work is enclosed in a Studio transaction. The insert-if-absent legacy import runs before this adaptation because no attempt owns the run yet; it does not replace an existing core record. Adoption and claim remain fenced after import.

**Recovery.** Startup and per-run recovery use `endExpiredRevision` for runtime-bearing owners rather than PID/server liveness. Inside a Studio transaction it matches the exact running attempt/incarnation, rechecks SQLite lease expiry, and revokes an expired lease with a sequence increment before ending the attempt; an already-revoked lease also permits recovery. It preserves a matching saved core outcome, otherwise interrupts at the durable checkpoint, with terminal notice insertion in the same transaction. Live leases and missing lease authority are left alone; legacy owners retain their existing recovery path.

## Remaining integration

Execution startup still constructs legacy owners; supplying deployed runtime identity and adopting guarded saves in other execution paths remain necessary. Queue/cron starts, orphaned-queue handling, cancel/control routes, notice delivery and retention still need revision authority integration. Low-level identity checks are not a substitute for those call-site fences.

The candidate store view is not candidate server lifecycle activation. `prepareAgentServerRevision` and `createStatefulRevisionCutover` remain proposed interfaces: readiness must be separate from activation, and generation cutover must coordinate persistent routing, run/stream affinity, bounded owned-work drain, and Docker/record reconciliation. The store's generation CAS alone does not perform this deployment transition. Bounded host-clock behavior is still assumed; clock-discontinuity handling and exactly-once external effects are not provided.
