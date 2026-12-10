// The one accessor for the environment this process was launched with, taken on the first call. The host's server takes it when it is
// built, and the worker's loader takes it when it loads, both before the project's env or any session env message is applied, so the
// snapshot holds what the process was started with. A relay that sends a host-held credential reads its destination from here, because
// the live process.env can be changed by project code and by session writes after boot.

import { STUDIO_SESSION_KEY_ENV_NAME, studioHostEnvNameClass } from "@omega/studio-protocol";

let launchEnvironment: Readonly<Record<string, string | undefined>> | undefined;

// The one gateway key a session may give; every other credential-redirect name comes from the launch snapshot.
const isRedirectName = (name: string): boolean => name !== STUDIO_SESSION_KEY_ENV_NAME && studioHostEnvNameClass(name) === "credential redirect";

/** Test only: forgets the snapshot so the next call takes the process's environment again. */
export function resetHostLaunchEnvironmentForTest(): void { launchEnvironment = undefined; }

/**
 * Takes the snapshot on the first call and returns it on every later one, so a second server in the same process does not take the live
 * environment, which project code and session writes may have changed. The host's server calls it when it is built and the worker's
 * loader when it loads.
 */
export function captureHostLaunchEnvironment(): Readonly<Record<string, string | undefined>> {
  launchEnvironment ??= Object.freeze({ ...process.env });
  return launchEnvironment;
}

/** The process's whole environment as it was at boot, frozen: what the last boot took, or the first call's own if none did. */
export function hostLaunchEnvironment(): Readonly<Record<string, string | undefined>> {
  launchEnvironment ??= Object.freeze({ ...process.env });
  return launchEnvironment;
}

/**
 * `live` with every destination-choosing name (a credential redirect: *_BASE_URL, *_API_BASE, *_API_HOST, FI_*_URL, AGENTCC_* but the key)
 * taken from the launch snapshot instead: the live value is dropped and the launch value, if any, is used. Credentials and every other
 * name keep their live values, so a key given for this session still reaches the relay it is meant for.
 */
export function hostRelayEnvironment(live: Readonly<Record<string, string | undefined>> = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(live)) if (!isRedirectName(name)) env[name] = value;
  for (const [name, value] of Object.entries(hostLaunchEnvironment())) if (isRedirectName(name)) env[name] = value;
  return env;
}
