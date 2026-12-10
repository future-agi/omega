import { LocalDeployError, type LocalDeploymentRecord, type PendingCutover } from "./local-record.js";
import { controlField } from "./revision-control-client.js";

/** What a probe of the deployment's Docker state reports; the front's target is read from the running front, never from the record. */
export interface FrontObservation {
  readonly frontRunning: boolean;
  /** The generation of the target the running front holds, or null when the front is not running or holds none. */
  readonly frontTargetGeneration: number | null;
  /** The revision that target points at, or null under the same conditions. */
  readonly frontTargetRevision: number | null;
  readonly candidateRunning: boolean;
  readonly oldRunning: boolean;
  /** True only when the candidate answers its health and entry checks. */
  readonly candidateHealthy: boolean;
}

/** The observation used when no probe is injected: no front is running, the old revision is assumed to be serving, the candidate is not. */
export const NO_FRONT_OBSERVATION: FrontObservation = Object.freeze({ frontRunning: false, frontTargetGeneration: null, frontTargetRevision: null,
  candidateRunning: false, oldRunning: true, candidateHealthy: false });

/** One step of a plan, applied in order by the caller. */
export type FrontReconcileAction =
  /** Start (or restart) the front container on the user's port; its target is empty until the next `retarget-front`. */
  | { readonly action: "start-front" }
  /** Write this target to the front. The generation is above any generation the running front holds. */
  | { readonly action: "retarget-front"; readonly generation: number; readonly revision: number }
  /** Start the previous revision's container again (first-front migration only: it was stopped to free the port). */
  | { readonly action: "start-old-revision" }
  | { readonly action: "stop-old-revision" }
  | { readonly action: "stop-candidate" }
  /**
   * Write the record last, in one atomic write that also releases the reservation: `front` takes this generation and revision
   * (generation 0 means the deployment keeps no front), with the front container's id supplied by the caller (a `start-front`
   * may have created a new one). "new" settles through commitPendingCutover with the front on the record; "old" settles through
   * the `settleFront` of reconcilePendingCutover's restored outcome. The reservation is held until then, so a crash before this
   * step leaves the next reconcile deciding the same plan again.
   */
  | { readonly action: "settle-record"; readonly serving: "old" | "new"; readonly frontGeneration: number; readonly frontRevision: number };

/** The actions that converge a crashed cutover to one serving target, or one failure line when none can. */
export interface FrontReconcilePlan {
  readonly actions: readonly FrontReconcileAction[];
  readonly serving: "old" | "new" | "none";
  /** One line, set only when `serving` is "none"; the reservation is kept and `actions` is empty. */
  readonly failure?: string;
}

const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const bad = (why: string): never => { throw new LocalDeployError(`Invalid front cutover record: ${why}.`); };

/**
 * Decide what finishes a cutover that crashed under a front. Pure: it reads the record and the observation and returns one ordered
 * action list; nothing is run here. `options.authority` is what the control plane already proved, when it did: "candidate" means the
 * candidate activated and the previous boot is fenced, so only the candidate can serve writes; "previous" means the previous boot holds
 * authority again. Without it, the plan never moves serving to the candidate: only the control plane can prove it activated, so
 * where the candidate is the only way forward the plan is one failure line until that proof exists.
 *
 * Writers on the shared run-store volume are already arbitrated, and fronts do not change that. The rule is the one the
 * different-port managed redeploy uses today:
 *   local-docker.ts:612  `const parallel = managed !== undefined && previousManaged !== undefined && previous !== null && record !== undefined && port !== record.port;`
 *   local-docker.ts:661-663  `args.push(...serve, "--revision-mode", parallel ? "candidate" : "bootstrap", ... "--revision-admission-generation", String(managed.expectedAdmissionGeneration));`
 *   local-docker.ts:696  `reservePendingCutover(project.root, name, generation, request, candidateId!, controlUrl, port);`
 *   serve/revision-control.ts:80  "The controller owns exact-identity fencing, concurrent activation and current-authority replay checks."
 * The candidate boots in candidate mode at admission generation N beside the old boot on the same volume, and only the boot holding
 * the committed admission generation writes; activation moves it to N+1 and fences the old boot. A front moves only where
 * connections go, so how the front is aimed never changes which boot can write.
 *
 * First front: a deployment created before fronts has no `front`, and its old container publishes the user's port. The front can take
 * that port only after the old container has released it, so the first cutover has a gap (generation 0 to 1): from the old container
 * stopping until the front's first target is written, connections to the port are refused. That is the documented behaviour; it is
 * bounded by the front's start time and happens once per deployment.
 */
