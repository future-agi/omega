/**
 * A provider the person added may have an id that is also another name of one of Omega's own backends: `claude` is
 * Anthropic. A start and a saved setting mean Omega's own by that name. A chat that is on the person's provider stays on
 * it: while it is in use there, the name means that provider in this process, and in the one `/cd` or `/restart` starts.
 */
const OWN_PROVIDER_ENV = "OMEGA_CHAT_OWN_PROVIDER";

// Taken once, so that nothing the chat runs inherits it.
let inUse: string | undefined = process.env[OWN_PROVIDER_ENV]?.trim().toLowerCase() || undefined;
delete process.env[OWN_PROVIDER_ENV];

/** Whether `name` means the person's own provider here, not the backend of Omega that has the same name. */
export function isOwnProviderInUse(name: string | undefined): boolean {
  return inUse !== undefined && name?.trim().toLowerCase() === inUse;
}

/** The chat runs on the person's provider `name` now; undefined when it runs on any other. */
export function setOwnProviderInUse(name: string | undefined): void {
  inUse = name?.trim().toLowerCase();
}

/** The environment for a chat started with `args`, which name the provider of this one. */
export function withOwnProviderInUse(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const at = args.lastIndexOf("--backend");
  const joined = args.filter((arg) => arg.startsWith("--backend=")).at(-1);
  const named = at >= 0 ? args[at + 1] : joined?.slice("--backend=".length);
  return isOwnProviderInUse(named) ? { ...env, [OWN_PROVIDER_ENV]: inUse } : env;
}
