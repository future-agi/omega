// Step-boundary pause of a claimed durable run. `DurableRunController.pause` on a running run
// records a request on the run's metadata. The controller runs each runtime call it makes itself
// (not one a caller makes after claim()) inside a pause probe for that claim, and every epoch the
// call drives checks the probe before each step that would run, with no wiring. The epoch stops before the
// next step, so no in-flight call is aborted; the controller then parks the run as `paused`, and
// `resume` re-queues it to continue from the journal.
import { AsyncLocalStorage } from "node:async_hooks";
import { ownField } from "./own-fields.js";
import type { JsonObject } from "./types.js";

/** The run metadata key that holds a pause request for a running run. */
export const DURABLE_RUN_PAUSE_REQUEST_KEY = "pauseRequest";

/** A recorded request to pause a running run at its next step boundary. */
export interface DurableRunPauseRequest {
  readonly reason: string;
  readonly requestedAt: string;
  /** The `startedAt` of the claim the request was made against; a later claim ignores it. */
  readonly runStartedAt: string;
  readonly metadata?: JsonObject;
}

/** Thrown by an epoch that honoured a pause request; the controller turns the run into a `paused` one. */
export class DurableRunPausedError extends Error {
  constructor(readonly completedStepIds: readonly string[], readonly nextStepId: string) {
    super(`Durable run paused at a step boundary before step ${nextStepId}; resume continues from the journal.`);
    this.name = "DurableRunPausedError";
  }
}

/** The probe a claimed run's runtime call runs under. `fired` is set once it has answered true. */
export interface DurableRunPauseProbe {
  readonly check: () => Promise<boolean>;
  fired: boolean;
}

const probes = new AsyncLocalStorage<DurableRunPauseProbe>();

/** Run `work` (a claimed run's runtime call) under `probe`; nested runs see their own probe. */
export function withDurableRunPauseProbe<T>(probe: DurableRunPauseProbe, work: () => T): T {
  return probes.run(probe, work);
}

/** True when the claimed run this code runs under has a pause request for its claim. */
export async function durableRunPauseRequested(): Promise<boolean> {
  const probe = probes.getStore();
  if (probe === undefined) return false;
  if (!(await probe.check())) return false;
  probe.fired = true;
  return true;
}

/** The pause request on a run's metadata, read from own fields only; undefined when absent or malformed. */
export function durableRunPauseRequestFromMetadata(metadata: JsonObject | undefined): DurableRunPauseRequest | undefined {
  if (metadata === undefined) return undefined;
  const raw = ownField(metadata, DURABLE_RUN_PAUSE_REQUEST_KEY);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const reason = ownField(raw, "reason");
  const requestedAt = ownField(raw, "requestedAt");
  const runStartedAt = ownField(raw, "runStartedAt");
  if (typeof reason !== "string" || typeof requestedAt !== "string" || typeof runStartedAt !== "string") return undefined;
  const extra = ownField(raw, "metadata");
  return {
    reason,
    requestedAt,
    runStartedAt,
    ...(typeof extra === "object" && extra !== null && !Array.isArray(extra) ? { metadata: extra as JsonObject } : {})
  };
}
