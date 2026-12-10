// The front of a managed local-docker deployment (front-proxy.ts): a forwarder container that owns the user's port while
// revisions publish ephemeral loopback ports and join the deployment network, where the front reaches each one by its
// container name on the serve port. A same-port redeploy then moves traffic by writing the front's target, generation by
// generation, instead of stopping the old revision before the new one runs.
//
// Write authority is not changed by any of this. A revision writes the run store only once its admission CAS succeeds
// (serve/agent-server-revision.ts, activate): the CAS runs on a store opened with StudioDevStore.openForAdmission, which
// runs no schema setup, and the schema is migrated only after the CAS committed. With revision overlap on, a candidate's
// staged start loads the project's code before admission, but no store, recovery, cron or listener starts until the
// admission is enabled (serve/revision-staging.ts). This code adds no pre-CAS write path of its own: a candidate behind a
// front is activated by the very same control request, in the same order, as a different-port candidate.
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { SERVE_CONTAINER_PORT } from "./dockerfile.js";
import { FRONT_TARGET_PATH, FRONT_UNREADABLE_TARGET, frontCreateArgs, frontRunArgs, retargetFront, seedFrontTarget } from "./front-proxy.js";
import type { FrontObservation, FrontReconcileAction, FrontReconcilePlan } from "./front-reconcile.js";
import { DEFAULT_RESOURCE_PREFIX, labelArgs, labelFilters, LABELS, LocalDeployError, localNames, type LocalDeploymentRecord, type PendingCutover, type SettledFront } from "./local-record.js";
import { controlField } from "./revision-control-client.js";

const ID_FORMAT = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const ROLE_LABEL = "org.omega.deploy.role";
const SEED_ROLE = "front-seed";
/** Prints the front's target file, `{}` when it holds none (a fresh or restarted front), `null` when it cannot be read. */
const READ_TARGET_SCRIPT = `const fs = require("node:fs"); let out = "{}";
try { out = fs.readFileSync(${JSON.stringify(FRONT_TARGET_PATH)}, "utf8"); } catch (error) { if (!error || error.code !== "ENOENT") out = "null"; }
process.stdout.write(out);`;

const validPort = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;

/**
 * The loopback port revision `revision`'s own container publishes, for health, entries and the restore paths. Behind a front it is
 * the revision entry's own `port` (record.port is then the front's, the port the user sees); a front-less record never reads the
 * entry's port, so a stale one left by an earlier front (a keep-data teardown) cannot redirect anything.
 */
export function revisionServePort(record: LocalDeploymentRecord, revision: number | null | undefined): number {
  const userPort = controlField(record, "port") as number;
  if (controlField(record, "front") === undefined) return userPort;
  const revisions = controlField(record, "revisions");
  const item = Array.isArray(revisions) ? revisions.find((entry: unknown) => controlField(entry, "revision") === revision) : undefined;
  const port = controlField(item, "port");
  return validPort(port) ? port : userPort;
}

/** Where the front sends connections for `revision`: its container's name on the deployment network, on the serve port. */
export function frontTargetOf(prefix: string, name: string, revision: number): { readonly host: string; readonly port: number } {
  return { host: localNames(prefix, name).container(revision), port: SERVE_CONTAINER_PORT };
}

/**
 * Create the deployment network, or adopt the existing one. Its ownership labels were already checked by the deploy's namespace
 * preflight (assertLocalNamespaceOwner), which refuses a same-name network that is not this deployment's.
 */
export async function ensureFrontNetwork(docker: DockerRunner, prefix: string, name: string, owner: string): Promise<string> {
  const network = localNames(prefix, name).network;
  const exists = async () => controlField(await docker(["network", "inspect", "--format", "{{.Id}}", network]), "code") === 0;
  if (await exists()) return network;
  const created = await docker(["network", "create", ...labelArgs(prefix, name, { [LABELS.owner]: owner }), network]);
  // A concurrent create that won is adopted the same way.
  if (controlField(created, "code") !== 0 && !await exists()) {
    throw new LocalDeployError(`Docker could not create the deployment network ${network}: ${String(controlField(created, "stderr") ?? "").trim()}`);
  }
  return network;
}

/** The front's state volume, `<prefix>-<name>-front-state`: its target lives there, so it survives a restart or a host reboot. */
export function frontStateVolumeOf(prefix: string, name: string): string {
  return `${localNames(prefix, name).front}-state`;
}

