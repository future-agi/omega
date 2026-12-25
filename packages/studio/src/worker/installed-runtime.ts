// Where the worker's code may come from (ledger L01, RN03-2): one concern. The installed Omega runtime is the package
// that holds the module doing the launch, taken from that module's REAL path (in the installed CLI bundle it sits
// beside omega.mjs and studio-worker.mjs, bundle.mjs), never from the project, the current directory or a node_modules
// lookup. A marked checkout-staged image admits only its validated dependency directory, not its enclosing CLI/app tree.
// The project root comes from the target the host names. Both are canonical real paths, and they are the only
// two roots the bootstrap packet admits, beside what a workspace holds for its packages (project/workspace-root.ts); a project root with no real path is left out, never admitted as a raw path. A
// missing worker entry, one whose real path leaves the package, or a location that vanishes while it is resolved, is
// refused, typed.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownPackage } from "../module-scope.js";
import { StudioLaunchRefusal, type StartupStage } from "./launch-policy.js";
import type { StudioWorkerTarget } from "./messages.js";

/**
 * installed-bundle: the CLI bundle's studio-worker.mjs; the package directory is the runtime root.
 * workspace-build / package-file: the workspace build (dist/worker/worker-main.js) or another file of the studio package
 * (test fixtures). The workspace's own packages are one runtime there, so its root is the runtime root when present.
 */
export type StudioRuntimeProfileId = "installed-bundle" | "workspace-build" | "package-file";

export interface InstalledRuntime {
  /** Real path of the Omega module performing the launch (inside the installed CLI package when installed). */
  readonly cliRealpath: string;
  readonly installedRuntimeRoot: string;
  /** Real path of the worker entry that will be forked. */
  readonly bootstrapRealpath: string;
  readonly runtimeProfileId: StudioRuntimeProfileId;
}

/**
 * The spelling the worker's own checks compare with (worker-main.ts canonicalDirectory). On Windows only the native call
 * restores the drive letter's case, a short (8.3) name and the folder behind a `subst` drive.
 */
function canonicalPath(file: string): string {
  return realpathSync.native(file);
}

/** Segment containment, never a string prefix: /a/omega-x is not inside /a/omega. */
export function withinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function refused(stage: StartupStage, explanation: string): StudioLaunchRefusal {
  return new StudioLaunchRefusal("INSTALLED_RUNTIME_LOCATION_REFUSED", stage, "installed-runtime", "worker entry", explanation);
}

function workspaceRoot(packageRoot: string, stage: StartupStage): string | undefined {
  const packages = path.dirname(packageRoot);
  const root = path.dirname(packages);
  if (path.basename(packages) !== "packages" || !existsSync(path.join(root, "pnpm-workspace.yaml"))) return undefined;
  try {
    return canonicalPath(root);
  } catch {
    throw refused(stage, "Omega's own workspace could not be found from its real path; rebuild omega.");
  }
}

/** Only the staged CLI's dependency tree, anchored by the real studio package and its exact top-level link. */
function stagedDependencyRoot(packageRoot: string): string | undefined {
  try {
    const record = (file: string): Record<string, unknown> | undefined => {
      if (realpathSync(file) !== file) return undefined;
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    };
    if (record(path.join(packageRoot, "package.json"))?.["name"] !== "@omega/studio") return undefined;
    let directory = path.dirname(packageRoot);
    for (let hop = 0; hop < 8; hop += 1) {
      if (path.basename(directory) === "node_modules") {
        const cliRoot = path.dirname(directory);
        const markerFile = path.join(cliRoot, "omega-runtime-image.json");
        if (existsSync(markerFile)) {
          const manifest = record(path.join(cliRoot, "package.json"));
          const marker = record(markerFile);
          const cli = marker?.["cli"];
          const identity = cli !== null && typeof cli === "object" && !Array.isArray(cli) ? cli as Record<string, unknown> : undefined;
          const version = manifest?.["version"];
          if (realpathSync(cliRoot) !== cliRoot || realpathSync(directory) !== directory ||
              manifest?.["name"] !== "@omega/cli" || typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ||
              marker?.["schemaVersion"] !== 1 || marker?.["kind"] !== "omega-runtime-image" || marker?.["source"] !== "checkout" ||
              identity?.["name"] !== manifest["name"] || identity?.["version"] !== version ||
              !withinRoot(directory, packageRoot) || realpathSync(path.join(directory, "@omega", "studio")) !== packageRoot) return undefined;
          return directory;
        }
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  } catch {
    // Missing, malformed or escaping metadata/links never grant a wider runtime root.
  }
  return undefined;
}

/** The installed runtime for `entry`, anchored at the launching module (pass `import.meta.url`). */
export function resolveInstalledRuntime(anchor: string | URL, entry: string, stage: StartupStage = "fork"): InstalledRuntime {
  let cliRealpath: string;
  let packageRoot: string;
  try {
    cliRealpath = canonicalPath(fileURLToPath(anchor));
    packageRoot = canonicalPath(ownPackage(anchor).root);
  } catch {
    throw refused(stage, "Omega's own installed package could not be found from its real path; reinstall omega.");
  }
  let bootstrapRealpath: string;
  try {
    bootstrapRealpath = canonicalPath(entry);
  } catch {
    throw refused(stage, "The worker entry is missing from omega's installed package; reinstall omega.");
  }
  const outside = "The worker entry resolves outside omega's installed package (a link leaves it); reinstall omega.";
  if (!withinRoot(packageRoot, bootstrapRealpath)) throw refused(stage, outside);
  let isFile: boolean;
  try {
    isFile = statSync(bootstrapRealpath).isFile();
  } catch {
    throw refused(stage, "The worker entry is missing from omega's installed package; reinstall omega.");
  }
  if (!isFile) throw refused(stage, outside);
  const base = path.basename(bootstrapRealpath);
  const runtimeProfileId: StudioRuntimeProfileId = base === "studio-worker.mjs" ? "installed-bundle" : base === "worker-main.js" ? "workspace-build" : "package-file";
  const installedRuntimeRoot = runtimeProfileId === "installed-bundle" ? packageRoot :
    workspaceRoot(packageRoot, stage) ?? stagedDependencyRoot(packageRoot) ?? packageRoot;
  return Object.freeze({ cliRealpath, installedRuntimeRoot, bootstrapRealpath, runtimeProfileId });
}

/**
 * The project root the host names, as dev-start.ts:91-95 derives it: a project path (or its manifest file's directory),
 * or a --workflow module's working directory, as its canonical real path. undefined when it has no real path (missing or
 * unreadable): the packet then admits no project root, never the raw name, and the worker's load fails as a load error.
 */
export function studioProjectRoot(target: StudioWorkerTarget): string | undefined {
  const named = target.kind === "project" ? target.path : target.cwd;
  try {
    const real = canonicalPath(path.resolve(named));
    return target.kind === "project" && statSync(real).isFile() ? path.dirname(real) : real;
  } catch {
    return undefined;
  }
}
