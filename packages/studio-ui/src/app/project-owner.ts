// Observed project ownership for this page, not project identity across servers or read authority.
import type { StudioConnection } from "../connection/connection.js";

type ConnectionOwner = Pick<StudioConnection, "api" | "info">;
interface Observation {
  readonly api: ConnectionOwner["api"];
  readonly project: { readonly name: string; readonly source: string } | undefined;
  readonly owner: object;
}
const observations = new WeakMap<object, Observation>();

/**
 * The protocol exposes no globally unique project id. A name/source pair is only retarget evidence
 * INSIDE an existing connection and API instance, never a key for sharing data between connections.
 * entries/loadErrors/found describe mutable inventory, not ownership. Epoch and worker generation
 * are read incarnations and belong in the caller's admission fence, not this display identity.
 *
 * Remember the last observed project while info is absent on the SAME API. This is display custody
 * only: callers must still check the live gate, epoch and current read before acting. Changing API
 * clears that evidence even while info is absent. Each observed retarget gets an opaque incarnation,
 * so returning to an earlier name/source cannot revive the earlier owner's callbacks or memory.
 *
 * This cannot detect an unobserved server/project replacement with identical public evidence on the
 * same API. Solving that requires an explicit server identity contract, not a fabricated client id.
 */
export function projectOwnerFor(connection: ConnectionOwner): object {
  const api = connection.api;
  const project = connection.info?.project;
  const held = observations.get(connection);
  if (held !== undefined && held.api === api && (project === undefined
    || (held.project?.name === project.name && held.project?.source === project.source))) return held.owner;
  const next: Observation = {
    api,
    project: project === undefined ? undefined : { name: project.name, source: project.source },
    owner: {}
  };
  observations.set(connection, next);
  return next.owner;
}
