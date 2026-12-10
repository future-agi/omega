import { abandonPendingCutover, localRecordGeneration, readLocalRecord, restorePendingCutover, type PendingCutover, type SettledFront } from "./local-record.js";
import { decideFrontReconcile, NO_FRONT_OBSERVATION, type FrontObservation, type FrontReconcilePlan } from "./front-reconcile.js";
import { controlEndpoint, controlField, copyActivationReceipt, copyActivationRequest, revisionControl, type ActivationReceipt, type ActivationRequest, type ControlReply, type ControlRuntime } from "./revision-control-client.js";

export interface PendingCutoverTransport {
  readonly candidate: (action: "activate" | "state", request: ActivationRequest) => Promise<ControlReply>;
  readonly compensate: (compensation: ActivationRequest, candidate: ControlRuntime) => Promise<ActivationReceipt>;
  /** State of the live previous boot, validated against its captured receipt. */
  readonly previousState?: (receipt: ActivationReceipt) => Promise<ControlReply>;
  /** Remove the proven-dead, never-committed candidate by its exact ID; true only once Docker confirms it is gone. */
  readonly retire?: (candidateId: string) => Promise<boolean>;
  /** The front deployment's observed state, asked only for a cutover that reserved a front target. Without it, no front is observed. */
  readonly observeFront?: () => Promise<FrontObservation>;
  /**
   * The candidate's current active state read without the reserved request (its own bootstrap or restart receipt), asked only when
   * the request-bound read failed. Docker restarted a candidate that runs under a restart policy (a front cutover adopts one at
   * the port hand-off) as a new incarnation: it self-activates only while the admission row names its own revision, so its
   * restart receipt proves it won the reserved CAS.
   */
  readonly candidateRestart?: () => Promise<unknown>;
}

/**
 * `frontPlan` is present only when the reservation carried a front target: the actions that leave one front target serving.
 * A "restored" outcome with a front plan has not released the reservation yet: the caller applies the plan's actions, then calls
 * `settleFront` with the front the plan settled (undefined when its settle-record names generation 0), which releases the
 * reservation and records that front in one atomic write. A crash before that leaves the reservation, so the next reconcile
 * decides the plan again.
 */
export type RevisionCutoverOutcome = { readonly phase: "unknown"; readonly frontPlan?: FrontReconcilePlan }
  | { readonly phase: "active"; readonly receipt: ActivationReceipt; readonly frontPlan?: FrontReconcilePlan }
  | { readonly phase: "restored"; readonly receipt: ActivationReceipt; readonly cleanupCandidateId: string; readonly candidateRemoved?: true; readonly frontPlan?: FrontReconcilePlan;
      readonly settleFront?: (front: SettledFront | undefined) => void };

/** Reconcile before starting another deployment. The caller must prove death of the captured ID;
 * HTTP failure alone is never death. Active results still require serving/entry health and record commit.
 * It never retires old work. The only container it deletes, through the transport's retire, is the proven-dead candidate,
 * and only before releasing its reservation (after abandonment is proven, or after the previous boot's compensation
 * committed), so a failed removal cannot orphan the container or its credential. Unknown outcomes retain the reservation. */
