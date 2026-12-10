// Whether a local deployment's record is this machine's own. The record lives in the project (`.omega/deploy/local/<name>/`), so a
// repository cloned with a planted one carries a record this machine never wrote. Anything that would act on the NAMES in a record
// (read them from the environment, print them in a command the user may paste) first asks here. The proof is Docker's, not the
// record's: the live revision's container and its image both exist on this host and carry this deployment's labels and this
// project's owner label (the sha256 of the project's real path, which a clone in another directory cannot share).
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { spawnDocker, type DockerRunner } from "./docker-runner.js";
import { controlField } from "./revision-control-client.js";
import { LABELS, readLocalRecord, recordRelease, type LocalDeploymentRecord } from "./local-record.js";
import { releaseCommandSha256 } from "./local-docker-buildlog.js";
import { revisionSecretsProven } from "./local-revision-mac.js";

const IMAGE_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const CONTAINER_IDENTITY = '{"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}}}';

/**
 * What a proof below is asked about: the deployment, and optionally the record its caller already read (`record`, undefined when that
 * read found no deployment). The record lives in the project directory, so it can change between two reads: a caller that takes a
 * release command or an environment from its own read and then asks a proof that reads the file again would vouch for a record it never
 * used. Handed one, a proof judges THAT record and never reads the file; without one, it reads the file once and judges that read.
 */
export type LocalProofOptions = { readonly projectRoot: string; readonly name: string; readonly docker?: DockerRunner; readonly record?: LocalDeploymentRecord | undefined; readonly parkedContainerId?: string;
  /** A plain redeploy in place of a live container removed by hand (localDeploymentOwnedHere): the image proves the live revision then. */
  readonly missingLiveContainer?: boolean };

/** The record a proof judges: the caller's own read when it handed one over (an own field, so a prototype cannot supply it), else one read now. */
function recordOf(options: LocalProofOptions): LocalDeploymentRecord | undefined {
  return Object.hasOwn(options, "record") ? options.record : readLocalRecord(options.projectRoot, options.name);
}

/** The labels of one container or image (`kind`), or undefined when Docker does not have it or answers anything but a label map. */
async function inspected(docker: DockerRunner, kind: "container" | "image", reference: string): Promise<{ readonly labels: Record<string, unknown>; readonly image: unknown; readonly id: string } | undefined> {
  const result = await docker([kind, "inspect", "--format", kind === "image" ? IMAGE_IDENTITY : CONTAINER_IDENTITY, reference]);
  if (result.code !== 0) return undefined;
  try {
    const found: unknown = JSON.parse(result.stdout), labels = controlField(found, "labels");
    // The id must be Docker's (so a reference that matched something else, or nothing, proves nothing).
    const id = controlField(found, "id");
    if (typeof id !== "string" || !(kind === "image" ? /^sha256:[0-9a-f]{64}$/ : /^[0-9a-f]{64}$/).test(id)) return undefined;
    return labels !== null && typeof labels === "object" && !Array.isArray(labels) ? { labels: labels as Record<string, unknown>, image: controlField(found, "image"), id } : undefined;
  } catch { return undefined; }
}

/**
 * True only when this Docker host holds the deployment's live revision as this project's own: its container exists and its labels
 * name this deployment (managed, prefix, name) and this project's owner hash, and the image it was made from exists with the same
 * labels and owner. A missing record, no live revision, a missing or foreign container or image, a Docker that cannot answer, and a
 * record that cannot be read all give false: the caller then treats the record's names as unproven. Read-only: two inspections.
 *
 * `parkedContainerId` is for a live managed boot that a same-port rollback PARKED (renamed <container>-retired-<first 8 hex of its id>)
 * and that died before it was restored: its recorded name no longer exists, so the container is inspected by that full 64-hex id
 * instead, and only when it is the id the record's managed authority holds (record.managed.containerId) and Docker answers with that
 * same id. A short or differing id, or a parked name holding another container, proves nothing. Every other check is the same: the
 * container's labels (managed, prefix, name, owner, revision) and the image it was made from.
 *
 * `missingLiveContainer` is for a plain redeploy in place of a live container removed by hand: when Docker answers "No such container"
 * for the recorded name, the record's managed id and that id's parked name (liveBootAbsent), the live revision's image proves it alone.
 * That image must carry this deployment's labels, this project's owner label, the live revision and the recorded bundle. Any container
 * held under one of those references, or a daemon error, keeps the container proof above.
 */
