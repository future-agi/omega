/**
 * @module harness-os/sandbox-docker/work-folder
 *
 * The folder of the workspace that a command starts in, where it is not there yet. Docker makes it when the container starts, as
 * root: the command cannot write in it, and whoever runs Omega can delete neither the folder nor the workspace. So Omega makes it
 * before, as the user it runs as.
 */
import { readlink, stat } from "node:fs/promises";
import path from "node:path";
import { type Admit, mkdirInside } from "../../confined-file-io.js";
import { containerPathOnHost, MISSING } from "../../docker-container-paths.js";
import { PathReads } from "../../path-lookups.js";

/**
 * Where the folder `workdir` of the container has to be made on the host. Undefined when it is there, and when the container finds it
 * outside the workspace: nothing of the host is made then. `containerRoot`: where the container has the workspace.
 */
export async function missingWorkFolder(
  root: string,
  workdir: string,
  containerRoot: string,
): Promise<string | undefined> {
  const names = path.posix.relative(containerRoot, workdir).split("/");
  if (names[0] === "" || names[0] === "..") return undefined;
  const linkTarget = new PathReads(true).lookup((link) => readlink(link), MISSING);
  const named = path.join(root, ...names);
  const place = await containerPathOnHost(named, root, containerRoot, linkTarget);
  if (place === undefined) return undefined;
  // Of any other failure the runtime tells the caller, as before: it makes no folder below a file, or where it may not look.
  return stat(place).then(
    () => undefined,
    (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? place : undefined),
  );
}

/** Makes `folder`, a place that {@link missingWorkFolder} gave, once `admit` allows it. It follows no link that came in between. */
export async function makeWorkFolder(root: string, folder: string, admit?: Admit): Promise<void> {
  await mkdirInside(root, folder, { strict: true, admit });
}
