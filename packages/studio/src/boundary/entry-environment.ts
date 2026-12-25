// What a described entry says of its environment beside its public type (studio-adapter-bridge protocol.ts has checked the form).
import type { BridgeDescribedEntry } from "@omega/studio-adapter-bridge";

/** Keys and addresses that the project set in its own process while it loaded, for example from a .env file: names, and an address's host. */
export type OwnEnvironment = Readonly<Record<string, string | null>>;
interface EntryEnvironment {
  readonly ownEnv?: OwnEnvironment;
}

/** The project's own names of all its entries: they share one process. */
export function ownEnvironmentOf(entries: readonly BridgeDescribedEntry[]): OwnEnvironment {
  const own = Object.create(null) as Record<string, string | null>;
  for (const entry of entries as readonly (BridgeDescribedEntry & EntryEnvironment)[])
    if (Object.hasOwn(entry, "ownEnv")) Object.assign(own, entry.ownEnv);
  return own;
}
