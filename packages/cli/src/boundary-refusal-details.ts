import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** The repository around `folder`: the nearest one at or above it with a `.git` or a workspace's list of packages. */
function repositoryAround(folder: string, paths: path.PlatformPath): string | undefined {
  for (let at = folder; at !== paths.dirname(at) && at !== os.homedir(); at = paths.dirname(at)) {
    if ([".git", "pnpm-workspace.yaml"].some((name) => existsSync(paths.join(at, name)))) return at;
    if (listsWorkspaces(paths.join(at, "package.json"))) return at;
  }
  return undefined;
}

function listsWorkspaces(manifest: string): boolean {
  try {
    return Object.hasOwn(JSON.parse(readFileSync(manifest, "utf8")) as object, "workspaces");
  } catch {
    return false;
  }
}

/** What to do about it: the folder that holds both the project and the refused file, when there is one that is not a whole drive or home. */
function nextStep(refusedFile: string, projectRoot: string): string {
  const paths = /^(?:[A-Za-z]:|\\\\)/.test(projectRoot) ? path.win32 : path.posix;
  let shared = projectRoot;
  for (;;) {
    const relative = paths.relative(shared, refusedFile);
    if (relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)) break;
    const parent = paths.dirname(shared);
    if (parent === shared) break;
    shared = parent;
  }
  const inside = "copy the file, or install its package, into the project folder";
  if (shared === paths.parse(shared).root || shared === os.homedir()) return `  Next: ${inside}.`;
  const repository = repositoryAround(shared, paths);
  return repository !== undefined && repository !== projectRoot
    ? `  Next: put the omega.studio.json in the repository's root folder (${repository}), name your module there by its path from that folder, and run omega dev there; or ${inside}.`
    : `  Next: run omega dev in the folder that holds both (${shared}) and name your module with --workflow, or ${inside}.`;
}

/**
 * The local paths a Studio boundary refusal names, as lines for the terminal. The refusal carries them in its
 * `details` (a refused file and the admitted directories), never in its message: the message is what crash
 * telemetry reads, and telemetry carries no local paths. A Studio database another process holds is named the same way.
 * Anything else returns "".
 */
export function boundaryRefusalDetailLines(error: unknown): string {
  if (error === null || typeof error !== "object") return "";
  const details: unknown = Object.getOwnPropertyDescriptor(error, "details")?.value;
  if (details === null || typeof details !== "object") return "";
  const field = (name: string): string | undefined => {
    const value: unknown = Object.getOwnPropertyDescriptor(details, name)?.value;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const lockedFile = field("lockedFile");
  if (lockedFile !== undefined) return `  Locked file: ${lockedFile}\n`;
  const refusedFile = field("refusedFile");
  if (refusedFile === undefined) return "";
  const lines: string[] = [`  Refused file: ${refusedFile}`];
  const projectRoot = field("projectRoot");
  lines.push(
    projectRoot === undefined
      ? "  Admitted project root: none yet (the project had not loaded)"
      : `  Admitted project root: ${projectRoot}`,
  );
  const runtimeDir = field("installedRuntimeDir");
  if (runtimeDir !== undefined) lines.push(`  Installed Omega runtime directory: ${runtimeDir}`);
  if (projectRoot !== undefined) lines.push(nextStep(refusedFile, projectRoot));
  return `${lines.join("\n")}\n`;
}
