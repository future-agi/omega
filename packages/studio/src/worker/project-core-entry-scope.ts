// Admission for the write-only project-core bridge. No module is loaded here. The scope belongs to
// one worker load, not cwd, an environment variable, or a URL supplied by an imported module.
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { discoverStudioProject, workflowModuleSource } from "../project/manifest.js";
import type { StudioWorkerTarget } from "./messages.js";
import { refuseHostCodeUnderLayoutH } from "./layout-h.js";

const admission = new AsyncLocalStorage<{ readonly root: string; readonly workspace: string | undefined; readonly entries: ReadonlySet<string> }>();

export class ProjectCoreAdmissionError extends Error {
  override readonly name = "ProjectCoreAdmissionError";
  readonly code = "ERR_OMEGA_MODULE_SCOPE";
  constructor() { super("Studio refused project-core entry admission."); }
}

export function admittedProjectCoreRoot(url: string): string | undefined {
  const scope = admission.getStore();
  return scope?.entries.has(url) === true ? scope.root : undefined;
}

/** The root of the workspace that names the project of the entry `url` as one of its packages, if there is one. */
export function admittedWorkspaceRoot(url: string): string | undefined {
  const scope = admission.getStore();
  return scope?.entries.has(url) === true ? scope.workspace : undefined;
}

export async function withProjectCoreEntries<T>(
  target: StudioWorkerTarget, load: (entries: readonly string[]) => Promise<T>, workspace?: string
): Promise<T> {
  const source = target.kind === "project" ? discoverStudioProject(target.path) : workflowModuleSource(target.modulePath, target.cwd);
  // Layout H: the first discovery of a load, which announceSecrets reaches before the project-core import, refuses host-run project code.
  refuseHostCodeUnderLayoutH(source);
  let root: string;
  const entries = new Set<string>();
  try {
    root = realpathSync.native(source.root);
    for (const entry of source.declarations) {
      if (entry.type === "invalid") continue;
      const file = entry.type === "module" ? entry.modulePath : entry.filePath;
      // Keep the ordinary loader's missing-entry diagnostics; a missing file cannot be admitted.
      if (!existsSync(file)) continue;
      const resolved = realpathSync.native(file);
      const relative = path.relative(root, resolved);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new ProjectCoreAdmissionError();
      }
      // Contained non-files are not bridge entries. Let the ordinary loader report their own errors.
      // Check containment first so an outside directory is still refused, not silently skipped.
      if (!statSync(resolved).isFile()) continue;
      entries.add(pathToFileURL(resolved).href);
    }
  } catch {
    throw new ProjectCoreAdmissionError();
  }
  return admission.run({ root, workspace, entries }, () => load([...entries]));
}
