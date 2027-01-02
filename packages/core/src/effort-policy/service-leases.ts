export interface ServiceLease {
  id: string;
  pid: number;
  startTimeMs: number;
  port?: number;
  healthCheck?: string;
  lifetime: "run" | "handoff";
}

export interface ServiceLeaseHost {
  /** The implementation rechecks pid and start time atomically before signalling the owned process. */
  terminate(lease: Readonly<ServiceLease>): Promise<boolean>;
  healthCheck(lease: Readonly<ServiceLease>): Promise<boolean>;
  owns(lease: Readonly<ServiceLease>): Promise<boolean>;
  inContainer: boolean;
  handoffConsent?: boolean;
}

export function legacyServiceLifetime(inContainer: boolean, keep: string | undefined): ServiceLease["lifetime"] {
  return inContainer && keep === "1" ? "handoff" : "run";
}

/** Failure of one lease must not leak later run-scoped processes. */
export async function settleServiceLeases(leases: readonly ServiceLease[], host: ServiceLeaseHost) {
  const results: { id: string; status: "terminated" | "healthy" | "failed" | "stale" }[] = [];
  for (const lease of leases) {
    const { id, pid, startTimeMs, lifetime } = lease;
    try {
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(startTimeMs) || startTimeMs <= 0 || !await host.owns(lease)) {
        results.push({ id, status: "stale" });
      } else if (lifetime === "run") {
        results.push({ id, status: await host.terminate(lease) ? "terminated" : "failed" });
      } else {
        const healthy = lifetime === "handoff" && (host.inContainer || host.handoffConsent === true) &&
          await host.healthCheck(lease) && await host.owns(lease);
        if (!healthy && await host.owns(lease)) await host.terminate(lease);
        results.push({ id, status: healthy ? "healthy" : "failed" });
      }
    } catch {
      results.push({ id, status: "failed" });
    }
  }
  return results;
}