export async function reconcilePendingCutover(projectRoot: string, name: string, expectedRecordGeneration: number,
  bearer: string, deadCandidateId?: string, transport?: PendingCutoverTransport): Promise<RevisionCutoverOutcome> {
  const unknown = { phase: "unknown" } as const;
  try {
    const channel = transport === undefined ? undefined : Object.assign(Object.create(null), transport) as PendingCutoverTransport;
    if (channel && (typeof channel.candidate !== "function" || typeof channel.compensate !== "function" ||
      (channel.previousState !== undefined && typeof channel.previousState !== "function") ||
      (channel.retire !== undefined && typeof channel.retire !== "function") ||
      (channel.observeFront !== undefined && typeof channel.observeFront !== "function") ||
      (channel.candidateRestart !== undefined && typeof channel.candidateRestart !== "function"))) return unknown;
    const record = readLocalRecord(projectRoot, name);
    const pending = controlField(record, "pendingCutover") as PendingCutover | undefined;
    if (!pending || localRecordGeneration(record) !== expectedRecordGeneration) return unknown;
    const request = copyActivationRequest(pending);
    const candidateId = pending.candidateContainerId;
    if (!/^[0-9a-f]{64}$/.test(candidateId) || request.runtime.deploymentId !== name) return unknown;
    // A reservation without a front target never asks for an observation, so a front-less deployment reconciles exactly as before.
    // With one, the front is decided first: when no target can serve whichever boot holds write authority, the reservation is kept
    // untouched and the one failure line returns.
    let observed: FrontObservation | undefined;
    if (controlField(pending, "frontTarget") !== undefined) {
      observed = channel?.observeFront === undefined ? NO_FRONT_OBSERVATION : await channel.observeFront();
      const asCandidate = decideFrontReconcile(record!, observed, { authority: "candidate" }), asPrevious = decideFrontReconcile(record!, observed, { authority: "previous" });
      if (asCandidate.failure !== undefined && asPrevious.failure !== undefined) return { phase: "unknown", frontPlan: asPrevious };
    }
    // Once the control plane has said who holds write authority, the plan follows that, not the front's state alone. A failure line is attached, not turned into `unknown`.
    const withPlan = <T extends object>(outcome: T, authority: "candidate" | "previous"): T =>
      observed === undefined ? outcome : { ...outcome, frontPlan: decideFrontReconcile(record!, observed, { authority }) };
    const endpoint = (url: string) => {
      const base = controlEndpoint(url);
      if (new URL(base).hostname !== "127.0.0.1") throw new Error("Control client requires IPv4 loopback");
      return base;
    };
    const candidateUrl = channel ? undefined : endpoint(pending.controlUrl);
    const unchanged = () => {
      const current = readLocalRecord(projectRoot, name);
      const held = controlField(current, "pendingCutover") as PendingCutover | undefined;
      return localRecordGeneration(current) === expectedRecordGeneration && held !== undefined &&
        held.candidateContainerId === candidateId && JSON.stringify(copyActivationRequest(held)) === JSON.stringify(request);
    };
    const call = (action: "activate" | "state") => channel ? channel.candidate(action, request) : revisionControl(candidateUrl!, bearer, request.runtime, action, request);
    try {
      let reply = await call("state");
      if (controlField(reply, "phase") === "prepared") {
        if (!unchanged()) return unknown;
        // Under a front, a candidate observed unhealthy is not activated: activation would fence the previous boot with nothing healthy to take over.
        if (observed !== undefined && !(observed.candidateRunning && observed.candidateHealthy)) return unknown;
        try { reply = await call("activate"); }
        catch { reply = await call("state"); }
      }
      if (controlField(reply, "phase") === "active" && unchanged()) return withPlan({ phase: "active" as const, receipt: copyActivationReceipt(reply, request) }, "candidate");
      if (controlField(reply, "phase") === "activating") return unknown;
    } catch {
      // The reserved candidate may have come back as a new incarnation (a restart under its policy). Its restart receipt, committed
      // after the generation the reserved activation committed, proves it won that CAS: authority is the candidate's.
      const prior = channel?.candidateRestart === undefined ? undefined : await channel.candidateRestart().catch(() => undefined);
      const restarted = prior === undefined ? undefined
        : restartReceipt(prior, { phase: "active", operationId: request.operationId, runtime: request.runtime,
          committedAdmissionGeneration: request.expectedAdmissionGeneration + 1 }, request.expectedAdmissionGeneration + 1);
      if (restarted !== undefined && unchanged()) return withPlan({ phase: "active" as const, receipt: restarted }, "candidate");
      /* Otherwise reconcile through the live previous controller only after independently proven death. */
    }
    if (deadCandidateId !== candidateId || !unchanged()) return unknown;
    // Remove the dead candidate before its reservation is released: if removal fails, the reservation still names it
    // and a retry removes it again. undefined: the transport cannot remove containers (the caller does, afterwards).
    const retire = async (): Promise<boolean | undefined> => {
      if (channel?.retire === undefined) return undefined;
      const removed = await channel.retire(candidateId).catch(() => false);
      return removed === true && unchanged() ? true : false;
    };
    // A dead candidate can no longer commit. If the previous boot still holds the generation this reservation expected,
    // authority never moved: release the reservation without compensating (the previous boot cannot compensate a CAS
    // that never happened).
    const previous = pending.previous.receipt;
    const prior = channel?.previousState === undefined ? undefined : await channel.previousState(previous).catch(() => undefined);
    const held = controlField(prior, "phase") === "active" && previous.committedAdmissionGeneration === request.expectedAdmissionGeneration;
    const unmoved = held && controlField(prior, "committedAdmissionGeneration") === request.expectedAdmissionGeneration &&
      JSON.stringify(controlField(prior, "runtime")) === JSON.stringify(previous.runtime);
    // Docker restarted the previous container (same exact id) as a new incarnation, which activated restart-<incarnation>.
    // A boot self-activates on restart only while the admission row names its own revision, so a restart receipt at any
    // generation after the one this reservation expected proves the previous revision holds authority (again, after a
    // compensation). The proven-dead candidate cannot take it back: release, and the record takes the restart receipt.
    const restarted = held && !unmoved ? restartReceipt(prior, previous, request.expectedAdmissionGeneration) : undefined;
    if ((unmoved || restarted !== undefined) && unchanged()) {
      const removed = await retire();
      if (removed === false) return unknown;
      const restored = { phase: "restored" as const, receipt: restarted ?? previous, cleanupCandidateId: candidateId, ...(removed === true ? { candidateRemoved: true as const } : {}) };
      // Under a front the reservation is kept until the plan has run: settleFront releases it with the settled front in one write.
      // A plan that is one failure line offers no settle, so nothing releases the reservation while no target serves.
      if (observed !== undefined) {
        const frontPlan = decideFrontReconcile(record!, observed, { authority: "previous" });
        const settleFront = (front: SettledFront | undefined): void => abandonPendingCutover(projectRoot, name, expectedRecordGeneration, request, restarted, front);
        return { ...restored, frontPlan, ...(frontPlan.failure === undefined ? { settleFront } : {}) };
      }
      abandonPendingCutover(projectRoot, name, expectedRecordGeneration, request, restarted);
      return withPlan(restored, "previous");
    }
    const compensation = copyActivationRequest({ ...request, runtime: pending.previous.receipt.runtime,
      expectedAdmissionGeneration: request.expectedAdmissionGeneration + 1 });
    const response = channel ? undefined : await fetch(`${endpoint(pending.previous.controlUrl)}/revision/compensate`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(3_000),
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ ...compensation, candidate: request.runtime })
    });
    if (response && !response.ok) { await response.body?.cancel(); return unknown; }
    const receipt = copyActivationReceipt(channel ? await channel.compensate(compensation, request.runtime) : await response!.json(), compensation);
    // As in abandonment, remove before releasing. A retry replays this committed compensation, which returns the same receipt.
    const removed = await retire();
    if (removed === false) return unknown;
    const restored = { phase: "restored" as const, receipt, cleanupCandidateId: candidateId, ...(removed === true ? { candidateRemoved: true as const } : {}) };
    // As above: under a front, the compensated reservation is released only with the settled front. A retry replays the compensation.
    if (observed !== undefined) {
      const frontPlan = decideFrontReconcile(record!, observed, { authority: "previous" });
      const settleFront = (front: SettledFront | undefined): void => restorePendingCutover(projectRoot, name, expectedRecordGeneration, request, receipt, front);
      return { ...restored, frontPlan, ...(frontPlan.failure === undefined ? { settleFront } : {}) };
    }
    restorePendingCutover(projectRoot, name, expectedRecordGeneration, request, receipt);
    return withPlan(restored, "previous");
  } catch { return unknown; }
}

/** The previous container's restart receipt: same deployment and revision, a new incarnation, `restart-<incarnation>`
 * committed after `expected`. Anything else (an earlier generation, a bootstrap receipt, the captured incarnation) is not one. */
function restartReceipt(prior: unknown, previous: ActivationReceipt, expected: number): ActivationReceipt | undefined {
  try {
    const committed = controlField(prior, "committedAdmissionGeneration");
    if (typeof committed !== "number" || !Number.isSafeInteger(committed) || committed <= expected) return undefined;
    const runtime = copyActivationRequest({ operationId: "restart", runtime: controlField(prior, "runtime"), expectedAdmissionGeneration: committed - 1 }).runtime;
    if (runtime.deploymentId !== previous.runtime.deploymentId || runtime.revision !== previous.runtime.revision ||
        runtime.incarnation === previous.runtime.incarnation) return undefined;
    return copyActivationReceipt(prior, { operationId: `restart-${runtime.incarnation}`, runtime, expectedAdmissionGeneration: committed - 1 });
  } catch { return undefined; }
}
