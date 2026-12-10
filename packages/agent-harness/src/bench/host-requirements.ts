// Host requirement probe for `agent-harness bench run`: one concern — can this machine run a bench
// that needs docker, the network or a dataset? A bench the host cannot run becomes a SKIP report
// (runner.ts), not a zero score, so the probe must answer honestly instead of assuming "yes".

import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import type { BenchRequirement } from "./types.js";

/** Host name the default network probe resolves. */
export const NETWORK_PROBE_HOST = "example.com";
const NETWORK_PROBE_TIMEOUT_MS = 5_000;

export interface HostRequirementProbeOptions {
  /** Environment to read (default process.env). `OMEGA_OFFLINE=1` means no network, without probing. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Where the bench reads its dataset: the `--dataset` path, else the adapter's own default location
   * (`BenchAdapter.datasetLocation`). The `dataset` requirement holds only when it exists.
   */
  readonly datasetPath?: string;
  /** Seam for tests: true when `docker info` exits 0. Asked once. */
  readonly dockerAvailable?: () => boolean;
  /**
   * Seam for tests: true when the network is reachable. Asked once; a throw counts as unreachable.
   * Default: `NETWORK_PROBE_HOST` resolves in DNS within five seconds.
   */
  readonly networkAvailable?: () => Promise<boolean>;
  /**
   * Readiness of a dataset with no `datasetPath` to check. A throw counts as missing. Absent, a
   * dataset with no known location counts as missing: it is not assumed to be there.
   */
  readonly datasetAvailable?: () => Promise<boolean>;
}

function dockerInfoSucceeds(): boolean {
  const result = spawnSync("docker", ["info"], { stdio: "ignore", timeout: 15_000 });
  return result.error === undefined && result.status === 0;
}

async function dnsResolves(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), NETWORK_PROBE_TIMEOUT_MS);
    timer.unref();
  });
  try {
    return await Promise.race([lookup(NETWORK_PROBE_HOST).then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function answers(check: () => Promise<boolean>): Promise<boolean> {
  try {
    return await check();
  } catch {
    return false;
  }
}

/** Build the `checkRequirement` callback `runBench` takes. */
export function createHostRequirementProbe(
  options: HostRequirementProbeOptions = {}
): (req: BenchRequirement) => Promise<boolean> {
  const env = options.env ?? process.env;
  const dockerAvailable = options.dockerAvailable ?? dockerInfoSucceeds;
  const networkAvailable = options.networkAvailable ?? dnsResolves;
  let docker: boolean | undefined;
  let network: Promise<boolean> | undefined;
  return async (req) => {
    switch (req) {
      case "docker":
        docker ??= dockerAvailable();
        return docker;
      case "network":
        if (env.OMEGA_OFFLINE === "1") return false;
        network ??= answers(networkAvailable);
        return network;
      case "dataset":
        if (options.datasetPath !== undefined) return existsSync(options.datasetPath);
        return options.datasetAvailable !== undefined ? answers(options.datasetAvailable) : false;
      case "model-grader":
        // Not probed: no wired bench needs a grader model yet (only planned ones list it).
        return true;
    }
  };
}
