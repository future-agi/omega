// The "bridge-data-root" erase participant: deleting a deployment, project, workspace or org removes the bridge data
// root of that scope (the project Store, threads, runs and migration markers). It refuses anything that is not the
// derived root itself and never follows a symlink. Logs counts only, never names or values.
import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { bridgeDataRoot } from "./thread-state.js";

export class BridgeDataRootEraseError extends Error {
  constructor(readonly reason: "not-a-bridge-data-root" | "symlink" | "changed" | "parent-not-real-directory") {
    super(`Refused to erase a bridge data root: ${reason}.`);
    this.name = "BridgeDataRootEraseError";
  }
}

/** The scope to erase for: the project root and environment `bridgeDataRoot` derives the data root from. */
export interface BridgeDataRootScope {
  readonly root: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export interface BridgeDataRootEraseReport {
  /** False when there was nothing to remove (an idempotent repeat). */
  readonly removed: boolean;
  readonly files: number;
  readonly directories: number;
}

function count(directory: string): { files: number; directories: number } {
  let files = 0, directories = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      directories += 1;
      const inner = count(path.join(directory, entry.name));
      files += inner.files;
      directories += inner.directories;
    } else files += 1;
  }
  return { files, directories };
}

/** The parent of the data root (<project>/.omega, or /data) must be a real directory, not a link, and sit exactly where expected. */
function checkParent(parent: string): void {
  const stat = lstatSync(parent, { throwIfNoEntry: false });
  if (stat === undefined) return; // nothing there, so nothing to erase
  if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(parent) !== parent) throw new BridgeDataRootEraseError("parent-not-real-directory");
}

/**
 * Remove the bridge data root of `scope`, derived here by `bridgeDataRoot` (<project>/.omega/bridge, or /data/bridge in a
 * deployed image) and never taken from the caller: a directory that merely happens to be named `bridge` is not erased.
 * The project root is resolved once with realpath (a symlinked component of the project path is followed, consistently),
 * and the parent of the data root (<real root>/.omega, or /data) must be a real directory, never a link: otherwise the
 * `bridge` directory of some other tree would be erased. `stop` runs first so no bridge child still holds a file; it must
 * end the child for this scope. The parent and the root are checked again after `stop` (same device and inode, not a
 * symlink) and once more right before the removal. Idempotent. Throws BridgeDataRootEraseError, touching nothing, otherwise.
 * The deployed root is always BRIDGE_DEPLOYED_DATA_ROOT: a caller-supplied path is refused (own field check, so a cast
 * cannot sneak one in), touching nothing. The test hook below is not exported from the package.
 */
export async function eraseBridgeDataRoot(
  scope: BridgeDataRootScope, options: { readonly stop?: () => Promise<void> } = {}
): Promise<BridgeDataRootEraseReport> {
  if (typeof options === "object" && options !== null && Object.hasOwn(options, "deployedDataRoot")) {
    throw new BridgeDataRootEraseError("not-a-bridge-data-root");
  }
  return eraseDataRoot(scope, options, undefined);
}

/** Test hook (not exported from the package index): stands in for /data/bridge so the deployed parent checks can run under a temp root. */
export async function eraseBridgeDataRootAtForTest(
  scope: BridgeDataRootScope, deployedDataRoot: string, options: { readonly stop?: () => Promise<void> } = {}
): Promise<BridgeDataRootEraseReport> {
  return eraseDataRoot(scope, options, deployedDataRoot);
}

async function eraseDataRoot(
  scope: BridgeDataRootScope, options: { readonly stop?: () => Promise<void> }, deployedDataRoot: string | undefined
): Promise<BridgeDataRootEraseReport> {
  if (typeof scope !== "object" || scope === null || typeof scope.root !== "string"
      || !path.isAbsolute(scope.root) || path.resolve(scope.root) !== scope.root) {
    throw new BridgeDataRootEraseError("not-a-bridge-data-root");
  }
  const derived = bridgeDataRoot(scope.root, scope.environment ?? {});
  const deployed = derived !== path.join(scope.root, ".omega", "bridge");
  const nothing = async (): Promise<BridgeDataRootEraseReport> => { await options.stop?.(); return { removed: false, files: 0, directories: 0 }; };
  let dataRoot: string;
  if (deployed) dataRoot = deployedDataRoot ?? derived;
  else {
    let realRoot: string;
    try { realRoot = realpathSync(scope.root); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return nothing();
      throw error;
    }
    dataRoot = path.join(realRoot, ".omega", "bridge");
  }
  const parent = path.dirname(dataRoot);
  checkParent(parent);
  let stat;
  try { stat = lstatSync(dataRoot); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return nothing();
    throw error;
  }
  if (stat.isSymbolicLink()) throw new BridgeDataRootEraseError("symlink");
  if (!stat.isDirectory()) throw new BridgeDataRootEraseError("not-a-bridge-data-root");
  await options.stop?.();
  const recheck = (): ReturnType<typeof lstatSync> | undefined => {
    checkParent(parent);
    const now = lstatSync(dataRoot, { throwIfNoEntry: false });
    if (now === undefined) return undefined;
    if (now.isSymbolicLink() || !now.isDirectory() || now.dev !== stat.dev || now.ino !== stat.ino) throw new BridgeDataRootEraseError("changed");
    return now;
  };
  if (recheck() === undefined) return { removed: false, files: 0, directories: 0 };
  const { files, directories } = count(dataRoot);
  // Last look before the removal: still the directory that was checked, under the same real parent.
  if (recheck() === undefined) return { removed: false, files: 0, directories: 0 };
  // rmSync unlinks a symlink inside the tree; it never traverses it.
  rmSync(dataRoot, { recursive: true, force: true });
  return { removed: true, files, directories };
}
