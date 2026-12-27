/** `Symbol.for`: a project's embedder file may load another copy of this package than the server does. */
const KEEPS_VECTORS = Symbol.for("omega.embedder.keeps-vectors");

/** Marks an embedder that keeps its vectors per text, so a host with a vector cache does not hold them a second time. */
export function keepsVectors<T extends object>(embedder: T): T {
  return Object.assign(embedder, { [KEEPS_VECTORS]: true });
}
