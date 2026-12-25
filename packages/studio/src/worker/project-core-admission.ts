// The admission of one worker load: which entry files may reach the project's own core. It is apart from
// project-core-entry-scope.ts, which decides the entries by reading the project, so that module-scope.ts can ask
// for the admission without loading the manifest readers, the adapters and @omega/core with them.

import { AsyncLocalStorage } from "node:async_hooks";

interface ProjectCoreAdmission {
  readonly root: string;
  readonly entries: ReadonlySet<string>;
}

const admission = new AsyncLocalStorage<ProjectCoreAdmission>();
let claimed = false;

/** The project root `url` was admitted for in the running load; undefined outside a load and for any other file. */
export function admittedProjectCoreRoot(url: string): string | undefined {
  const scope = admission.getStore();
  return scope?.entries.has(url) === true ? scope.root : undefined;
}

/**
 * The only way to admit entries, handed out once: project-core-entry-scope.ts takes it as it loads, which in the worker
 * is before any project code. A later caller is refused, so no other module can admit a file.
 */
export function claimProjectCoreAdmission(): <T>(
  scope: ProjectCoreAdmission,
  load: () => Promise<T>,
) => Promise<T> {
  if (claimed) throw new Error("The project-core admission is already claimed.");
  claimed = true;
  return (scope, load) => admission.run(scope, load);
}