/**
 * Create the front's state volume with the deployment's labels, or adopt it when those labels (owner, managed, prefix, name) are
 * this deployment's; a same-name volume with other labels is refused, never touched. `fresh` (a deployment's first front) empties
 * it first: a volume left by an earlier front (a keep-data teardown keeps volumes) holds that front's generation, which would
 * fence out the new front's generation 1. It holds no user data, only the last target.
 */
export async function ensureFrontStateVolume(docker: DockerRunner, prefix: string, name: string, owner: string, fresh: boolean): Promise<string> {
  const volume = frontStateVolumeOf(prefix, name);
  const owned = async (): Promise<boolean | undefined> => {
    const found = await docker(["volume", "inspect", "--format", '{"createdAt":{{json .CreatedAt}},"labels":{{json .Labels}}}', volume]);
    if (controlField(found, "code") !== 0) return undefined;
    let labels: unknown;
    try { labels = controlField(JSON.parse(String(controlField(found, "stdout"))), "labels"); } catch { labels = undefined; }
    return controlField(labels, LABELS.owner) === owner && controlField(labels, LABELS.managed) === "local-docker" &&
      controlField(labels, LABELS.prefix) === prefix && controlField(labels, LABELS.name) === name;
  };
  const refuse = (): never => { throw new LocalDeployError(`Docker volume ${volume} (the front-state volume) is not owned by this project. Pass a distinct --name or --prefix.`); };
  let state = await owned();
  if (state === false) refuse();
  if (state === true && fresh) {
    if (controlField(await docker(["volume", "rm", volume]), "code") !== 0) throw new LocalDeployError(`Docker could not empty the front-state volume ${volume}; remove it (docker volume rm ${volume}) and deploy again.`);
    state = undefined;
  }
  if (state === undefined) {
    await docker(["volume", "create", ...labelArgs(prefix, name, { [LABELS.owner]: owner }), volume]);
    // Docker's create-if-absent keeps an existing volume's labels: check again, so a volume someone else created in between is refused.
    if (await owned() !== true) refuse();
  }
  return volume;
}

/**
 * Start the front on the user's port: an existing front container (by its recorded id) is started again, otherwise a new one is
 * run from `image` (any revision image of this deployment has the node the forwarder needs). `publish` retries Docker's
 * "port is already allocated" until the previous holder released the port (local-docker.ts whilePortHeld). It serves the target
 * stored on its state volume (a deployment's first front starts from an emptied one, so connections are refused, never
 * misrouted, until the first retarget). Returns the container's exact id.
 */
export async function startFrontContainer(docker: DockerRunner, options: {
  readonly prefix: string; readonly name: string; readonly owner: string; readonly image: string; readonly port: number;
  readonly existingId?: string;
  readonly publish: (attempt: () => Promise<DockerResult>, cleanup: () => Promise<unknown>) => Promise<DockerResult>;
}): Promise<string> {
  const names = localNames(options.prefix, options.name);
  const existing = Object.hasOwn(options, "existingId") ? options.existingId : undefined;
  if (existing !== undefined && /^[0-9a-f]{64}$/.test(existing)) {
    const started = await options.publish(() => docker(["start", existing]), async () => undefined);
    if (controlField(started, "code") === 0) return existing;
    await docker(["rm", "--force", existing]);
  }
  // A front container under the front's name that the record does not name (an earlier attempt started it): started again by
  // its exact id. The namespace preflight (assertLocalNamespaceOwner) already refused a same-name container that is not ours.
  const named = await docker(["container", "inspect", "--format", ID_FORMAT, names.front]);
  if (controlField(named, "code") === 0) {
    let id: unknown, role: unknown;
    try { const parsed: unknown = JSON.parse(String(controlField(named, "stdout"))); id = controlField(parsed, "id"); role = controlField(controlField(parsed, "labels"), ROLE_LABEL); } catch { id = undefined; }
    if (typeof id === "string" && /^[0-9a-f]{64}$/.test(id) && role === "front") {
      const started = await options.publish(() => docker(["start", id as string]), async () => undefined);
      if (controlField(started, "code") === 0) return id;
    }
  }
  // The labelled state volume exists before the run (Docker would otherwise create an unlabelled one); its stored target is kept.
  const stateVolume = await ensureFrontStateVolume(docker, options.prefix, options.name, options.owner, false);
  const args = frontRunArgs({ container: names.front, image: options.image, network: names.network, stateVolume,
    publish: ["--publish", `127.0.0.1:${options.port}:${SERVE_CONTAINER_PORT}`], labels: labelArgs(options.prefix, options.name, { [LABELS.owner]: options.owner }) });
  const result = await options.publish(() => docker(args), () => docker(["rm", "--force", names.front]));
  const id = String(controlField(result, "stdout") ?? "").trim();
  if (controlField(result, "code") !== 0 || !/^[0-9a-f]{64}$/.test(id)) {
    throw new LocalDeployError(`The front of ${options.name} did not start on port ${options.port}: ${String(controlField(result, "stderr") ?? "").trim()}`);
  }
  return id;
}

