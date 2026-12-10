// An agent's own `providerDefaults` (agent() keeps it on the returned agent) reaches only a provider runAgent builds from
// the agent's model string. With a provider the app registered it does not apply: the app notes it per runtime and agent
// id at registration, and the runtime adds the note to the `model.requested` event's `appliedDefaults`
// (`agentOptOutIgnored`). Reporting only: no request changes. Internal; not exported from the package.

const NOTES = new WeakMap<object, Map<string, true | readonly string[]>>();

/** Providers runAgent built itself from an agent's model string with the agent's own `providerDefaults` passed in. */
export const PROVIDERS_BUILT_FROM_MODEL = new WeakSet<object>();

/** What an agent's `providerDefaults` turns off: `true` for `false` (every default), else the keys set to false. */
export function agentProviderDefaultsOff(setting: unknown): true | readonly string[] | undefined {
  if (setting === false) return true;
  if (setting === null || typeof setting !== "object" || Array.isArray(setting)) return undefined;
  const off = Object.keys(setting).filter((key) => (setting as Record<string, unknown>)[key] === false).sort();
  return off.length === 0 ? undefined : off;
}

/** Notes what `agentId`'s own `providerDefaults` turns off, which the providers `runtime` was given do not take; `undefined` clears it. */
export function noteIgnoredAgentProviderDefaults(runtime: object, agentId: string, off: true | readonly string[] | undefined): void {
  const notes = NOTES.get(runtime) ?? new Map<string, true | readonly string[]>();
  if (off === undefined) notes.delete(agentId); else notes.set(agentId, off);
  NOTES.set(runtime, notes);
}

/**
 * The note for `agentId` on `runtime`, for a request whose provider turned on the defaults named in `optOut`: the agent's
 * setting as it reads (`providerDefaults: false`, or the keys still on: `providerDefaults: { serverTools: false }`);
 * `undefined` when none of the defaults it turns off is on this request.
 */
export function ignoredAgentProviderDefaults(runtime: object, agentId: string, optOut: unknown): string | undefined {
  const off = NOTES.get(runtime)?.get(agentId);
  if (off === undefined || optOut === null || typeof optOut !== "object" || Array.isArray(optOut)) return undefined;
  const on = Object.keys(optOut);
  if (off === true) return on.length > 0 ? "providerDefaults: false" : undefined;
  const still = off.filter((key) => on.includes(key));
  return still.length === 0 ? undefined : `providerDefaults: { ${still.map((key) => `${key}: false`).join(", ")} }`;
}
