import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCommandMachineDriver,
  createMachineExecSandboxProvider,
  createMachineJsonlStore,
  createWarmMachinePool,
  MachineError,
  type MachineDriver,
  type MachineRecord,
  type SandboxProvider,
  type SandboxWorkspace
} from "@omega/core";

import { spawnCommandRunner, spawnStreamRunner, type StreamRunner } from "./command-runner.js";
import { INSTALLED_PROGRAMS_SCRIPT } from "./app-start.js";
import { DEFAULT_COMPUTER_USE_APPS, type ComputerPerformOptions, type ComputerViewerEndpoint } from "./desktop.js";
import { checkHostEnvName } from "./host-env.js";
import { openVncViewer, type VncViewerHost } from "./vnc-tunnel.js";
import { ownOption } from "./own-options.js";
import { createPersistentExec } from "./machine-exec-helper.js";
import { INPUT_AND_CAPTURE, attachPersonControl, inputReleasesOf, inputUnknownOf, SandboxComputerDesktop, type SandboxExec, type SandboxStream } from "./sandbox-desktop.js";
import { ComputerDesktopError, PERSON_IN_CONTROL_MESSAGE } from "./desktop-error.js";
import { PersonControl } from "./xdotool-input.js";
import { sandboxExecFromProvider } from "./sandbox-provider-exec.js";

/** The desktop a {@link createMachineDesktop} caller drives: the parts of {@link SandboxComputerDesktop} the helper itself uses. */
export interface MachineDesktopHandle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateMachineDesktopOptions<D extends MachineDesktopHandle = SandboxComputerDesktop> {
  /** The desktop image. Build it first: `sh docker/computer-use/build.sh omega-computer-use:local`. @default "omega-computer-use:local" */
  readonly image?: string;
  /** The non-root user the machine runs as, `UID[:GID]`. Root, an empty value and the spellings of uid 0 (`0`, `00`, `0:0`) are refused; a named user that resolves to uid 0 inside the image is not caught, so name a numeric uid. @default "1000:1000" */
  readonly user?: string;
  /** How many times to look for the display before giving up: a positive integer. @default 100 */
  readonly readyAttempts?: number;
  /** How long each look waits for the display, in milliseconds: a finite number of at least 1. The wait runs inside the machine and ends the moment the display is ready. @default 100 */
  readonly pollMs?: number;
  /** Advanced: the machine driver. @default Core's Docker provisioner, keeping the image command, as `user`. */
  readonly driver?: MachineDriver;
  /** Advanced: the provider over the claimed machine. @default Core's machine-exec provider. */
  readonly createProvider?: (machine: MachineRecord) => SandboxProvider;
  /** Advanced: the desktop over the machine's exec. @default a {@link SandboxComputerDesktop}, with pushed `frames` when `createProvider` is not set. */
  readonly createDesktop?: (exec: SandboxExec) => D;
  /** Advanced: starts the host process of a frame capture. @default a `child_process.spawn` of `docker exec` */
  readonly streamRunner?: StreamRunner;
  /** Advanced: the Docker CLI that runs the machine provider's commands, the frame capture and the viewer. @default "docker" */
  readonly dockerBinary?: string;
}

// A successful claim through Core's machine-exec provider always has a container reference,
// so its built-in desktop installs both the stream and the controlled viewer.
type BuiltInDesktop = SandboxComputerDesktop & Required<Pick<SandboxComputerDesktop, "frames" | "openViewer" | "waitForControl">>;

/** A started desktop and the one call that releases everything behind it. */
export interface MachineDesktop<D extends MachineDesktopHandle = SandboxComputerDesktop> {
  readonly desktop: D;
  /** The ownership label on the machine container (`omega.machine.nonce`), for a leftover check. */
  readonly nonce: string;
  /**
   * Stops the desktop, removes its workspace and terminates the machine, then says how it went: `{ closed: true, removed }` when every
   * step succeeded, `{ closed: false, removed }` when a step other than the machine's release failed (`removed` says which steps
   * did; list the leftovers by `nonce`). When the
   * machine itself could not be terminated it rejects with a {@link ComputerDesktopError} whose `reason` is `machine_not_released`,
   * whose `nonce` names the container and whose `cleanupErrors` hold the failures; the machine store stays on disk so a later reap can
   * find the container. Safe to call again: it returns the same answer.
   */
  close(): Promise<MachineDesktopClosed>;
}