/**
 * The immutable Id (`sha256:<64 hex>`) of the image `reference` names, read once: a tag can be moved to another image between two
 * commands, so the seed run and the front are both started from this Id, never from the tag. Falls back to `reference` when the
 * daemon gives no Id, which keeps the deploy working as it did before the Id was used.
 */
export async function resolveImageId(docker: DockerRunner, reference: string): Promise<string> {
  const found = await docker(["image", "inspect", "--format", "{{.Id}}", reference]);
  const id = String(controlField(found, "stdout") ?? "").trim();
  return controlField(found, "code") === 0 && /^sha256:[0-9a-f]{64}$/.test(id) ? id : reference;
}

/**
 * `docker rm --force` every container of this deployment with the seed role: four exact `--filter label=<key>=<value>` filters (the
 * role, and this deployment's prefix, name and owner), so no other deployment's container can match. It runs on the deadline and
 * failure path of prepareFirstFront only, when a seed run was not confirmed: the seed's `--rm` removes the container when `docker run`
 * exits, but a run that missed its deadline or failed can leave it behind, still holding the state volume the front is about to
 * mount. Best effort.
 */
export async function removeFrontSeeds(docker: DockerRunner, prefix: string, name: string, owner: string): Promise<void> {
  try {
    const listed = await docker(["container", "ls", "--all", "--no-trunc", "--quiet", "--filter", `label=${ROLE_LABEL}=${SEED_ROLE}`, ...labelFilters(prefix, name), "--filter", `label=${LABELS.owner}=${owner}`]);
    if (controlField(listed, "code") !== 0) return;
    for (const id of String(controlField(listed, "stdout") ?? "").split("\n").map(line => line.trim())) {
      if (/^[0-9a-f]{64}$/.test(id)) await docker(["rm", "--force", id]);
    }
  } catch { /* best effort: the front is still created; a seed container left behind is removed by the next failed seed's cleanup or by teardown (it carries the deployment's labels) */ }
}

/**
 * A deployment's first front, made ready while the old revision still holds the user's port: its state volume gets the first
 * target (`generation`, for `revision`) through a seed run of the front's control script (front-proxy.ts seedFrontTarget), then
 * the front container is created but not started (`docker create` takes no port). Once the old revision has released the port,
 * `docker start` on the returned id is the only step left, and the front serves that target from its first connection.
 * `image` is the front image's Id (resolveImageId), used for both the seed run and the front.
 * Best effort: `seeded` is false when the seed was not confirmed (its containers are removed, removeFrontSeeds; the front then
 * starts empty and is aimed after it starts, as a front without this step is), and `frontId` is undefined when no container was
 * created (the hand-off runs the front then).
 */
export async function prepareFirstFront(docker: DockerRunner, options: {
  readonly prefix: string; readonly name: string; readonly owner: string; readonly image: string; readonly port: number;
  readonly generation: number; readonly revision: number;
}): Promise<{ readonly seeded: boolean; readonly frontId: string | undefined }> {
  const names = localNames(options.prefix, options.name);
  const labels = labelArgs(options.prefix, options.name, { [LABELS.owner]: options.owner });
  const stateVolume = await ensureFrontStateVolume(docker, options.prefix, options.name, options.owner, false);
  const seeded = await seedFrontTarget(docker, { image: options.image, stateVolume, labels },
    { generation: options.generation, ...frontTargetOf(options.prefix, options.name, options.revision) }).then(() => true, () => false);
  if (!seeded) {
    await removeFrontSeeds(docker, options.prefix, options.name, options.owner);
    return { seeded, frontId: undefined };
  }
  const created = await docker(frontCreateArgs({ container: names.front, image: options.image, network: names.network, stateVolume,
    publish: ["--publish", `127.0.0.1:${options.port}:${SERVE_CONTAINER_PORT}`], labels }));
  const id = String(controlField(created, "stdout") ?? "").trim();
  return { seeded, frontId: controlField(created, "code") === 0 && /^[0-9a-f]{64}$/.test(id) ? id : undefined };
}

/**
 * Before a deployment's first front: a container under the front's name with the front role that is not running (a first front
 * an interrupted deploy created and never started) serves nothing, since the old revision holds the user's port; it is removed,
 * so the front-state volume it mounts can be emptied. A running one is left alone.
 */
