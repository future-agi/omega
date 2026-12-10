// The one place the worker applies an env message to its own process environment. The host has already checked a revision
// (spawn.ts validateStudioSessionEnvRevision); this refuses again with the same predicate, so a name the host would not
// write cannot be set or removed here either. Accepted writes are remembered so a bridge child can be started from an
// explicit environment (boundary/bridge-child-environment.ts) instead of the live process.env.

import { studioHostEnvWriteProblem } from "@omega/studio-protocol";

/** Every name the host refuses to write is refused here, NODE_OPTIONS included, whether it is set or removed. */
export function workerEnvWriteProblem(name: string, _platform: NodeJS.Platform = process.platform, sessionKey = false): string | undefined {
  return studioHostEnvWriteProblem(name, { sessionKey });
}

const accepted = new Map<string, string | null>();

/** Sets (or, with null, removes) variables on `target`. Every name is checked first: a refused one changes nothing. `sessionKeys` admits the exact name AGENTCC_API_KEY, for a message from a session key give or forget. */
export function applyWorkerEnvValues(values: Readonly<Record<string, string | null>>, target: NodeJS.ProcessEnv = process.env, sessionKeys = false): void {
  for (const name of Object.keys(values)) {
    const problem = workerEnvWriteProblem(name, process.platform, sessionKeys);
    if (problem !== undefined) throw new Error(`The worker refused an env message: ${problem}.`);
  }
  for (const [name, value] of Object.entries(values)) {
    if (value === null) delete target[name]; else target[name] = value;
    if (target === process.env) accepted.set(name, value);
  }
}

/** The writes this worker accepted so far: a string sets the name, null removes it. */
export function workerSessionEnvironment(): Record<string, string | null> {
  return Object.fromEntries(accepted);
}