/** The answer of {@link MachineDesktop.close}. */
export interface MachineDesktopClosed {
  /** True when the desktop, its workspace and the machine are all gone. */
  readonly closed: boolean;
  /** Which steps succeeded. A failed step is `false`, so a `closed: false` answer says what is left. */
  readonly removed: { readonly desktop: boolean; readonly workspace: boolean; readonly machine: boolean };
  /** The machine container's short name (`omega-machine-<nonce>`), present when the machine was removed and its name follows from the `nonce`: the default Docker driver. */
  readonly machine?: string;
}

/** The pause after a look that returned in under 10 ms, in milliseconds. */
const MIN_LOOK_GAP_MS = 10;
/** What the entrypoint's display and window-manager logs hold; read once when the display did not come up. */
const MACHINE_LOGS = "tail -c 2000 /tmp/xvfb.log /tmp/jwm.log 2>&1";
/** The most of the cleaned log text kept in the cause; the same cap as the tail above. */
const MACHINE_LOG_CAP = 2000;
const DISPLAY_READY_FILE = "/tmp/omega-desktop-ready";
const DISPLAY = ":99";
/** The programs of the default apps, looked up along with the wait for the display. */
const DEFAULT_PROGRAMS = Object.values(DEFAULT_COMPUTER_USE_APPS).map((argv) => argv[0]!);

/**
 * One look for the display, run inside the machine: waits up to `$2` milliseconds, in steps of 10, for the ready file `$1`
 * and for the display to answer, then prints the display geometry (`WIDTH HEIGHT`, as the desktop's start asks for it) and, for the
 * programs in the rest of the arguments, what the desktop's look for them prints, and exits 0. Exits 1 when the wait ran out.
 */
const WAIT_FOR_DISPLAY = [
  "n=$(( ($2 + 9) / 10 ))",
  "while :; do",
  `  if [ -e "$1" ] && g=$(xdotool getdisplaygeometry 2>/dev/null); then printf '%s\\n' "$g"; shift 2; ${INSTALLED_PROGRAMS_SCRIPT}; exit 0; fi`,
  "  [ \"$n\" -gt 0 ] || exit 1",
  "  n=$((n - 1)); sleep 0.01",
  "done"
].join("\n");

/** The one place a capture's frame goes: the path a `scrot` command writes and the `cat` that follows it reads. */
function capturePath(command: string, args: readonly string[]): string | undefined {
  if (command !== "scrot") return undefined;
  const path = args[args.length - 1];
  return path !== undefined && path.startsWith("/") ? path : undefined;
}

/** The commands the persistent helper may run: an xdotool input (not an app start, which leaves a process behind) and the two capture scripts. */
function helperEligible(command: string, args: readonly string[]): boolean {
  if (command === "xdotool") return args[0] !== "exec";
  return command === "sh" && args[0] === "-c" && (args[1] === CAPTURE_AND_READ || args[1] === INPUT_AND_CAPTURE);
}

/** Runs the capture, then prints the file it wrote: `$1` is the file, the rest are `scrot`'s arguments. */
const CAPTURE_AND_READ = 'p=$1; shift; scrot "$@" && cat -- "$p"';

/**
 * What the desktop's commands run through. Three of its questions are answered without a machine command of their own:
 * the first display geometry and the first look for the default apps' programs, which the wait for the display already read, and the frame of a capture, which the capture
 * command itself prints once it has written the file (the desktop's `scrot` is always followed by a `cat` of the file it wrote). Each
 * answer is used once, the geometry and the frame only for the very next command; anything else, and anything that fails, goes to the machine as asked.
 */
