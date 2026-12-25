/**
 * @module harness-os/sandbox-docker/container-starts
 *
 * Which workspaces surely never had a container. The end of a workspace proves that none is left by listing the containers
 * with its labels, and each list starts the container CLI. A workspace that nobody ran a command in needs no list.
 *
 * A provider notes a workspace here when it has just made it. The note goes away for good when a `run` command line with the
 * workspace's ownership label is built, by the provider or by any other caller of the exported builders. That is before the
 * command is started, so a start that fails or crashes counts as well. Without a note nothing is known, and the containers
 * are listed: after a restart, for a workspace that was adopted, recovered or claimed from a pool, and for another provider.
 *
 * What this rests on: only these builders write the ownership label. Its nonce is 32 random bytes that the provider made for
 * this workspace, so another process can only have it from the handle, and it takes a workspace over by adopting it.
 */

/** Ownership nonce to the provider that made the workspace. No prototype: nothing but the functions below answers. */
const untouched: Record<string, string | undefined> = Object.create(null);

/** The provider `providerId` has just made this workspace under a fresh nonce, so no container can stand on it yet. */
export function noteFreshWorkspace(ownershipNonce: string, providerId: string): void {
  untouched[ownershipNonce] = providerId;
}

/** A container may stand on the workspace from now on, or the workspace is gone. */
export function forgetFreshWorkspace(ownershipNonce: string): void {
  delete untouched[ownershipNonce];
}

/** True only when `providerId` made the workspace in this process and no `run` command line was ever built for it. */
export function surelyWithoutContainer(ownershipNonce: string, providerId: string): boolean {
  return untouched[ownershipNonce] === providerId;
}