export async function removeIdleFirstFront(docker: DockerRunner, prefix: string, name: string): Promise<void> {
  const found = await docker(["container", "inspect", "--format", ID_FORMAT, localNames(prefix, name).front]);
  if (controlField(found, "code") !== 0) return;
  let id: unknown, role: unknown;
  try { const parsed: unknown = JSON.parse(String(controlField(found, "stdout"))); id = controlField(parsed, "id"); role = controlField(controlField(parsed, "labels"), ROLE_LABEL); } catch { return; }
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || role !== "front") return;
  const state = await docker(["container", "inspect", "--format", "{{.State.Running}}", id]);
  if (controlField(state, "code") === 0 && String(controlField(state, "stdout") ?? "").trim() === "false") await docker(["rm", "--force", id]);
}

/**
 * The line for a front whose stored target cannot be read: it can neither serve nor take a target until its state is reset, and
 * it names how. After the reset a deploy of the project starts a new front from an empty state volume and aims it again.
 */
export function frontUnreadableLine(prefix: string, name: string, frontId: string): string {
  const volume = frontStateVolumeOf(prefix, name);
  return `The front of ${name} holds a stored target on ${volume} that cannot be read, so it can neither serve nor take a new target. ` +
    `Reset it with: docker rm --force ${frontId} && docker volume rm ${volume}, then run ${finishCutoverCommand(prefix, name)} in this project.`;
}

/** The command that finishes (or retries) this deployment's cutover: the same --name, and its --prefix when it is not the default. */
export function finishCutoverCommand(prefix: string, name: string): string {
  return `omega deploy --local-docker --name ${name}${prefix === DEFAULT_RESOURCE_PREFIX ? "" : ` --prefix ${prefix}`}`;
}

/** Write a target for `revision` at `generation`; resolves only on the front's own confirmation (front-proxy.ts retargetFront). */
export async function aimFront(docker: DockerRunner, frontId: string, prefix: string, name: string, generation: number, revision: number): Promise<void> {
  try { await retargetFront(docker, frontId, { generation, ...frontTargetOf(prefix, name, revision) }); }
  catch (error) {
    if (error instanceof LocalDeployError && error.message === FRONT_UNREADABLE_TARGET) throw new LocalDeployError(frontUnreadableLine(prefix, name, frontId));
    throw error;
  }
}

/**
 * The target the running front holds, read from the front itself; undefined when it holds none. A front that cannot be asked
 * throws a plain refusal; a stored target that cannot be parsed throws the line that names its reset (frontUnreadableLine).
 */
export async function readFrontTarget(docker: DockerRunner, frontId: string, prefix: string, name: string): Promise<{ readonly generation: number; readonly host: string; readonly port: number } | undefined> {
  // Bounded like a retarget (3 s), so a first front's retries, read-backs included, keep the outage bound the help states.
  const result = await docker(["exec", frontId, "node", "-e", READ_TARGET_SCRIPT], { timeoutMs: 3_000 });
  const stdout = controlField(result, "stdout");
  if (controlField(result, "code") !== 0 || typeof stdout !== "string" || stdout.length > 4096) throw new LocalDeployError("The front's target could not be read.");
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { parsed = null; }
  if (parsed === null || typeof parsed !== "object") throw new LocalDeployError(frontUnreadableLine(prefix, name, frontId));
  if (Object.keys(parsed).length === 0) return undefined;
  const generation = controlField(parsed, "generation"), host = controlField(parsed, "host"), port = controlField(parsed, "port");
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 || typeof host !== "string" || !validPort(port)) {
    throw new LocalDeployError(frontUnreadableLine(prefix, name, frontId));
  }
  return { generation, host, port };
}

/** What a probe of Docker found for a pending front cutover, plus the front container's id (undefined when there is none). */
export interface FrontProbe {
  readonly frontId: string | undefined;
  readonly observation: FrontObservation;
}

/**
 * The real observation decideFrontReconcile asks for (front-reconcile.ts), built from Docker: the front (its recorded id, or for a
 * first front the container holding the front's name with the front role), whether it runs, and the target it holds, read from
 * FRONT_TARGET_PATH inside it; whether the candidate and the previous boot run (by their exact ids); and, for a running
 * candidate, `candidateHealthy()` (health and entries on the candidate's own port).
 */