function withKnownAnswers(exec: SandboxExec, geometry: string | undefined, programs: string | undefined): SandboxExec {
  let programsAnswer = programs;
  let geometryAnswer = geometry === undefined ? undefined : new TextEncoder().encode(geometry);
  let frame: { readonly path: string; readonly bytes: Uint8Array } | undefined;
  return async (command, args, options) => {
    const answer = geometryAnswer;
    const held = frame;
    geometryAnswer = undefined;
    frame = undefined;
    if (answer !== undefined && command === "xdotool" && args.length === 1 && args[0] === "getdisplaygeometry" && options?.env?.DISPLAY === DISPLAY) {
      return { exitCode: 0, stdout: answer, stderr: "" };
    }
    if (held !== undefined && command === "cat" && args.length === 2 && args[0] === "--" && args[1] === held.path) {
      return { exitCode: 0, stdout: held.bytes, stderr: "" };
    }
    if (programsAnswer !== undefined && command === "sh" && args[1] === INSTALLED_PROGRAMS_SCRIPT) {
      const known = programsAnswer;
      programsAnswer = undefined; // a later look asks again: a program may have been installed since
      if (args.slice(3).join("\n") === DEFAULT_PROGRAMS.join("\n")) return { exitCode: 0, stdout: new TextEncoder().encode(known), stderr: "" };
    }
    const path = capturePath(command, args);
    if (path === undefined) return exec(command, args, options);
    const result = await exec("sh", ["-c", CAPTURE_AND_READ, "omega-desktop-capture", path, ...args], options);
    if (result.exitCode !== 0) return result;
    frame = { path, bytes: result.stdout };
    return { exitCode: 0, stdout: new Uint8Array(), stderr: result.stderr };
  };
}

/** A container id or name as Docker mints and accepts it; it never starts with a dash, so it cannot read as an option. */
const CONTAINER_REF = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
/** Whether `name` is a variable name: a letter or underscore, then letters, digits and underscores. */
function isEnvName(name: string): boolean {
  if (name.length === 0) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (!letter && !(index > 0 && code >= 48 && code <= 57)) return false;
  }
  return true;
}

/** Options for {@link machineExecStream}. */
export interface MachineExecStreamOptions {
  /** Docker CLI binary. @default "docker" */
  readonly dockerBinary?: string;
  /** Starts the host process. @default a `child_process.spawn` with no shell */
  readonly streamRunner?: StreamRunner;
}

/**
 * The streaming exec of the machine-exec path: one `docker exec -i` into the machine container, with the command's stdout read as it
 * arrives. The container is the one Core's machine-exec provider runs every command in, and the command runs as the container's own
 * user, as the provider's commands do. Killing the process stops the host's `docker exec`, not the command inside the container.
 */
export function machineExecStream(containerRef: string, options: MachineExecStreamOptions = {}): SandboxStream {
  if (typeof containerRef !== "string" || !CONTAINER_REF.test(containerRef)) throw new Error("the machine's container reference is not a container id or name");
  const docker = ownOption(options, "dockerBinary") ?? "docker";
  const run = ownOption(options, "streamRunner") ?? spawnStreamRunner;
  return (command, args, streamOptions) => {
    const env = Object.entries(streamOptions?.env ?? {});
    for (const [name] of env) {
      if (!isEnvName(name)) throw new Error("the environment name is not a valid variable name");
      checkHostEnvName(name);
    }
    // `--env NAME` alone: docker reads the value from its own environment, so it never appears in the host's process list.
    return run([docker, "exec", "-i", ...env.flatMap(([name]) => ["--env", name]), containerRef, command, ...args], env.length === 0 ? undefined : { env: Object.fromEntries(env) });
  };
}

/**
 * What {@link openVncViewer} needs from a machine desktop: the machine container's own `docker exec`, as the machine-exec provider runs its commands. The
 * viewer's x11vnc listens on that container's loopback and is reached through the same container, so the machine publishes no port.
 */