export function decideFrontReconcile(record: LocalDeploymentRecord, observed: FrontObservation,
  options: { readonly authority?: "candidate" | "previous" } = {}): FrontReconcilePlan {
  const optional = (value: unknown): boolean => value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  if (typeof controlField(observed, "frontRunning") !== "boolean" || typeof controlField(observed, "candidateRunning") !== "boolean" ||
      typeof controlField(observed, "oldRunning") !== "boolean" || typeof controlField(observed, "candidateHealthy") !== "boolean" ||
      !optional(controlField(observed, "frontTargetGeneration")) || !optional(controlField(observed, "frontTargetRevision"))) return bad("the observation is malformed");
  const authority = controlField(options, "authority");
  const pending = controlField(record, "pendingCutover") as PendingCutover | undefined;
  const target = controlField(pending, "frontTarget");
  if (pending === undefined || target === undefined) return bad("no front target is reserved");
  const fromGeneration = controlField(target, "fromGeneration"), toGeneration = controlField(target, "toGeneration");
  const fromRevision = controlField(target, "fromRevision"), toRevision = controlField(target, "toRevision");
  if (!integer(fromGeneration) || !integer(toGeneration) || !integer(fromRevision) || !integer(toRevision) ||
      fromGeneration < 0 || toGeneration !== fromGeneration + 1 || fromRevision < 1 || toRevision < 1 || fromRevision === toRevision) return bad("the front target is malformed");
  const phase = controlField(pending, "phase");
  const front = controlField(record, "front");
  const first = fromGeneration === 0;
  if (first ? front !== undefined : (controlField(front, "generation") !== fromGeneration || controlField(front, "targetRevision") !== fromRevision)) {
    return bad("the front target does not start from the recorded front");
  }
  if (phase !== "reserved" && phase !== "retargeted") return bad("unknown cutover phase");
  const { frontRunning, candidateRunning, oldRunning, candidateHealthy } = observed;
  const held = frontRunning ? observed.frontTargetGeneration : null, heldRevision = frontRunning ? observed.frontTargetRevision : null;
  // The confirmed retarget wrote toGeneration for the new revision, and the front refuses a generation at or below the one it holds.
  if (phase === "retargeted" && frontRunning && heldRevision === fromRevision && held !== null && held <= toGeneration) {
    return bad("the retarget is recorded as written but the front still holds the old target");
  }
  const appliedNew = frontRunning && heldRevision === toRevision;
  const newServes = phase === "retargeted" || appliedNew;
  const newReady = candidateRunning && candidateHealthy;
  const settle = (serving: "old" | "new", frontGeneration: number, frontRevision: number): FrontReconcileAction =>
    ({ action: "settle-record", serving, frontGeneration, frontRevision });
  const nextGeneration = Math.max(held ?? 0, fromGeneration, toGeneration) + 1;
  // A write that must leave the front on `revision`: nothing when it already holds it, else a generation above everything seen.
  const aim = (revision: number): { writes: FrontReconcileAction[]; generation: number } => {
    if (!frontRunning) {
      // A front that is not running is started again: it serves the target stored on its state volume (a new one holds none) and
      // still refuses a generation at or below that one. The old target still goes above every generation this cutover named, so
      // a late write of the new target can never land over it; a stored target already equal to the write is accepted by the caller.
      const generation = revision === toRevision ? toGeneration : nextGeneration;
      return { writes: [{ action: "start-front" }, { action: "retarget-front", generation, revision }], generation };
    }
    if (heldRevision === revision && held !== null) return { writes: [], generation: held };
    const generation = revision === toRevision && (held ?? 0) < toGeneration ? toGeneration : nextGeneration;
    return { writes: [{ action: "retarget-front", generation, revision }], generation };
  };
  const stopCandidate: FrontReconcileAction[] = candidateRunning ? [{ action: "stop-candidate" }] : [];
  const keepNew = (): FrontReconcilePlan => {
    const aimed = aim(toRevision);
    const stopOld: FrontReconcileAction[] = oldRunning ? [{ action: "stop-old-revision" }] : [];
    // The first front takes the user's port, so the old container must have released it before the front starts.
    return { serving: "new", actions: first && !frontRunning ? [...stopOld, ...aimed.writes, settle("new", aimed.generation, toRevision)]
      : [...aimed.writes, ...stopOld, settle("new", aimed.generation, toRevision)] };
  };
  const failure = (why: string): FrontReconcilePlan => ({ serving: "none", actions: [], failure: why });
  const awaitAuthority = (): FrontReconcilePlan => failure(`Revision ${toRevision} can serve only once the control plane proves it holds write authority.`);

  if (authority === "candidate") {
    return newReady ? keepNew() : failure(`Revision ${toRevision} holds write authority but is not healthy; the previous revision is fenced and cannot take over.`);
  }
  if (authority === "previous") {
    if (first && frontRunning) return failure("The front holds the port and the deployment's first front has no recorded target to fall back on; remove the front and redeploy.");
    if (first) return { serving: "old", actions: [...(oldRunning ? [] : [{ action: "start-old-revision" } as const]), ...stopCandidate, settle("old", 0, fromRevision)] };
    const aimed = aim(fromRevision);
    return { serving: "old", actions: [...aimed.writes, ...stopCandidate, settle("old", aimed.generation, fromRevision)] };
  }
  if (first) {
    // No front exists yet. The old container holds the user's port until it stops, and a front can only start once it has.
    if (oldRunning && !frontRunning) return { serving: "old", actions: [...stopCandidate, settle("old", 0, fromRevision)] };
    if (newReady) return awaitAuthority();
    if (!oldRunning && !frontRunning) {
      return { serving: "old", actions: [{ action: "start-old-revision" }, ...stopCandidate, settle("old", 0, fromRevision)] };
    }
    return failure(`Revision ${toRevision} is not healthy and the front has no recorded target to fall back on; remove the front and redeploy.`);
  }
  if (newServes) {
    if (newReady) return awaitAuthority();
    if (oldRunning) {
      const aimed = aim(fromRevision);
      return { serving: "old", actions: [...aimed.writes, ...stopCandidate, settle("old", aimed.generation, fromRevision)] };
    }
    return failure(`Revision ${toRevision} is not healthy and revision ${fromRevision} is not running; no target can serve.`);
  }
  if (!oldRunning && newReady) return awaitAuthority();
  if (!oldRunning) return failure(`Revision ${fromRevision} is not running and revision ${toRevision} is not healthy; no target can serve.`);
  const aimed = aim(fromRevision);
  return { serving: "old", actions: [...aimed.writes, ...stopCandidate, settle("old", aimed.generation, fromRevision)] };
}
