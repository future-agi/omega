import { DEFAULT_LEASE_VISIBILITY_MS, type WorkQueue } from "./harness-os/process-queue/index.js";

export interface SocietyLeaseRenewal {
  /** Resolves only when renewal loses authority or persistence fails. No implicit reacquisition. */
  readonly lost: Promise<void>;
  stop(): void;
}

/** Keep the private runtime plane's default lease alive only while its member owns execution. */
export function startSocietyLeaseRenewal(
  queue: WorkQueue,
  leaseId: string,
  onLost: (error: unknown) => void,
): SocietyLeaseRenewal {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let resolveLost!: () => void;
  const lost = new Promise<void>((resolve) => { resolveLost = resolve; });
  const stop = () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      try {
        queue.renewLease(leaseId);
      } catch (error) {
        stop();
        try { onLost(error); } finally { resolveLost(); }
        return;
      }
      schedule();
    }, DEFAULT_LEASE_VISIBILITY_MS / 3);
    timer.unref?.();
  };
  schedule();
  return { lost, stop };
}