export function machineViewerHost(containerRef: string, options: { readonly dockerBinary?: string; readonly onControl?: NonNullable<VncViewerHost["onControl"]>; readonly onPersonInput?: NonNullable<VncViewerHost["onPersonInput"]> } = {}): VncViewerHost {
  if (typeof containerRef !== "string" || !CONTAINER_REF.test(containerRef)) throw new Error("the machine's container reference is not a container id or name");
  const docker = ownOption(options, "dockerBinary") ?? "docker";
  const onControl = ownOption(options, "onControl");
  const onPersonInput = ownOption(options, "onPersonInput");
  return {
    docker,
    container: containerRef,
    ...(onControl === undefined ? {} : { onControl }),
    ...(onPersonInput === undefined ? {} : { onPersonInput }),
    async exec(argv, execOptions) {
      const flags = [...(execOptions?.detach === true ? ["--detach"] : []), ...(execOptions?.input !== undefined ? ["--interactive"] : [])];
      const result = await spawnCommandRunner([docker, "exec", ...flags, containerRef, ...argv], { timeoutMs: 20_000, ...(execOptions?.input === undefined ? {} : { input: execOptions.input }) });
      if (result.code !== 0 && execOptions?.allowFailure !== true) throw new Error("a command in the machine container failed");
      return result;
    }
  };
}

/**
 * Refuses the agent's input while the person has the desktop in the viewer: `perform` and `performAndCapture` throw a {@link ComputerDesktopError}
 * with reason `person_in_control` while the person is in control, before any input runs, so a refused action sends nothing and does not
 * block later input. They work again once the person hands back. Screenshots, zooms and frames are not input and are not refused.
 * Given a {@link PersonControl}, Take over also aborts the input already admitted, running or waiting its turn: it rejects with
 * `person_in_control` once the keys and buttons it pressed are released (a long `type` stops between two of its pieces); one whose
 * every command already ran resolves.
 */
export function guardInputWhilePersonInControl(desktop: SandboxComputerDesktop, control: (() => boolean) | PersonControl): void {
  if (typeof control !== "function") attachPersonControl(desktop, control);
  const perform = desktop.perform.bind(desktop);
  const performAndCapture = desktop.performAndCapture.bind(desktop);
  type Options = ComputerPerformOptions | undefined;
  const guarded = <T>(options: Options, body: (options: Options) => Promise<T>): Promise<T> => {
    if (typeof control === "function") {
      if (control()) throw new ComputerDesktopError("person_in_control", PERSON_IN_CONTROL_MESSAGE);
      return body(options);
    }
    return control.run(options?.signal, (signal) => body({ ...options, signal }));
  };
  const fixed = (value: unknown) => ({ value, writable: false, enumerable: false, configurable: false });
  Object.defineProperties(desktop, {
    perform: fixed(async (...[action, options]: Parameters<SandboxComputerDesktop["perform"]>): Promise<void> => guarded(options, (given) => perform(action, given))),
    performAndCapture: fixed(async (...[action, options]: Parameters<SandboxComputerDesktop["performAndCapture"]>): Promise<Uint8Array> => guarded(options, (given) => performAndCapture(action, given)))
  });
}

function requireNonRootUser(user: string): string {
  const trimmed = user.trim();
  const uid = trimmed.split(":")[0]?.trim() ?? "";
  if (trimmed === "" || uid === "" || uid === "root" || /^0+$/u.test(uid)) {
    throw new ComputerDesktopError(
      "root_user_refused",
      "createMachineDesktop needs a non-root user, for example { user: \"1000:1000\" }. A desktop runs as a non-root user so the agent cannot change the machine."
    );
  }
  return trimmed;
}

/** What Docker prints, or what spawning it reports, when the `docker` command is absent or its daemon is not running. */
const DOCKER_UNAVAILABLE = /spawnSync docker ENOENT|Cannot connect to the Docker daemon|failed to connect to the docker API|Is the docker daemon running/iu;
const DOCKER_UNAVAILABLE_MESSAGE = "Docker is not available: install Docker and start it, then try again";

