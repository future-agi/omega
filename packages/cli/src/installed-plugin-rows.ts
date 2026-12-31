/** The installed plugins as `omega plugins list` shows them; the chat's `/plugins` reads them from that command, so the two cannot disagree. */
import {
  resolveOmegaPluginAvailability,
  type InstalledOmegaPlugin,
  type OmegaPluginAvailability,
} from "@omega/core";
import { withoutLoadedImportedContributions } from "./plugin-import.js";
import { omegaCliVersion, pluginIntegrityCheck, readPluginRegistry } from "./plugin-store.js";

export interface InstalledPluginRow {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly root: string;
  readonly enabled: boolean;
  /** As the runtime would decide it now: the files are digested again, so a changed plugin reads as drifted. */
  readonly availability: OmegaPluginAvailability;
  readonly servers: readonly string[];
  readonly unsupportedContributions: readonly string[];
}

export function installedPluginRows(
  env: NodeJS.ProcessEnv,
  options: {
    readonly plugins?: readonly InstalledOmegaPlugin[];
    readonly integrityOf?: typeof pluginIntegrityCheck;
  } = {},
): readonly InstalledPluginRow[] {
  return (options.plugins ?? readPluginRegistry(env).plugins).map((plugin) => ({
    id: plugin.id,
    version: plugin.version,
    name: plugin.manifest.name,
    root: plugin.root,
    enabled: plugin.enabled,
    availability: resolveOmegaPluginAvailability(plugin, {
      env: env as Record<string, string | undefined>,
      omegaVersion: omegaCliVersion(),
      integrityOf: options.integrityOf ?? pluginIntegrityCheck,
    }),
    servers: plugin.manifest.contributes.mcpServers.map((server) => `${plugin.id}.${server.name}`),
    unsupportedContributions: withoutLoadedImportedContributions(plugin.manifest.unsupportedContributions, plugin.root, plugin.manifest.compatibility !== undefined),
  }));
}
