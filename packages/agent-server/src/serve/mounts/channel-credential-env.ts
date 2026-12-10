// Node propagates NODE_V8_COVERAGE to every child process even when the worker env omits it, so the worker env scrub cannot
// keep a credential stored there out of the project worker. Compared case-insensitively, like the scrub. Every channel's
// resolve applies this one check; host code keeps its own names otherwise (the CLI's `--channels-config` refuses more).
export const RESERVED_CREDENTIAL_ENV_NAMES: ReadonlySet<string> = new Set(["NODE_V8_COVERAGE"]);

/** Whether a credential reference may not name this environment variable. */
export const isReservedCredentialEnvName = (name: unknown): boolean =>
  typeof name === "string" && RESERVED_CREDENTIAL_ENV_NAMES.has(name.toUpperCase());