/** A refusal from the machine plane as a {@link ComputerDesktopError}: the machine error stays as its `cause`, its `code` (or, for an absent image or Docker, a more exact reason) is the `reason`. */
function desktopErrorFor(error: unknown, image: string): unknown {
  if (error instanceof ComputerDesktopError) return error;
  // Anything else that is not a machine refusal is still one typed error; the original stays as its `cause`.
  if (!(error instanceof MachineError)) return new ComputerDesktopError("desktop_start_failed", "the desktop could not be started; the cause holds the detail", { cause: error });
  if (error.code === "provision_failed" && error.detail === "image_missing") {
    return new ComputerDesktopError("image_missing", `Machine image ${image} is not available on this host. Build it with: sh docker/computer-use/build.sh ${image}`, { cause: error });
  }
  if (error.code === "provision_failed" && error.detail === "root_user_refused") return new ComputerDesktopError("root_user_refused", error.message, { cause: error });
  if (error.code === "provision_failed" && DOCKER_UNAVAILABLE.test(error.message)) return new ComputerDesktopError("docker_unavailable", DOCKER_UNAVAILABLE_MESSAGE, { cause: error });
  return new ComputerDesktopError(error.code, `the desktop machine could not be started (${error.code}); the cause holds the detail`, { cause: error });
}

/** Escape sequences (CSI, OSC and two-character forms), then every other C0/C1 control character except newline and tab. The machine's log text is untrusted. */
function cleanMachineLog(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/gu, "")
    .replace(/\u001b[@-Z\\-_]?/gu, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
    // Bidi controls (LRM, RLM, the embeddings and overrides, the isolates) can reorder what a reader sees.
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "");
}

/**
 * The refusal for a display that did not come up. The message holds nothing the machine returned; the machine's own logs (or the
 * error of the look that threw) are the `cause`, read in one more exec that is allowed to fail.
 */
async function displayNotReady(provider: SandboxProvider, workspace: SandboxWorkspace, lookFailure: Error | undefined): Promise<ComputerDesktopError> {
  let cause: unknown = lookFailure;
  if (lookFailure === undefined) {
    const log = await provider.exec(workspace, { command: "sh", args: ["-c", MACHINE_LOGS], timeoutMs: 20_000 }).catch((error: unknown) => error as Error);
    const cleaned = log instanceof Error ? "" : cleanMachineLog(log.stdout).trim().slice(-MACHINE_LOG_CAP);
    cause = log instanceof Error ? log : new Error(cleaned === "" ? "the machine's display logs are empty" : cleaned);
  }
  return new ComputerDesktopError("display_not_ready", "the desktop display did not become ready", cause === undefined ? undefined : { cause });
}

