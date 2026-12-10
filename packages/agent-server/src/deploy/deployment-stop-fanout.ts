import { copyRevisionStopIntent, copyRevisionStopRequest, type RevisionStopRequest, type StopState } from "../serve/revision-control.js";
import { controlField } from "./revision-control-client.js";

export interface DeploymentReplica { readonly id: string; readonly fence: Pick<RevisionStopRequest, "runtime" | "expectedAdmissionGeneration"> }
export interface DeploymentFanoutOptions {
  readonly replicas: readonly DeploymentReplica[];
  readonly control: (replica: DeploymentReplica, verb: "stop" | "resume", request: RevisionStopRequest) => Promise<StopState>;
  readonly request: Pick<RevisionStopRequest, "by" | "reason" | "cancelInFlight">;
  /** Reserve a fresh durable sequence for every dispatch, including retries, across both verbs. */
  readonly allocateOpSeq: () => Promise<number>;
  /** Overall elapsed-time budget; at most 10 retries, with capped exponential backoff. */
  readonly deadlineMs?: number; readonly retries?: number;
}
export interface ReplicaStopResult {
  readonly id: string; readonly outcome: "stopped" | "resumed" | "refused" | "unknown";
  readonly state?: StopState; readonly attempts: number;
  /** At least one attempt has an unknown remote outcome, regardless of later acknowledgements. */
  readonly ambiguous?: true;
}
export const stopDeploymentReplicas = (options: DeploymentFanoutOptions) => fanout(options, "stop");
export const resumeDeploymentReplicas = (options: DeploymentFanoutOptions) => fanout(options, "resume");
export function startStoppedEnv(state: StopState | undefined): Readonly<Record<string, string>> {
  return state == null ? {} : { OMEGA_DEPLOYMENT_STOPPED: "1" };
}

/** Pure preflight: validate and snapshot inputs without dispatching control. */
export function prepareDeploymentFanout(options: DeploymentFanoutOptions, verb: "stop" | "resume") {
  const config = Object.assign(Object.create(null), options) as DeploymentFanoutOptions;
  const deadlineMs = config.deadlineMs ?? 4_500, retries = config.retries ?? 1;
  if (!Array.isArray(config.replicas) || typeof config.control !== "function" || typeof config.allocateOpSeq !== "function" ||
      !Number.isSafeInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > 2_147_483_647 ||
      !Number.isSafeInteger(retries) || retries < 0 || retries > 10) throw new Error("Invalid deployment fan-out options.");
  // Validate and snapshot all fences before dispatching any mutation.
  const prepared = config.replicas.map(value => {
    const id = controlField(value, "id"), fence = controlField(value, "fence");
    if (typeof id !== "string" || id.length === 0) throw new Error("Invalid replica identity.");
    const request = copyRevisionStopIntent({ ...config.request, runtime: controlField(fence, "runtime"),
      expectedAdmissionGeneration: controlField(fence, "expectedAdmissionGeneration") }, verb === "resume");
    return { replica: { id, fence: { runtime: request.runtime, expectedAdmissionGeneration: request.expectedAdmissionGeneration } }, request };
  });
  return { config, deadlineMs, retries, prepared };
}

async function fanout(options: DeploymentFanoutOptions, verb: "stop" | "resume") {
  const { config, deadlineMs, retries, prepared } = prepareDeploymentFanout(options, verb);
  const deadline = Date.now() + deadlineMs;
  const replicas = await Promise.all(prepared.map(async ({ replica, request }): Promise<ReplicaStopResult> => {
    let attempts = 0;
    let ambiguity: Pick<ReplicaStopResult, "ambiguous"> = {};
    while (attempts <= retries && Date.now() < deadline) {
      attempts += 1;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const attemptDeadline = Math.min(deadline, Date.now() + 3_000);
        const state = await Promise.race([Promise.resolve().then(async () => {
          const allocated = copyRevisionStopRequest({ ...request, opSeq: await config.allocateOpSeq() }, verb === "resume");
          if (Date.now() >= attemptDeadline) throw new Error("Replica allocation exceeded deadline.");
          return config.control(replica, verb, allocated);
        }), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Unknown replica outcome.")), attemptDeadline - Date.now()); })]);
        if (Date.now() >= deadline) throw new Error("Replica acknowledgement exceeded deadline.");
        if (verb === "resume" && state === null) return { id: replica.id, outcome: "resumed", state, attempts, ...ambiguity };
        const at = controlField(state, "at"), cancelInFlight = controlField(state, "cancelInFlight");
        if (verb !== "stop" || typeof at !== "string" || at.length === 0 || at.length > 256 || typeof cancelInFlight !== "boolean") throw new Error("Unacknowledged stop.");
        const copied = copyRevisionStopIntent({ ...request, by: controlField(state, "by"), reason: controlField(state, "reason"), cancelInFlight });
        return { id: replica.id, outcome: "stopped", state: { at, by: copied.by, cancelInFlight,
          ...(Object.hasOwn(copied, "reason") ? { reason: copied.reason! } : {}) }, attempts, ...ambiguity };
      } catch (error) {
        // Only an explicit refusal proves no mutation; transport ambiguity stays unknown.
        const outcome = controlField(error, "outcome");
        if (outcome === "refused" || outcome === "rejected") return { id: replica.id, outcome: "refused", attempts, ...ambiguity };
        ambiguity = { ambiguous: true };
      } finally { clearTimeout(timer); }
      if (attempts > retries || Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(25 * 2 ** (attempts - 1), 250, deadline - Date.now())));
    }
    return { id: replica.id, outcome: "unknown", attempts, ...ambiguity };
  }));
  return { complete: replicas.every(result => result.outcome === (verb === "stop" ? "stopped" : "resumed")), replicas };
}
