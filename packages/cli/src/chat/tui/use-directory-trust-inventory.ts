import { useEffect, useState } from "react";
import { buildDirectoryTrustInventory, type DirectoryTrustInventory } from "../directory-trust-inventory.js";
import type { TrustCeremonyModel } from "../directory-trust.js";

/**
 * The inventory of the folder an open trust card decides (directory-trust-inventory.ts), read once per card: when the
 * launch card mounts and each time `/trust` builds a card. `undefined` while it is read, and while no card is open.
 * The read is the loaders' own discovery, read-only and best effort, so a failure leaves the card without a list.
 */
export function useDirectoryTrustInventory(ceremony: TrustCeremonyModel | undefined, env: NodeJS.ProcessEnv | undefined): DirectoryTrustInventory | undefined {
  const [read, setRead] = useState<{ readonly ceremony: TrustCeremonyModel; readonly inventory: DirectoryTrustInventory } | undefined>(undefined);
  useEffect(() => {
    if (ceremony === undefined) return undefined;
    let live = true;
    buildDirectoryTrustInventory({ workspaceRoot: ceremony.directory, ...(env !== undefined ? { env } : {}) })
      .then((inventory) => {
        if (live) setRead({ ceremony, inventory });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [ceremony, env]);
  return read !== undefined && read.ceremony === ceremony ? read.inventory : undefined;
}
