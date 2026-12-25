// What a described entry says of its environment beside its public type (studio-adapter-bridge protocol.ts has checked the form).
import type { BridgeDescribedEntry } from "@omega/studio-adapter-bridge";

/** Keys and addresses that the project set in its own process while it loaded, for example from a .env file: names, and an address's host. */
export type OwnEnvironment = Readonly<Record<string, string | null>>;
export interface EntryEnvironment {
  readonly ownEnv?: OwnEnvironment;
  /** The framework runs models of any provider, so the key of each one on the list may go to it, except where the project has its own. */
  readonly anyProvider?: boolean;
  /** Keys that the entry's model needs and that its process does not have so far. */
  readonly missingEnv?: readonly string[];
}

export const entryEnvironment = (entry: BridgeDescribedEntry): EntryEnvironment =>
  entry as BridgeDescribedEntry & EntryEnvironment;

/** The characters of a host's name or address. Its text comes from the project's process and is printed in the terminal and in a server's log. */
const HOST = /^[a-z0-9._:-]{1,253}$/iu;

/** The project's own names of all its entries: they share one process. An address whose host cannot be shown counts as one without. */
export function ownEnvironmentOf(entries: readonly BridgeDescribedEntry[]): OwnEnvironment {
  const own = Object.create(null) as Record<string, string | null>;
  for (const entry of entries as readonly (BridgeDescribedEntry & EntryEnvironment)[])
    if (Object.hasOwn(entry, "ownEnv"))
      for (const [name, host] of Object.entries(entry.ownEnv ?? {}))
        own[name] = host !== null && HOST.test(host) ? host : null;
  return own;
}
