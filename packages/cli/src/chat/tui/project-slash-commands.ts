// Apart from slash.ts, which the first chat screen loads: these two files bring @omega/core with them.
import { readdirSync } from "node:fs";
import { discoverExtensionCommands } from "../../chat-slash-registry.js";
import { readTextFileSync } from "../../json-file.js";
import { pluginRegistryPath } from "../../plugin-store.js";
import { directoryTrustKeyPath, directoryTrustStorePath } from "../directory-trust.js";
import { workspaceOmegaStoresTrusted } from "../scheduler-store.js";
import { projectSlashCommandEntriesFromSpecs, type TuiSlashCommandInfo } from "./slash.js";

/**
 * Read the trusted workspace extension point fresh so picker/help state can follow edits and trust changes. `places`
 * gets every file and folder that the result comes from.
 */
export function projectSlashCommandEntries(
  workspaceRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  reservedNames: ReadonlySet<string> = new Set(),
  places: string[] = [],
): readonly TuiSlashCommandInfo[] {
  places.push(directoryTrustStorePath(env), directoryTrustKeyPath(env), pluginRegistryPath());
  const noted = <T>(read: (place: string) => T) => (place: string): T => {
    places.push(place);
    return read(place);
  };
  if (workspaceRoot === undefined || !workspaceOmegaStoresTrusted({ workspaceRoot, env })) {
    return [];
  }
  return projectSlashCommandEntriesFromSpecs(
    discoverExtensionCommands(workspaceRoot, reservedNames, {
      readDir: noted((folder) => readdirSync(folder)),
      readFile: noted(readTextFileSync),
    }).accepted,
  );
}