/** Core's reference Docker provisioner, found beside the installed @omega/core (its exports do not name the file, and `import.meta.resolve` is absent under some runners). */
function coreProvisionerPath(): string {
  for (const directory of createRequire(import.meta.url).resolve.paths("@omega/core") ?? []) {
    const candidate = join(directory, "@omega", "core", "provisioners", "docker-machine.mjs");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("@omega/core's docker-machine.mjs provisioner was not found; pass a driver instead");
}

function dockerProvisionerDriver(user: string): MachineDriver {
  return createCommandMachineDriver({
    command: process.execPath,
    args: [coreProvisionerPath()],
    isolationClass: "container",
    env: { OMEGA_MACHINE_DOCKER_USER: user, OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND: "1" }
  });
}

/**
 * Starts a desktop in one machine container of the desktop image, over Core's machine-exec provider: claims a machine that
 * keeps the image's command and runs as a non-root user, waits for the display, and starts a {@link SandboxComputerDesktop}
 * on it. Needs Docker and the image. A failure at any step releases what was acquired before it throws. Call `close()` when done.
 *
 * ```ts
 * const { desktop, close } = await createMachineDesktop();
 * try { const png = await desktop.screenshot(); } finally { await close(); }
 * ```
 */
export async function createMachineDesktop(options?: Omit<CreateMachineDesktopOptions, "createDesktop" | "createProvider"> & { readonly createDesktop?: never; readonly createProvider?: never }): Promise<MachineDesktop<BuiltInDesktop>>;
export async function createMachineDesktop(options: Omit<CreateMachineDesktopOptions, "createDesktop"> & { readonly createDesktop?: never }): Promise<MachineDesktop<SandboxComputerDesktop>>;
export async function createMachineDesktop<D extends MachineDesktopHandle>(options: CreateMachineDesktopOptions<D> & { readonly createDesktop: (exec: SandboxExec) => D }): Promise<MachineDesktop<D>>;
export async function createMachineDesktop<D extends MachineDesktopHandle>(options: CreateMachineDesktopOptions<D> | undefined): Promise<MachineDesktop<SandboxComputerDesktop | D>>;
export async function createMachineDesktop(options: CreateMachineDesktopOptions<MachineDesktopHandle> = {}): Promise<MachineDesktop<MachineDesktopHandle>> {
  const image = options.image ?? "omega-computer-use:local";
  const user = requireNonRootUser(options.user ?? "1000:1000");
  const attempts = options.readyAttempts ?? 100;
  if (!Number.isInteger(attempts) || attempts < 1) throw new RangeError("readyAttempts must be a positive integer");
  const requestedPollMs = options.pollMs ?? 100;
  if (!Number.isFinite(requestedPollMs) || requestedPollMs < 1) throw new RangeError("pollMs must be a finite number of at least 1");
  const pollMs = Math.floor(requestedPollMs);
  const dir = await mkdtemp(join(tmpdir(), "omega-desktop-"));
  const nonce = `desktop-${randomBytes(16).toString("hex")}`;
  const cleanups: Array<{ readonly step: "desktop" | "workspace" | "machine"; readonly run: () => Promise<void> }> = [];
  let released = true;
  const unwind = async (): Promise<{ readonly errors: readonly unknown[]; readonly released: boolean; readonly steps: ReadonlySet<string> }> => {
    const errors: unknown[] = [];
    const steps = new Set<string>();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup.run().then(() => { steps.add(cleanup.step); }, (error: unknown) => { errors.push(error); });
    // The store holds the machine's record; it goes only once the machine is released, so a failed terminate stays findable.
    if (released) await rm(dir, { recursive: true, force: true }).catch((error: unknown) => { errors.push(error); });
    return { errors, released, steps };
  };
  try {
    const pool = createWarmMachinePool({
      driver: options.driver ?? dockerProvisionerDriver(user),
      store: createMachineJsonlStore({ filePath: join(dir, "machines.jsonl") }),
      ownershipNonce: nonce,
      // The machine's id is the nonce, so the container the default provisioner starts is named `omega-machine-<nonce>`.
      idFactory: () => nonce,
      policies: [{ templateId: image, region: "local", minWarm: 0, maxWarm: 1 }]
    });
    const machine = await pool.claim("desktop", { templateId: image, region: "local" });
    released = false;
    cleanups.push({ step: "machine", run: async () => { await pool.release(machine.record.machineId); released = true; } });
    const createProvider = ownOption(options, "createProvider");
    const provider = createProvider?.call(options, machine.record) ?? createMachineExecSandboxProvider({ machine: machine.record, ...(ownOption(options, "dockerBinary") === undefined ? {} : { dockerBinary: ownOption(options, "dockerBinary")! }) });
    const workspace = await provider.createWorkspace();
    cleanups.push({ step: "workspace", run: () => provider.destroyWorkspace(workspace) });
    let geometry: string | undefined;
    let programs: string | undefined;
    let ready = false;
    for (let attempt = 0; attempt < attempts && !ready; attempt += 1) {
      const started = performance.now();
      const look = await provider.exec(workspace, {
        command: "sh",
        args: ["-c", WAIT_FOR_DISPLAY, "omega-desktop-wait", DISPLAY_READY_FILE, String(pollMs), ...DEFAULT_PROGRAMS],
        env: { DISPLAY },
        timeoutMs: pollMs + 20_000
      }).catch((cause: unknown) => cause as Error);
      if (look instanceof Error) throw await displayNotReady(provider, workspace, look);
      ready = look.exitCode === 0;
      const end = look.stdout.indexOf("\n") + 1 || look.stdout.length;
      if (ready && /^\d+ \d+\s*$/u.test(look.stdout.slice(0, end))) [geometry, programs] = [look.stdout.slice(0, end), look.stdout.slice(end) || undefined];
      // 1 is the wait script's own "ran out"; any other code (126, 127, a timeout) will not change on the next look.
      if (!ready && (look.exitCode !== 1 || look.timedOut === true)) throw await displayNotReady(provider, workspace, undefined);
      // A look that came back at once (a machine that no longer runs) must not turn into a spin of back-to-back execs.
      if (!ready && performance.now() - started < 10) await new Promise((resolve) => setTimeout(resolve, MIN_LOOK_GAP_MS));
    }
    if (!ready) throw await displayNotReady(provider, workspace, undefined);
    // Core's machine-exec provider runs in the machine's container, so a streamed command can too; another provider has no container to name.
    const containerRef = machine.record.providerRef;
    const streamRunner = ownOption(options, "streamRunner");
    const stream = createProvider === undefined && containerRef !== undefined ? machineExecStream(containerRef, { ...(streamRunner === undefined ? {} : { streamRunner }), ...(ownOption(options, "dockerBinary") === undefined ? {} : { dockerBinary: ownOption(options, "dockerBinary")! }) }) : undefined;
    const providerExec = sandboxExecFromProvider(provider, workspace);
    // With a stream, the desktop's short commands (an input, a capture) go through one persistent helper in the machine, not an exec each.
    const helper = stream === undefined ? undefined : createPersistentExec({ stream, exec: providerExec, eligible: helperEligible });
    const exec = withKnownAnswers(helper === undefined ? providerExec : helper.exec, geometry, programs);
    const dockerBinary = ownOption(options, "dockerBinary");
    // Who the viewer page says holds the desktop. While the person does, the agent's input is refused, and Take over aborts the input in flight;
    // the viewer hands the desktop back when it closes.
    // The person can take over once a viewer opens, maybe while a long text is being typed, so a long text always goes in pieces Take over can stop between.
    // Made with the desktop, so Take over also checks the releases its input gate holds from earlier input, and its block on input after an
    // input command whose termination is unconfirmed.
    let control: PersonControl | undefined;
    const onControl: NonNullable<VncViewerHost["onControl"]> = (who) => control?.onControl(who);
    const onPersonInput = () => control?.onPersonInput();
    const viewer = stream === undefined || containerRef === undefined ? undefined : (): Promise<ComputerViewerEndpoint> => openVncViewer(machineViewerHost(containerRef, { ...(dockerBinary === undefined ? {} : { dockerBinary }), onControl, onPersonInput }));
    const desktop: MachineDesktopHandle = ownOption(options, "createDesktop")?.call(options, exec) ?? (() => {
      const made = new SandboxComputerDesktop({ exec, ...(stream === undefined ? {} : { stream }), ...(viewer === undefined ? {} : { viewer }) });
      if (viewer !== undefined) guardInputWhilePersonInControl(made, control = new PersonControl({ releases: inputReleasesOf(made), inputUnknown: inputUnknownOf(made) }));
      return made;
    })();
    // The helper ends after the desktop stops, since the stop runs its releases through it; a failed stop is still the desktop step's failure.
    cleanups.push({ step: "desktop", run: async () => { try { await desktop.stop(); } finally { control?.close(); helper?.close(); } } });
    await desktop.start();
    helper?.warm();
    let closing: Promise<MachineDesktopClosed> | undefined;
    const close = (): Promise<MachineDesktopClosed> => (closing ??= unwind().then(({ errors, released: gone, steps }) => {
      if (!gone) throw new ComputerDesktopError("machine_not_released", `the desktop machine ${nonce} was not terminated and may still be running; list it by its nonce`, { nonce, cleanupErrors: errors });
      const removed = { desktop: steps.has("desktop"), workspace: steps.has("workspace"), machine: true };
      return { closed: errors.length === 0, removed, ...(options.driver === undefined ? { machine: `omega-machine-${nonce}` } : {}) };
    }));
    return { desktop, nonce, close };
  } catch (error) {
    const { errors, released: gone } = await unwind();
    const failure = desktopErrorFor(error, image);
    if (errors.length > 0 && failure !== null && typeof failure === "object") {
      Object.defineProperty(failure, "cleanupErrors", { value: errors, enumerable: false, configurable: true, writable: true });
      if (!gone) Object.defineProperty(failure, "nonce", { value: nonce, enumerable: false, configurable: true, writable: true });
    }
    throw failure;
  }
}
