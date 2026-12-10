// The environment a bridge child started from an explicit launcher receives: the host's launch environment (taken once at boot),
// the project's applied env and the worker's accepted session writes. It never reads the live process.env, which project code
// can change after boot. A name the host refuses to write is dropped from the two writers' values; the launch environment is the
// host's own and passes whole (a child needs PATH).

import { studioHostEnvNameClass } from "@omega/studio-protocol";

export interface BridgeChildEnvironmentInput {
  /** process.env as it was when the worker booted. */
  readonly launch: Readonly<Record<string, string | undefined>>;
  /** What the project's env applied (a name the shell already set kept the shell's value, so the launch value wins). */
  readonly applied: Readonly<Record<string, string>>;
  /** What the host's session env messages set (a string) or removed (null). */
  readonly session: Readonly<Record<string, string | null>>;
}

/** An environment with no prototype, so an inherited name cannot ride along. */
export function bridgeChildEnvironment(input: BridgeChildEnvironmentInput): Record<string, string> {
  const env = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(input.launch)) if (typeof value === "string") env[name] = value;
  for (const [name, value] of Object.entries(input.applied)) {
    if (studioHostEnvNameClass(name) !== undefined || Object.hasOwn(env, name)) continue;
    env[name] = value;
  }
  for (const [name, value] of Object.entries(input.session)) {
    if (studioHostEnvNameClass(name) !== undefined) continue;
    if (value === null) delete env[name]; else env[name] = value;
  }
  return env;
}
