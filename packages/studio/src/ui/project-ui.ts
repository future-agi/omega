// Attaches built generative UI components to a project's entries: one concern. The bundler runs in the process that
// serves Studio (never in the protected worker), reads only the project's langgraph.json and component files, and a
// failure to build is the entry's listed error, never a failed load.
import type { StudioEntryUi } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { bundleProjectUi } from "./bundle.js";
import { readLangGraphUi } from "./langgraph-ui.js";

/** The built UI of each entry the project's langgraph.json `ui` names (entry id -> its bundle and errors); empty when it names none. */
export async function projectEntryUi(projectRoot: string): Promise<ReadonlyMap<string, StudioEntryUi>> {
  const result = new Map<string, StudioEntryUi>();
  try {
    const config = readLangGraphUi(projectRoot);
    if (config === undefined) return result;
    const built = await bundleProjectUi({ projectRoot, ui: config.ui, uiConfig: config.uiConfig });
    for (const name of Object.keys(config.ui)) {
      result.set(name, { bundles: built.bundles.filter((bundle) => bundle.name === name), errors: built.errors.filter((error) => error.name === name) });
    }
  } catch { /* an unreadable config or a toolchain failure leaves the entries without UI */ }
  return result;
}

/** The project with each entry's UI attached. */
export function withEntryUi(project: StudioProject, ui: ReadonlyMap<string, StudioEntryUi>): StudioProject {
  if (ui.size === 0) return project;
  return { ...project, entries: project.entries.map((entry) => ui.has(entry.id) ? { ...entry, ui: ui.get(entry.id)! } : entry) };
}