export async function observeFrontCutover(docker: DockerRunner, record: LocalDeploymentRecord, pending: PendingCutover,
  candidateHealthy: () => Promise<boolean>): Promise<FrontProbe> {
  const names = localNames(record.prefix, record.name);
  const running = async (ref: string) => {
    const result = await docker(["container", "inspect", "--format", "{{.State.Running}}", ref]);
    return controlField(result, "code") === 0 && String(controlField(result, "stdout") ?? "").trim() === "true";
  };
  let frontId = controlField(controlField(record, "front"), "containerId") as string | undefined;
  // A recorded front that no longer exists (removed by hand, or replaced by a reset) is looked up by its name instead.
  if (frontId !== undefined && controlField(await docker(["container", "inspect", "--format", "{{.State.Running}}", frontId]), "code") !== 0) frontId = undefined;
  if (frontId === undefined) {
    const found = await docker(["container", "inspect", "--format", ID_FORMAT, names.front]);
    if (controlField(found, "code") === 0) {
      const parsed: unknown = JSON.parse(String(controlField(found, "stdout")));
      const id = controlField(parsed, "id");
      if (typeof id === "string" && /^[0-9a-f]{64}$/.test(id) && controlField(controlField(parsed, "labels"), ROLE_LABEL) === "front") frontId = id;
    }
  }
  const frontRunning = frontId !== undefined && await running(frontId);
  const held = frontRunning ? await readFrontTarget(docker, frontId!, record.prefix, record.name) : undefined;
  const revisionOf = (target: typeof held): number | null => {
    if (target === undefined || target.port !== SERVE_CONTAINER_PORT || !target.host.startsWith(`${names.repository}-r`)) return null;
    const digits = target.host.slice(names.repository.length + 2);
    return /^[1-9]\d*$/.test(digits) && Number.isSafeInteger(Number(digits)) ? Number(digits) : null;
  };
  const candidateRunning = await running(pending.candidateContainerId);
  const oldRunning = await running(pending.previous.containerId);
  return { frontId, observation: {
    frontRunning, frontTargetGeneration: held?.generation ?? null, frontTargetRevision: revisionOf(held),
    candidateRunning, oldRunning, candidateHealthy: candidateRunning && await candidateHealthy().catch(() => false)
  } };
}

/** How each plan action is carried out; the caller binds them to this deployment's containers. */
export interface FrontPlanSteps {
  /** Start (or restart) the front on the user's port; returns its id. */
  startFront(): Promise<string>;
  /** Resolves with the generation the front holds for that revision when a read-back accepted one above `generation`. */
  retarget(frontId: string, generation: number, revision: number): Promise<number | undefined>;
  startOld(): Promise<void>;
  stopOld(): Promise<void>;
  stopCandidate(): Promise<void>;
}

/** The settle-record step that ends a plan. */
export type FrontSettle = Extract<FrontReconcileAction, { readonly action: "settle-record" }>;

/**
 * Run a plan's actions in order, up to its settle-record step, which is returned for the caller to write (it releases the
 * reservation, so it is always last). A plan that is one failure line runs nothing and throws that line. When a retarget was
 * accepted at a higher generation the front already held for the same revision, the settle records that generation, the one the
 * front holds, so the next cutover writes above it.
 */
export async function applyFrontPlan(plan: FrontReconcilePlan, frontId: string | undefined, steps: FrontPlanSteps): Promise<{ frontId: string | undefined; settle: FrontSettle }> {
  if (plan.failure !== undefined) throw new LocalDeployError(plan.failure);
  let id = frontId;
  let held: { readonly revision: number; readonly generation: number } | undefined;
  for (const step of plan.actions) {
    if (step.action === "settle-record") {
      const settle = held !== undefined && held.revision === step.frontRevision && held.generation > step.frontGeneration
        ? { ...step, frontGeneration: held.generation } : step;
      return { frontId: id, settle };
    }
    if (step.action === "start-front") id = await steps.startFront();
    else if (step.action === "retarget-front") {
      if (id === undefined) throw new LocalDeployError("The front cutover plan aims a front that does not exist.");
      const got = await steps.retarget(id, step.generation, step.revision);
      held = { revision: step.revision, generation: typeof got === "number" && got > step.generation ? got : step.generation };
    } else if (step.action === "start-old-revision") await steps.startOld();
    else if (step.action === "stop-old-revision") await steps.stopOld();
    else await steps.stopCandidate();
  }
  throw new LocalDeployError("The front cutover plan has no settle step.");
}

/** The front a settle step leaves on the record: none for generation 0 (a first front that returned to the old revision). */
export function settledFrontOf(settle: FrontSettle, frontId: string | undefined): SettledFront | undefined {
  if (settle.frontGeneration === 0) return undefined;
  if (frontId === undefined) throw new LocalDeployError("The front cutover settles on a front that does not exist.");
  return { containerId: frontId, generation: settle.frontGeneration, targetRevision: settle.frontRevision };
}