export async function localDeploymentOwnedHere(options: LocalProofOptions): Promise<boolean> {
  try {
    const record = recordOf(options);
    if (record === undefined || record.current === null || typeof record.prefix !== "string") return false;
    const revision = record.revisions.find((item) => item.revision === record.current);
    if (revision === undefined || typeof revision.container !== "string" || typeof revision.image !== "string" || revision.container === "" || revision.image === "") return false;
    const owner = createHash("sha256").update(realpathSync(options.projectRoot)).digest("hex");
    const docker = options.docker ?? spawnDocker();
    const ours = (labels: Record<string, unknown>): boolean => labels[LABELS.owner] === owner && labels[LABELS.prefix] === record.prefix && labels[LABELS.name] === options.name;
    const parked = options.parkedContainerId;
    if (parked !== undefined && (!/^[0-9a-f]{64}$/.test(parked) || record.managed?.containerId !== parked)) return false;
    const container = await inspected(docker, "container", parked ?? revision.container);
    // A plain redeploy in place of a live boot removed by hand: Docker says it holds no container under any reference the live boot can
    // have, so the live revision's image alone is judged, with this deployment's labels, this project's owner, its revision and bundle.
    if (container === undefined && parked === undefined && options.missingLiveContainer === true) {
      if (!await liveBootAbsent(docker, record, revision.container)) return false;
      const image = await inspected(docker, "image", revision.image);
      const bundle = controlField(revision, "bundleSha256");
      return image !== undefined && ours(image.labels) && image.labels[LABELS.revision] === String(record.current) &&
        (bundle === undefined || (typeof bundle === "string" && image.labels[LABELS.bundle] === bundle));
    }
    if (parked !== undefined && container?.id !== parked) return false;
    // The container is the LIVE revision's own (its revision label), not another container of the deployment (a parked revision, the front);
    // and it runs the image checked next, so the two proofs are about the same revision.
    if (container === undefined || !ours(container.labels) || container.labels[LABELS.managed] !== "local-docker" ||
      container.labels[LABELS.revision] !== String(record.current)) return false;
    const image = await inspected(docker, "image", revision.image);
    return image !== undefined && ours(image.labels) && container.image === image.id;
  } catch { return false; }
}

/** Docker's answer for a container it does not hold ("No such container", or "No such object" from an older engine). */
const NO_SUCH_CONTAINER = /no such (?:container|object)/iu;

/**
 * Whether Docker holds no container under any reference the live boot can have: the record's managed id (a full id; a record with no
 * managed authority is not absent), its recorded container name, and the name a same-port rollback parks it under (<container>-retired-<8 hex>).
 * Each must be answered "No such container"; a daemon error, a short id or any held reference is not an absent boot.
 */
async function liveBootAbsent(docker: DockerRunner, record: LocalDeploymentRecord, container: string): Promise<boolean> {
  // A record with no managed authority holds no id, so a boot an interrupted rotation parked could not be looked up: not absent.
  const managed = controlField(record, "managed"), id: unknown = managed === undefined ? undefined : controlField(managed, "containerId");
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/u.test(id) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(container)) return false;
  const references = [id, container, `${container}-retired-${id.slice(0, 8)}`];
  for (const reference of references) {
    const answer = await docker(["container", "inspect", "--format", "{{.Id}}", reference]);
    if (answer.code === 0 || !NO_SUCH_CONTAINER.test(answer.stderr)) return false;
  }
  return true;
}

/**
 * Whether the secret NAMES revision `revision` of the deployment records may be acted on (read from the environment, printed in a
 * command): the live revision is this host's own (localDeploymentOwnedHere) AND that revision's entry carries a secretsMac this user's
 * key verifies (revisionSecretsProven). The Docker proof alone is not enough: its inputs are predictable from the repository, and it
 * covers only the live revision, while a record can carry other revisions (or edit the live one's names) that this machine never wrote.
 * `parkedContainerId` proves a parked live boot by its full id (localDeploymentOwnedHere).
 */
export async function revisionNamesProvenHere(options: LocalProofOptions & { readonly revision: number }): Promise<boolean> {
  try {
    const record = recordOf(options);
    const entry = record?.revisions.find((item) => item.revision === options.revision);
    if (entry === undefined || !revisionSecretsProven({ projectRoot: options.projectRoot, name: options.name, revision: entry })) return false;
    // The Docker half judges the same read as the MAC half: a record swapped in between would otherwise pair one record's signed entry
    // with another record's live container.
    return await localDeploymentOwnedHere({ ...options, record });
  } catch { return false; }
}

/**
 * Whether the release command the record holds may run again: the live revision is proven (revisionNamesProvenHere: its MAC verifies over
 * its names, settings and the release command the record held when it was written, and Docker holds it as this project's) AND that
 * command is the one the record holds now. False when no revision is live, or for any record that cannot be read. A caller that shows the
 * command hands over the record it took the command from (`record`), so the command shown and the command proven are one read.
 */
export async function recordedReleaseProvenHere(options: LocalProofOptions): Promise<boolean> {
  try {
    const record = recordOf(options), recorded = recordRelease(record);
    if (record === undefined || recorded === undefined || record.current === null) return false;
    const live = record.revisions.find((item) => item.revision === record.current);
    const descriptor = live === undefined ? undefined : Object.getOwnPropertyDescriptor(live, "releaseCommandSha256");
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || descriptor.value !== releaseCommandSha256(recorded.command)) return false;
    return await revisionNamesProvenHere({ ...options, record, revision: record.current });
  } catch { return false; }
}
