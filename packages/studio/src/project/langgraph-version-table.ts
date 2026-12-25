// Where this installation keeps the Python bridge's table of tested LangGraph releases, for `omega doctor`.
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveInstalledRuntime, withinRoot } from "../worker/installed-runtime.js";

const TABLE_PATHS = [
  "packages/studio-adapter-bridge/dist/omega_bridge/adapters/_langgraph_versions.py",
  "@omega/studio-adapter-bridge/dist/omega_bridge/adapters/_langgraph_versions.py",
  "node_modules/@omega/studio-adapter-bridge/dist/omega_bridge/adapters/_langgraph_versions.py",
  "python-bridge/omega_bridge/adapters/_langgraph_versions.py",
] as const;

/** omega_bridge/adapters/_langgraph_versions.py of this installation; undefined when it has no Python bridge. */
export function langGraphVersionTable(trustedRoot?: string): string | undefined {
  const trusted =
    trustedRoot ??
    resolveInstalledRuntime(import.meta.url, fileURLToPath(import.meta.url)).installedRuntimeRoot;
  for (const relative of TABLE_PATHS) {
    try {
      const file = realpathSync(path.join(trusted, relative));
      if (withinRoot(trusted, file) && statSync(file).isFile()) return file;
    } catch {
      /* Not this kind of installation. */
    }
  }
  return undefined;
}
